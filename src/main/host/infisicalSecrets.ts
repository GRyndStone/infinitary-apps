import { readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { RESETTING_SUFFIX } from "@core/reset/mark";
import type {
  CustodyRead,
  CustodyRemove,
  CustodySlot,
  CustodyWrite,
  KeyringPassword,
  SecretCustody,
} from "@core/secrets/custody";
import {
  bindingsMatch,
  discoverInfisicalConfig,
  type InfisicalDiscovery,
  loadBootstrapCredentials,
  readInfisicalBinding,
} from "@core/secrets/infisical/bootstrap";
import { InfisicalClient } from "@core/secrets/infisical/client";
import {
  prepareInfisicalStore,
  type StorePreparationResult,
} from "@core/secrets/infisical/migration";
import {
  clearInfisicalVaultAndMeta,
  createInfisicalStore,
  createRefusingInfisicalStore,
  type InfisicalStore,
} from "@core/secrets/infisical/store";
import { FileVaultStorage, type VaultStorage, type VaultStorageFactory } from "@core/secrets/vault";
import type { BuildFlavor } from "@shared/userDataFolders";
import type { HostSecrets } from "./nativeSecrets";

/**
 * Composes an optional Infisical authoritative custody and vault backend over
 * a platform's legacy `HostSecrets`.
 *
 * Behavior:
 * - Zero synchronous filesystem I/O: discovery runs lazily on the first async
 *   Secrets operation or `prepareStore`.
 * - When neither `<userData>/secrets-bootstrap/infinitary-runtime.meta.json`
 *   nor `<userData>/secrets/infisical-binding.json` exists, delegates cleanly
 *   to the platform's existing native custody and local `FileVaultStorage`.
 * - Once Infisical bootstrap or binding is detected for a data folder, this
 *   process permanently locks to Infisical: it NEVER falls back to local
 *   custody (macOS Keychain, GNOME Keyring, Linux TPM, Windows Credential
 *   Manager) or local `values/` files on any failure, consent refusal,
 *   transport violation, binding drift, or Infisical outage.
 * - Legacy unlock / keyringPassword remains reachable ONLY while pre-migration
 *   legacy custody is locked (`waitingOnLegacyUnlock`), and stops immediately
 *   once Infisical binding completes.
 */

export type ComposeInfisicalOptions = {
  dataDir: string;
  flavor: BuildFlavor;
  legacy: HostSecrets;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  now?: () => number;
  /** Called synchronously as soon as Infisical bootstrap or binding is observed, before legacy reads. */
  onInfisicalDetected?: () => void;
};

type ConfiguredDiscovery = Extract<InfisicalDiscovery, { kind: "configured" }>;

type ResolvedState =
  | { kind: "legacy" }
  | {
      kind: "infisical";
      discovery: ConfiguredDiscovery;
      client: InfisicalClient;
      store: InfisicalStore;
    }
  | { kind: "refusing"; store: InfisicalStore };

function sameConfiguredDiscovery(a: ConfiguredDiscovery, b: ConfiguredDiscovery): boolean {
  return (
    a.metaPath === b.metaPath &&
    a.metaClientId === b.metaClientId &&
    a.expectedConsentClientId === b.expectedConsentClientId &&
    a.boundary.mode === b.boundary.mode &&
    a.boundary.credentialName === b.boundary.credentialName &&
    a.boundary.credentialPath === b.boundary.credentialPath &&
    a.boundary.clientIdPath === b.boundary.clientIdPath &&
    bindingsMatch(a.binding, b.binding)
  );
}

function buildInfisicalClientAndStore(
  discovery: ConfiguredDiscovery,
  secretsDir: string,
  options: { env: NodeJS.ProcessEnv; fetch?: typeof fetch; now?: () => number },
): { client: InfisicalClient; store: InfisicalStore } {
  const client = new InfisicalClient({
    apiUrl: discovery.binding.apiUrl,
    projectId: discovery.binding.projectId,
    environment: discovery.binding.environment,
    loadCredentials: () =>
      loadBootstrapCredentials(
        discovery.boundary,
        discovery.metaClientId,
        options.env,
        discovery.expectedConsentClientId,
      ),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  const store = createInfisicalStore({
    client,
    binding: discovery.binding,
    secretsDir,
    ...(options.now ? { now: options.now } : {}),
  });
  return { client, store };
}

export function composeInfisicalSecrets(options: ComposeInfisicalOptions): HostSecrets {
  const { dataDir, flavor, legacy } = options;
  const env = options.env ?? process.env;
  const secretsDir = join(dataDir, "secrets");

  let resolved: ResolvedState | undefined;
  let resolving: Promise<ResolvedState> | undefined;
  let everInfisical = false;
  let everBound = false;
  let waitingOnLegacyUnlock = false;

  async function resolve(refresh = false): Promise<ResolvedState> {
    if (resolved && !refresh) return resolved;
    if (resolving) return resolving;
    const run = (async (): Promise<ResolvedState> => {
      const discovery = await discoverInfisicalConfig(dataDir, flavor);
      if (discovery.kind === "none") {
        // Once Infisical has been seen for this process/folder, never fall back to legacy custody.
        if (everInfisical) {
          waitingOnLegacyUnlock = false;
          return { kind: "refusing", store: createRefusingInfisicalStore() };
        }
        return { kind: "legacy" };
      }
      everInfisical = true;
      options.onInfisicalDetected?.();
      if (discovery.kind === "failed-closed") {
        waitingOnLegacyUnlock = false;
        return { kind: "refusing", store: createRefusingInfisicalStore() };
      }
      if (discovery.localBinding) {
        everBound = true;
      } else if (everBound) {
        // Once this process observed a local binding record, its disappearance must fail closed
        // on this and every subsequent operation instead of silently treating the home as unbound.
        waitingOnLegacyUnlock = false;
        return { kind: "refusing", store: createRefusingInfisicalStore() };
      }
      if (
        resolved?.kind === "infisical" &&
        sameConfiguredDiscovery(resolved.discovery, discovery)
      ) {
        return { ...resolved, discovery };
      }
      const { client, store } = buildInfisicalClientAndStore(discovery, secretsDir, {
        env,
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.now ? { now: options.now } : {}),
      });
      return { kind: "infisical", discovery, client, store };
    })();
    resolving = run;
    try {
      resolved = await run;
      return resolved;
    } finally {
      if (resolving === run) resolving = undefined;
    }
  }

  /**
   * Re-checks bootstrap metadata, consent, and local binding on every live
   * custody/vault operation once Infisical is active (or before legacy mode is
   * confirmed). Reuses the existing InfisicalClient/store whenever config and
   * consent still match so bearer tokens stay cached, and fails closed
   * immediately on revocation or drift without requiring another prepareStore.
   */
  function resolveForLiveOp(): Promise<ResolvedState> {
    return resolve(everInfisical || resolved?.kind !== "legacy");
  }

  const custody: SecretCustody = {
    ...(legacy.custody.seal
      ? {
          seal: {
            // Only report legacy seal state once async discovery has confirmed legacy mode.
            state: () => (resolved?.kind === "legacy" ? legacy.custody.seal?.state() : undefined),
            ...(legacy.custody.seal.setup
              ? {
                  setup: async (verify: boolean) => {
                    const state = await resolveForLiveOp();
                    return state.kind === "legacy"
                      ? legacy.custody.seal?.setup?.(verify)
                      : undefined;
                  },
                }
              : {}),
            ...(legacy.custody.seal.copyLocked
              ? {
                  copyLocked: async () => {
                    const state = await resolveForLiveOp();
                    return state.kind === "legacy"
                      ? (await legacy.custody.seal?.copyLocked?.()) === true
                      : false;
                  },
                }
              : {}),
            recover: async (password, stage) => {
              const state = await resolveForLiveOp();
              return state.kind === "legacy"
                ? ((await legacy.custody.seal?.recover(password, stage)) ?? "unavailable")
                : "unavailable";
            },
          },
        }
      : {}),

    async read(slot: CustodySlot): Promise<CustodyRead> {
      const state = await resolveForLiveOp();
      if (state.kind === "legacy") return legacy.custody.read(slot);
      return state.store.custody.read(slot);
    },

    async write(slot: CustodySlot, bytes: Buffer): Promise<CustodyWrite> {
      const state = await resolveForLiveOp();
      if (state.kind === "legacy") return legacy.custody.write(slot, bytes);
      const written = await state.store.custody.write(slot, bytes);
      if (slot === "root" && written === "stored") everBound = true;
      return written;
    },

    async remove(slot: CustodySlot): Promise<CustodyRemove> {
      const state = await resolveForLiveOp();
      if (state.kind === "legacy") {
        return legacy.custody.remove ? legacy.custody.remove(slot) : "unavailable";
      }
      return state.store.custody.remove ? state.store.custody.remove(slot) : "unavailable";
    },

    async setup() {
      const state = await resolveForLiveOp();
      if (state.kind === "legacy") return legacy.custody.setup?.();
      return undefined;
    },
  };

  const vaultStorage: VaultStorageFactory = (homeDir, generation): VaultStorage => {
    const pick = async (): Promise<VaultStorage> => {
      const state = await resolveForLiveOp();
      if (state.kind === "legacy") return new FileVaultStorage(homeDir);
      return state.store.vaultStorage(homeDir, generation);
    };
    return {
      hasRecords: async () => (await pick()).hasRecords(),
      list: async () => (await pick()).list(),
      read: async (key) => (await pick()).read(key),
      write: async (key, raw, meta) => (await pick()).write(key, raw, meta),
      remove: async (key) => (await pick()).remove(key),
      syncDirectory: async () => {
        const storage = await pick();
        await storage.syncDirectory?.();
      },
    };
  };

  const prepareStore = async (dir: string): Promise<StorePreparationResult> => {
    const state = await resolve(true);
    if (state.kind === "legacy") return "ready";
    if (state.kind === "refusing") {
      waitingOnLegacyUnlock = false;
      return "unavailable";
    }
    const result = await prepareInfisicalStore({
      secretsDir: dir,
      client: state.client,
      binding: state.discovery.binding,
      legacyCustody: legacy.custody,
      ...(options.now ? { now: options.now } : {}),
    });
    if (result === "ready") {
      const local = await readInfisicalBinding(dir);
      if (local.kind === "bound") everBound = true;
    }
    waitingOnLegacyUnlock = result === "locked";
    return result;
  };

  const keyringPassword: KeyringPassword | undefined = legacy.keyringPassword
    ? {
        offered: async () => {
          const state = await resolveForLiveOp();
          if (state.kind === "legacy" || waitingOnLegacyUnlock) {
            return (await legacy.keyringPassword?.offered()) === true;
          }
          return false;
        },
        open: async (password, create) => {
          const state = await resolveForLiveOp();
          if (state.kind === "legacy" || (waitingOnLegacyUnlock && !create)) {
            return (await legacy.keyringPassword?.open(password, create)) ?? "unavailable";
          }
          return "unavailable";
        },
        ...(legacy.keyringPassword.confirmRoot
          ? {
              confirmRoot: async (password: Buffer) => {
                const state = await resolveForLiveOp();
                if (state.kind === "legacy") {
                  return (await legacy.keyringPassword?.confirmRoot?.(password)) ?? "unavailable";
                }
                return "unavailable";
              },
            }
          : {}),
      }
    : undefined;

  const unlock = legacy.unlock
    ? async (): Promise<boolean> => {
        const state = await resolveForLiveOp();
        if (state.kind === "legacy" || waitingOnLegacyUnlock) {
          return (await legacy.unlock?.()) === true;
        }
        return false;
      }
    : undefined;

  return {
    ...legacy,
    custody,
    prepareStore,
    vaultStorage,
    ...(unlock ? { unlock } : {}),
    ...(keyringPassword ? { keyringPassword } : {}),
  };
}

function resetHandleFromDiscovery(
  discovery: InfisicalDiscovery,
  dataDir: string,
  env: NodeJS.ProcessEnv,
  preloadedCredentials?: { clientId: string; clientSecret: Buffer },
): SecretCustody | "none" {
  if (discovery.kind === "none") return "none";
  if (discovery.kind === "failed-closed") return createRefusingInfisicalStore().custody;
  const client = new InfisicalClient({
    apiUrl: discovery.binding.apiUrl,
    projectId: discovery.binding.projectId,
    environment: discovery.binding.environment,
    loadCredentials: async () =>
      preloadedCredentials
        ? {
            clientId: preloadedCredentials.clientId,
            clientSecret: Buffer.from(preloadedCredentials.clientSecret),
          }
        : loadBootstrapCredentials(
            discovery.boundary,
            discovery.metaClientId,
            env,
            discovery.expectedConsentClientId,
          ),
  });
  const store = createInfisicalStore({
    client,
    binding: discovery.binding,
    secretsDir: join(dataDir, "secrets"),
  });
  return {
    read: (slot) => store.custody.read(slot),
    write: (slot, bytes) => store.custody.write(slot, bytes),
    async remove(slot: CustodySlot): Promise<CustodyRemove> {
      // Clear vault records and binding metadata with the root slot so a re-provisioned
      // home never encounters orphaned vault records beside an absent root.
      if (slot === "root") {
        const clearedVault = await clearInfisicalVaultAndMeta(client, discovery.binding);
        const removedRoot = store.custody.remove
          ? await store.custody.remove("root")
          : "unavailable";
        if (!clearedVault) return "unavailable";
        return removedRoot;
      }
      return store.custody.remove ? store.custody.remove(slot) : "unavailable";
    },
  };
}

export type PreparedInfisicalReset = {
  custody: SecretCustody;
  dispose: () => void;
};

/**
 * Resolves an Infisical reset custody handle and preloads its bootstrap
 * credentials in memory before `finishReset` deletes `dataDir` (which may also
 * contain `secrets-bootstrap/`). Callers must invoke `dispose()` in a `finally`
 * block to zero the buffered credential bytes.
 */
export async function prepareInfisicalResetCustody(
  dataDir: string,
  flavor: BuildFlavor,
  env: NodeJS.ProcessEnv = process.env,
): Promise<PreparedInfisicalReset | undefined> {
  const candidates = [dataDir];
  try {
    const prefix = `${basename(dataDir)}${RESETTING_SUFFIX}`;
    const parent = dirname(dataDir);
    const names = await readdir(parent);
    for (const name of names) {
      if (name.startsWith(prefix)) candidates.push(join(parent, name));
    }
  } catch {
    // Missing parent directory means no renamed-aside folder exists.
  }
  for (const candidate of candidates) {
    const discovery = await discoverInfisicalConfig(candidate, flavor);
    if (discovery.kind === "none") continue;
    const preloaded =
      discovery.kind === "configured"
        ? await loadBootstrapCredentials(
            discovery.boundary,
            discovery.metaClientId,
            env,
            discovery.expectedConsentClientId,
          )
        : undefined;
    const handle = resetHandleFromDiscovery(discovery, candidate, env, preloaded);
    if (handle !== "none") {
      return {
        custody: handle,
        dispose: () => {
          preloaded?.clientSecret.fill(0);
        },
      };
    }
    preloaded?.clientSecret.fill(0);
  }
  return undefined;
}

/**
 * Lazy Infisical custody handle for Reset Infinitary (`src/main/reset/outside.ts`).
 * Returns `"absent"` when Infisical is not configured for `{ dataDir, flavor }`,
 * `"unavailable"` if Infisical is configured/bound but failed closed, and removes
 * custody slots, binding metadata, and flavor-scoped vault records on reset.
 */
export function infisicalResetCustody(
  dataDir: string,
  flavor: BuildFlavor,
  env: NodeJS.ProcessEnv = process.env,
): SecretCustody {
  let cached: Promise<SecretCustody | "none"> | undefined;
  const open = () => {
    cached ??= (async () => {
      const discovery = await discoverInfisicalConfig(dataDir, flavor);
      return resetHandleFromDiscovery(discovery, dataDir, env);
    })();
    return cached;
  };
  return {
    read: async (slot) => {
      const target = await open();
      return target === "none" ? { kind: "absent" } : target.read(slot);
    },
    write: async (slot, bytes) => {
      const target = await open();
      return target === "none" ? "unavailable" : target.write(slot, bytes);
    },
    remove: async (slot) => {
      const target = await open();
      if (target === "none") return "absent";
      return target.remove ? target.remove(slot) : "unavailable";
    },
  };
}
