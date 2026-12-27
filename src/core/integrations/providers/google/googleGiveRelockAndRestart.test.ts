import { chmodSync, existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { NOTICE_ACCEPTED } from "@shared/integrations";
import { NO_MCP_POLICY } from "@shared/mcpPolicy";
import { SECRET_GIVE_WORDS } from "@shared/secretGive";
import { afterEach, describe, expect, it, vi } from "vitest";
import { disposableCustody } from "../../../../../tests/helpers/disposableCustody";
import {
  OWN_CLIENT_ID,
  OWN_CLIENT_SECRET,
  SECOND_CLIENT_ID,
  SECOND_CLIENT_SECRET,
} from "../../../../../tests/helpers/googleStandIn";
import { googleWorld } from "../../../../../tests/helpers/googleWorld";
import { scratchDir } from "../../../../../tests/helpers/scratchDirs";
import { sha256 } from "../../../secrets/custody";
import type { GiveConnections, SecretGiveEnded } from "../../../secrets/give";
import { ProtectedSecrets } from "../../../secrets/protected";
import { SecretsSettings } from "../../../secrets/settings";
import { cardOfUse, fixture as secretsFixture } from "../../../secrets/settingsTestKit";
import { IntegrationSettingsStore, IntegrationsService } from "../..";
import type { HiddenSecretIdentity } from "../../secrets";
import { GOOGLE_BROKER } from "./googleAccount";
import { googleIntegration } from "./googleIntegration";
import { GoogleClientStore } from "./store";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});

const DESKTOP_FILE = JSON.stringify({
  installed: {
    client_id: OWN_CLIENT_ID,
    client_secret: OWN_CLIENT_SECRET,
    redirect_uris: ["http://localhost"],
  },
});

const SECOND_CLIENT_FILE = JSON.stringify({
  installed: {
    client_id: SECOND_CLIENT_ID,
    client_secret: SECOND_CLIENT_SECRET,
    redirect_uris: ["http://localhost"],
  },
});

function vaultValuePath(secretsDir: string, ref: string): string {
  return join(secretsDir, "values", `${sha256(ref).slice(0, 32)}.json`);
}

function within<T>(promise: Promise<T>, label: string, ms = 3_000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms);
      timer.unref?.();
    }),
  ]);
}

async function setupGoogleGiveWorld(asksFile: string) {
  const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
  await world.binding.close?.();

  const heard: SecretGiveEnded[] = [];
  const custody = disposableCustody();
  const secretsDir = scratchDir("give-relock-restart-secrets-");
  let activeOwner: ProtectedSecrets | undefined;
  const f = secretsFixture({
    joined: {
      asksFile,
      open: async (initialize) => {
        activeOwner = await ProtectedSecrets.open({
          dir: secretsDir,
          custody,
          initialize,
          environment: () => ({}),
          authentication: { available: async () => true, confirm: async () => true },
          copiesReplaced: (refs) => f.settings.copiesReplaced(refs),
        });
        return activeOwner;
      },
      connections: () =>
        ({ holding: () => [], restart: async () => {} }) as never as GiveConnections,
      gave: (_task, ended) => heard.push(ended),
      notGiven: () => {},
    },
  });
  const entries = async () => {
    await f.settings.view();
    return activeOwner ? activeOwner.metadata() : [];
  };

  await f.settings.put({
    label: "Google Give Secret",
    value: SECOND_CLIENT_SECRET,
    environment: "",
    alwaysAllowed: false,
    expectedVersion: 0,
    expectedRevision: null,
  });
  const sourceEntry = (await entries()).find((entry) => entry.discoverable);
  if (!sourceEntry) throw new Error("expected discoverable give secret");

  let service: IntegrationsService | undefined;
  const binding = googleIntegration({
    root: world.dir,
    keys: f.settings,
    endpoints: world.setup.endpoints,
    open: async (url) => {
      await (await fetch(url)).text();
    },
    now: () => world.clock.now,
    changed: () => service?.changed(),
    mcpPolicy: () => NO_MCP_POLICY,
  });
  cleanup.push(() => binding.close?.());
  service = new IntegrationsService({
    store: new IntegrationSettingsStore(world.dir),
    bindings: [binding],
  });
  cleanup.push(() => service?.dispose());
  for (const place of service.keyHandOver.places()) f.settings.registerPlace(place);

  return { world, f, custody, secretsDir, entries, heard, sourceEntry, service };
}

describe("Secrets Give relock source-sync and restart cleanup-ledger load ordering", () => {
  it("drains pending post-publication source sync on unlock and across restart when custody relocks during old-client retirement", async () => {
    const runRelockSyncCase = async (restartBeforeUnlock: boolean) => {
      const asksFile = join(
        scratchDir(`give-relock-sync-${restartBeforeUnlock ? "restart" : "same"}-`),
        "secret-asks.json",
      );
      const syncFile = join(dirname(asksFile), "secret-gives-sync.json");
      const { world, f, custody, secretsDir, entries, heard, sourceEntry, service } =
        await setupGoogleGiveWorld(asksFile);

      await service.keepClient("google", DESKTOP_FILE);
      await service.signIn("google", NOTICE_ACCEPTED);
      const earlier = new GoogleClientStore(world.dir).read();
      if (!earlier) throw new Error("expected primary client");

      const originalKeepHiddenEntry = f.settings.keepHiddenEntry.bind(f.settings);
      let giveCopy: HiddenSecretIdentity | undefined;
      f.settings.keepHiddenEntry = async (input) => {
        const kept = await originalKeepHiddenEntry(input);
        if (kept && input.source?.ref === sourceEntry.ref) {
          giveCopy = { ref: kept.ref, version: kept.version, revision: kept.revision };
        }
        return kept;
      };

      const originalIdentity = f.settings.hiddenEntryIdentity.bind(f.settings);
      let callsForEarlier = 0;
      let fallbackReached!: () => void;
      const onFallback = new Promise<void>((resolve) => {
        fallbackReached = resolve;
      });
      let releaseFallback!: () => void;
      const fallbackGate = new Promise<void>((resolve) => {
        releaseFallback = resolve;
      });
      f.settings.hiddenEntryIdentity = async (ref) => {
        if (ref === earlier.secret) {
          callsForEarlier += 1;
          if (callsForEarlier === 1) return { kind: "unavailable" };
          if (callsForEarlier === 2) {
            fallbackReached();
            await fallbackGate;
          }
        }
        return originalIdentity(ref);
      };

      // Relock custody during post-publication old-client retirement so `syncCopyFromSource`
      // meets locked custody right after `clients.write` publishes `giveCopy`.
      const originalForgetHidden = f.settings.forgetHidden.bind(f.settings);
      let relockedOnRetire = false;
      f.settings.forgetHidden = async (ref, expected) => {
        if (ref === earlier.secret && !relockedOnRetire) {
          relockedOnRetire = true;
          custody.state = "locked";
        }
        return originalForgetHidden(ref, expected);
      };

      const askAnswer = await f.settings
        .commandFor({ task: `task-relock-sync-${restartBeforeUnlock}` })
        .give?.({
          id: `give-relock-sync-${restartBeforeUnlock}`,
          reason:
            "Replace primary Google client secret across source Replace and retirement relock",
          secret: sourceEntry.ref,
          to: { place: "google-client", name: "Google", with: { client: SECOND_CLIENT_ID } },
        });
      expect(askAnswer).toEqual({
        give: `give-relock-sync-${restartBeforeUnlock}`,
        state: "waiting",
      });

      const card = f.up().find((one) => one.id === cardOfUse(f));
      if (!card) throw new Error("expected Give approval card");
      const clickPromise = f.click(SECRET_GIVE_WORDS.allow, card);
      await within(onFallback, "Give fallback before Replace and retirement relock");

      const beforeSource = (await entries()).find((entry) => entry.ref === sourceEntry.ref);
      if (!beforeSource || !giveCopy) throw new Error("expected source & staged Give copy");

      const rotatedSecret = `GOCSPX-rotated-relock-sync-${restartBeforeUnlock}`;
      world.google.knobs.clients.set(SECOND_CLIENT_ID, rotatedSecret);
      const replaceV2 = await f.settings.put({
        ref: sourceEntry.ref,
        label: beforeSource.label,
        value: rotatedSecret,
        environment: "",
        alwaysAllowed: false,
        expectedVersion: beforeSource.version,
        expectedRevision: beforeSource.revision,
      });
      expect(replaceV2.saved).toEqual({ ref: sourceEntry.ref, version: 2 });

      releaseFallback();
      await clickPromise;
      await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 10_000 });

      expect(heard[0]?.state).toBe("given");
      expect(new GoogleClientStore(world.dir).read()).toEqual({
        id: SECOND_CLIENT_ID,
        secret: giveCopy.ref,
      });
      expect(existsSync(syncFile)).toBe(true);

      if (!restartBeforeUnlock) {
        // Unlock with NO second Replace: `onAvailable` drains pending sync to `rotatedSecret`.
        custody.state = "open";
        expect((await f.settings.view()).availability).toBe("available");
        expect(existsSync(syncFile)).toBe(false);
        const syncedMeta = (await entries()).find((entry) => entry.ref === giveCopy?.ref);
        expect(syncedMeta?.source).toEqual({ ref: sourceEntry.ref, version: 2 });
        expect(existsSync(vaultValuePath(secretsDir, earlier.secret))).toBe(false);

        await service.signIn("google", NOTICE_ACCEPTED, { connection: "google" });
        world.clock.now += 4_000_000;
        await expect(service.check("google")).resolves.toBeDefined();
        expect(service.view().integrations.find((row) => row.id === "google")?.health).toBe("ok");
        return;
      }

      // Restart while locked, unlock with NO second Replace, and sign in directly without
      // opening Settings -> Secrets first: pending sync drains before Google opens the copy.
      let reopenedOwner: ProtectedSecrets | undefined;
      const reopened = new SecretsSettings({
        open: async (initialize) => {
          reopenedOwner = await ProtectedSecrets.open({
            dir: secretsDir,
            custody,
            initialize,
            environment: () => ({}),
            authentication: { available: async () => true, confirm: async () => true },
            copiesReplaced: (refs) => reopened.copiesReplaced(refs),
          });
          return reopenedOwner;
        },
        asksFile,
        raise: () => {},
        withdraw: () => {},
        changed: () => {},
      });
      let reopenedService: IntegrationsService | undefined;
      const reopenedBinding = googleIntegration({
        root: world.dir,
        keys: reopened,
        endpoints: world.setup.endpoints,
        open: async (url) => {
          await (await fetch(url)).text();
        },
        now: () => world.clock.now,
        changed: () => reopenedService?.changed(),
        mcpPolicy: () => NO_MCP_POLICY,
      });
      cleanup.push(() => reopenedBinding.close?.());
      reopenedService = new IntegrationsService({
        store: new IntegrationSettingsStore(world.dir),
        bindings: [reopenedBinding],
      });
      cleanup.push(() => reopenedService?.dispose());
      for (const place of reopenedService.keyHandOver.places()) reopened.registerPlace(place);

      custody.state = "open";
      await reopenedService.signIn("google", NOTICE_ACCEPTED, { connection: "google" });
      world.clock.now += 4_000_000;
      await expect(reopenedService.check("google")).resolves.toBeDefined();
      expect(reopenedService.view().integrations.find((row) => row.id === "google")?.health).toBe(
        "ok",
      );
      expect(existsSync(syncFile)).toBe(false);
      const afterMeta = reopenedOwner ? await reopenedOwner.metadata() : [];
      expect(afterMeta.find((entry) => entry.ref === giveCopy?.ref)?.source).toEqual({
        ref: sourceEntry.ref,
        version: 2,
      });
    };

    await runRelockSyncCase(false);
    await runRelockSyncCase(true);
  }, 30_000);

  it("waits for an in-flight secret-gives-cleanup.json load on restart so an immediate Replace cannot advance and strand a refused Give copy", async () => {
    const asksFile = join(scratchDir("give-stalled-ledger-asks-"), "secret-asks.json");
    const cleanupFile = join(dirname(asksFile), "secret-gives-cleanup.json");
    const { world, f, custody, secretsDir, heard, sourceEntry, service } =
      await setupGoogleGiveWorld(asksFile);

    const unrelatedRef = await f.settings.keepHidden({
      label: "Other service token",
      value: Buffer.from("unrelated-stalled-ledger-preserved", "utf8"),
    });
    if (!unrelatedRef) throw new Error("expected unrelated hidden entry");

    await service.keepClient("google", DESKTOP_FILE);
    await service.signIn("google", NOTICE_ACCEPTED);
    const earlier = new GoogleClientStore(world.dir).read();
    if (!earlier) throw new Error("expected primary client");

    const originalKeepHiddenEntry = f.settings.keepHiddenEntry.bind(f.settings);
    let giveCopy: HiddenSecretIdentity | undefined;
    f.settings.keepHiddenEntry = async (input) => {
      const kept = await originalKeepHiddenEntry(input);
      if (kept && input.source?.ref === sourceEntry.ref) {
        giveCopy = { ref: kept.ref, version: kept.version, revision: kept.revision };
      }
      return kept;
    };

    const originalIdentity = f.settings.hiddenEntryIdentity.bind(f.settings);
    let callsForEarlier = 0;
    let fallbackReached!: () => void;
    const onFallback = new Promise<void>((resolve) => {
      fallbackReached = resolve;
    });
    let releaseFallback!: () => void;
    const fallbackGate = new Promise<void>((resolve) => {
      releaseFallback = resolve;
    });
    f.settings.hiddenEntryIdentity = async (ref) => {
      if (ref === earlier.secret) {
        callsForEarlier += 1;
        if (callsForEarlier === 1) return { kind: "unavailable" };
        if (callsForEarlier === 2) {
          fallbackReached();
          await fallbackGate;
        }
      }
      return originalIdentity(ref);
    };

    const askAnswer = await f.settings.commandFor({ task: "task-stalled-ledger" }).give?.({
      id: "give-stalled-ledger",
      reason: "Refuse Give while locked so cleanup ledger holds copy across restart",
      secret: sourceEntry.ref,
      to: { place: "google-client", name: "Google", with: { client: SECOND_CLIENT_ID } },
    });
    expect(askAnswer).toEqual({ give: "give-stalled-ledger", state: "waiting" });

    const card = f.up().find((one) => one.id === cardOfUse(f));
    if (!card) throw new Error("expected Give approval card");
    const clickPromise = f.click(SECRET_GIVE_WORDS.allow, card);
    await within(onFallback, "Give fallback before lock and refusal");

    await service.keepClient("google", SECOND_CLIENT_FILE, { connection: "google" });
    const newer = new GoogleClientStore(world.dir).read();
    if (newer?.id !== SECOND_CLIENT_ID) throw new Error("expected replacement client");
    custody.state = "locked";

    releaseFallback();
    await clickPromise;
    await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 10_000 });
    if (!giveCopy) throw new Error("expected refused Give copy identity");
    expect(heard[0]?.state).toBe("failed");
    expect(existsSync(cleanupFile)).toBe(true);
    expect(existsSync(vaultValuePath(secretsDir, giveCopy.ref))).toBe(true);

    // Stall the first `secret-gives-cleanup.json` read on restart while an immediate
    // source `Replace` runs concurrently.
    let ledgerReadStarted!: () => void;
    const onLedgerRead = new Promise<void>((resolve) => {
      ledgerReadStarted = resolve;
    });
    let releaseLedgerRead!: () => void;
    const ledgerGate = new Promise<void>((resolve) => {
      releaseLedgerRead = resolve;
    });
    let stalledOnce = false;

    try {
      let reopenedOwner: ProtectedSecrets | undefined;
      const reopened = new SecretsSettings({
        open: async (initialize) => {
          reopenedOwner = await ProtectedSecrets.open({
            dir: secretsDir,
            custody,
            initialize,
            environment: () => ({}),
            authentication: { available: async () => true, confirm: async () => true },
          });
          return reopenedOwner;
        },
        asksFile,
        readGiveLedger: async (path) => {
          if (!stalledOnce && path === cleanupFile) {
            stalledOnce = true;
            ledgerReadStarted();
            await ledgerGate;
          }
          return readFile(path, "utf8");
        },
        raise: () => {},
        withdraw: () => {},
        changed: () => {},
      });
      custody.state = "open";
      // Opening Secrets kicks off `notifyAvailable()` -> first `loadCleanup()` read.
      await reopened.ready();
      await within(onLedgerRead, "stalled first secret-gives-cleanup.json read");

      let replaceSettled = false;
      const replacePromise = reopened
        .put({
          ref: sourceEntry.ref,
          label: sourceEntry.label,
          value: "replaced-while-ledger-read-stalled",
          environment: "",
          alwaysAllowed: false,
          expectedVersion: sourceEntry.version,
          expectedRevision: sourceEntry.revision,
        })
        .then((view) => {
          replaceSettled = true;
          return view;
        });

      // Give `putWithCopies` time to reach `skipReplaceCopy` and confirm it waits on `cleanupLoad`.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(replaceSettled).toBe(false);

      releaseLedgerRead();
      const replaceView = await replacePromise;
      expect(replaceView.saved).toEqual({ ref: sourceEntry.ref, version: 2 });

      const unlockedView = await reopened.view();
      expect(unlockedView.availability).toBe("available");
      expect(existsSync(vaultValuePath(secretsDir, giveCopy.ref))).toBe(false);
      expect(existsSync(cleanupFile)).toBe(false);
      const afterMeta = reopenedOwner ? await reopenedOwner.metadata() : [];
      expect(afterMeta.find((entry) => entry.ref === sourceEntry.ref)?.version).toBe(2);
      expect(existsSync(vaultValuePath(secretsDir, newer.secret))).toBe(true);
      expect(existsSync(vaultValuePath(secretsDir, unrelatedRef))).toBe(true);
      expect(new GoogleClientStore(world.dir).read()).toEqual(newer);
    } finally {
      releaseLedgerRead();
    }
  }, 30_000);

  it("refuses to spend a stale Give copy when Google sign-in joins an in-flight locked drainPendingSync during unlock, catching up and renewing without a second Replace", async () => {
    const asksFile = join(scratchDir("give-join-unlock-asks-"), "secret-asks.json");
    const syncFile = join(dirname(asksFile), "secret-gives-sync.json");
    const { world, f, custody, entries, heard, sourceEntry, service } =
      await setupGoogleGiveWorld(asksFile);

    await service.keepClient("google", DESKTOP_FILE);
    await service.signIn("google", NOTICE_ACCEPTED);
    const earlier = new GoogleClientStore(world.dir).read();
    if (!earlier) throw new Error("expected primary client");

    const originalKeepHiddenEntry = f.settings.keepHiddenEntry.bind(f.settings);
    let giveCopy: HiddenSecretIdentity | undefined;
    f.settings.keepHiddenEntry = async (input) => {
      const kept = await originalKeepHiddenEntry(input);
      if (kept && input.source?.ref === sourceEntry.ref) {
        giveCopy = { ref: kept.ref, version: kept.version, revision: kept.revision };
      }
      return kept;
    };

    const originalIdentity = f.settings.hiddenEntryIdentity.bind(f.settings);
    let callsForEarlier = 0;
    let fallbackReached!: () => void;
    const onFallback = new Promise<void>((resolve) => {
      fallbackReached = resolve;
    });
    let releaseFallback!: () => void;
    const fallbackGate = new Promise<void>((resolve) => {
      releaseFallback = resolve;
    });
    f.settings.hiddenEntryIdentity = async (ref) => {
      if (ref === earlier.secret) {
        callsForEarlier += 1;
        if (callsForEarlier === 1) return { kind: "unavailable" };
        if (callsForEarlier === 2) {
          fallbackReached();
          await fallbackGate;
        }
      }
      return originalIdentity(ref);
    };

    const originalForgetHidden = f.settings.forgetHidden.bind(f.settings);
    let relockedOnRetire = false;
    f.settings.forgetHidden = async (ref, expected) => {
      if (ref === earlier.secret && !relockedOnRetire) {
        relockedOnRetire = true;
        custody.state = "locked";
      }
      return originalForgetHidden(ref, expected);
    };

    const askAnswer = await f.settings.commandFor({ task: "task-join-unlock" }).give?.({
      id: "give-join-unlock",
      reason: "Replace primary Google client secret before relock and unlock join race",
      secret: sourceEntry.ref,
      to: { place: "google-client", name: "Google", with: { client: SECOND_CLIENT_ID } },
    });
    expect(askAnswer).toEqual({ give: "give-join-unlock", state: "waiting" });

    const card = f.up().find((one) => one.id === cardOfUse(f));
    if (!card) throw new Error("expected Give approval card");
    const clickPromise = f.click(SECRET_GIVE_WORDS.allow, card);
    await within(onFallback, "Give fallback before Replace and retirement relock");

    const beforeSource = (await entries()).find((entry) => entry.ref === sourceEntry.ref);
    if (!beforeSource || !giveCopy) throw new Error("expected source & staged Give copy");

    const rotatedSecret = "GOCSPX-rotated-join-unlock-v2";
    world.google.knobs.clients.set(SECOND_CLIENT_ID, rotatedSecret);
    const replaceV2 = await f.settings.put({
      ref: sourceEntry.ref,
      label: beforeSource.label,
      value: rotatedSecret,
      environment: "",
      alwaysAllowed: false,
      expectedVersion: beforeSource.version,
      expectedRevision: beforeSource.revision,
    });
    expect(replaceV2.saved).toEqual({ ref: sourceEntry.ref, version: 2 });

    releaseFallback();
    await clickPromise;
    await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 10_000 });
    expect(heard[0]?.state).toBe("given");
    expect(existsSync(syncFile)).toBe(true);

    // Hold the locked `"root"` custody read reply inside `syncCopyFromSource`.
    const realCustodyRead = custody.read.bind(custody);
    let lockedRootEntered!: () => void;
    const onLockedRootEntered = new Promise<void>((resolve) => {
      lockedRootEntered = resolve;
    });
    let releaseLockedRoot!: () => void;
    const lockedRootGate = new Promise<void>((resolve) => {
      releaseLockedRoot = resolve;
    });
    let heldLockedRoot = false;
    custody.read = async (slot) => {
      const reply = await realCustodyRead(slot);
      if (!heldLockedRoot && slot === "root" && reply.kind === "locked") {
        heldLockedRoot = true;
        lockedRootEntered();
        await lockedRootGate;
      }
      return reply;
    };

    // Detect when Google Sign in enters `f.settings.use` to join the in-flight drain.
    const originalUse = f.settings.use.bind(f.settings);
    let signInUseEntered!: () => void;
    const onSignInUseEntered = new Promise<void>((resolve) => {
      signInUseEntered = resolve;
    });
    f.settings.use = (input, opts) => {
      if (
        input.broker === GOOGLE_BROKER &&
        typeof input.input === "object" &&
        input.input !== null &&
        "exchange" in input.input
      ) {
        signInUseEntered();
      }
      return originalUse(input, opts);
    };

    try {
      // Caller 1 starts while locked, entering `drainPendingSync` -> held locked root read.
      const lockedUsePromise = originalUse({
        id: "probe-while-locked",
        reason: "Probe Google while custody is locked",
        broker: GOOGLE_BROKER,
        input: { ref: "probe-while-locked" },
      });
      await within(onLockedRootEntered, "held locked root read inside syncCopyFromSource");

      // Unlock custody and start Google Sign in again BEFORE releasing the held locked reply.
      custody.state = "open";
      const tokensBeforeSignIn = world.google.tokens.length;
      const signInPromise = service.signIn("google", NOTICE_ACCEPTED, { connection: "google" });
      await within(onSignInUseEntered, "Google Sign in joining in-flight drainPendingSync");
      // Yield one tick so `ensureSyncedForUse` attaches to the in-flight `drainingSync` promise.
      await Promise.resolve();

      releaseLockedRoot();
      await Promise.all([signInPromise, lockedUsePromise.catch(() => undefined)]);

      // Assert NO stale pre-Replace secret was ever sent to Google's token endpoint.
      const sentTokens = world.google.tokens.slice(tokensBeforeSignIn);
      expect(sentTokens.length).toBeGreaterThan(0);
      expect(sentTokens.some((form) => form.client_secret === SECOND_CLIENT_SECRET)).toBe(false);
      expect(sentTokens.every((form) => form.client_secret === rotatedSecret)).toBe(true);

      expect(existsSync(syncFile)).toBe(false);
      const syncedMeta = (await entries()).find((entry) => entry.ref === giveCopy?.ref);
      expect(syncedMeta?.source).toEqual({ ref: sourceEntry.ref, version: 2 });

      world.clock.now += 4_000_000;
      await expect(service.check("google")).resolves.toBeDefined();
      expect(service.view().integrations.find((row) => row.id === "google")?.health).toBe("ok");
    } finally {
      releaseLockedRoot();
      custody.read = realCustodyRead;
      f.settings.use = originalUse;
    }
  }, 30_000);

  it("preserves and retries pending Give source sync across transient OS EIO on secret-gives-sync.json and on source metadata without losing the sync", async () => {
    const prepareRelockedSync = async (label: string) => {
      const asksFile = join(scratchDir(`give-eio-${label}-`), "secret-asks.json");
      const syncFile = join(dirname(asksFile), "secret-gives-sync.json");
      const { world, f, custody, secretsDir, entries, heard, sourceEntry, service } =
        await setupGoogleGiveWorld(asksFile);

      await service.keepClient("google", DESKTOP_FILE);
      await service.signIn("google", NOTICE_ACCEPTED);
      const earlier = new GoogleClientStore(world.dir).read();
      if (!earlier) throw new Error("expected primary client");

      const originalKeepHiddenEntry = f.settings.keepHiddenEntry.bind(f.settings);
      let giveCopy: HiddenSecretIdentity | undefined;
      f.settings.keepHiddenEntry = async (input) => {
        const kept = await originalKeepHiddenEntry(input);
        if (kept && input.source?.ref === sourceEntry.ref) {
          giveCopy = { ref: kept.ref, version: kept.version, revision: kept.revision };
        }
        return kept;
      };

      const originalIdentity = f.settings.hiddenEntryIdentity.bind(f.settings);
      let callsForEarlier = 0;
      let fallbackReached!: () => void;
      const onFallback = new Promise<void>((resolve) => {
        fallbackReached = resolve;
      });
      let releaseFallback!: () => void;
      const fallbackGate = new Promise<void>((resolve) => {
        releaseFallback = resolve;
      });
      f.settings.hiddenEntryIdentity = async (ref) => {
        if (ref === earlier.secret) {
          callsForEarlier += 1;
          if (callsForEarlier === 1) return { kind: "unavailable" };
          if (callsForEarlier === 2) {
            fallbackReached();
            await fallbackGate;
          }
        }
        return originalIdentity(ref);
      };

      const originalForgetHidden = f.settings.forgetHidden.bind(f.settings);
      let relockedOnRetire = false;
      f.settings.forgetHidden = async (ref, expected) => {
        if (ref === earlier.secret && !relockedOnRetire) {
          relockedOnRetire = true;
          custody.state = "locked";
        }
        return originalForgetHidden(ref, expected);
      };

      const askAnswer = await f.settings.commandFor({ task: `task-eio-${label}` }).give?.({
        id: `give-eio-${label}`,
        reason: `Replace Google client secret for ${label} EIO test`,
        secret: sourceEntry.ref,
        to: { place: "google-client", name: "Google", with: { client: SECOND_CLIENT_ID } },
      });
      expect(askAnswer).toEqual({ give: `give-eio-${label}`, state: "waiting" });

      const card = f.up().find((one) => one.id === cardOfUse(f));
      if (!card) throw new Error("expected Give approval card");
      const clickPromise = f.click(SECRET_GIVE_WORDS.allow, card);
      await within(onFallback, `Give fallback for ${label} EIO test`);

      const beforeSource = (await entries()).find((entry) => entry.ref === sourceEntry.ref);
      if (!beforeSource || !giveCopy) throw new Error("expected source & staged Give copy");

      const rotatedSecret = `GOCSPX-rotated-eio-${label}-v2`;
      world.google.knobs.clients.set(SECOND_CLIENT_ID, rotatedSecret);
      const replaceV2 = await f.settings.put({
        ref: sourceEntry.ref,
        label: beforeSource.label,
        value: rotatedSecret,
        environment: "",
        alwaysAllowed: false,
        expectedVersion: beforeSource.version,
        expectedRevision: beforeSource.revision,
      });
      expect(replaceV2.saved).toEqual({ ref: sourceEntry.ref, version: 2 });

      releaseFallback();
      await clickPromise;
      await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 10_000 });
      expect(heard[0]?.state).toBe("given");
      expect(existsSync(syncFile)).toBe(true);

      return {
        asksFile,
        syncFile,
        world,
        f,
        custody,
        secretsDir,
        entries,
        sourceEntry,
        service,
        giveCopy,
        rotatedSecret,
      };
    };

    // 1. Transient OS EIO reading `secret-gives-sync.json` on restart: does NOT set `syncLoaded`,
    //    refuses brokered use/broker rather than spending stale copy, preserves the ledger on disk,
    //    and catches up cleanly on the next ordinary Google use once readability returns.
    {
      const {
        asksFile,
        syncFile,
        world,
        custody,
        secretsDir,
        sourceEntry,
        giveCopy,
        rotatedSecret,
      } = await prepareRelockedSync("ledger");
      const originalSyncJson = readFileSync(syncFile, "utf8");

      let failSyncRead = true;
      let reopenedOwner: ProtectedSecrets | undefined;
      const reopened = new SecretsSettings({
        open: async (initialize) => {
          reopenedOwner = await ProtectedSecrets.open({
            dir: secretsDir,
            custody,
            initialize,
            environment: () => ({}),
            authentication: { available: async () => true, confirm: async () => true },
            copiesReplaced: (refs) => reopened.copiesReplaced(refs),
          });
          return reopenedOwner;
        },
        asksFile,
        readGiveLedger: async (path) => {
          if (failSyncRead && path === syncFile) {
            throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
          }
          return readFile(path, "utf8");
        },
        raise: () => {},
        withdraw: () => {},
        changed: () => {},
      });
      let reopenedService: IntegrationsService | undefined;
      const reopenedBinding = googleIntegration({
        root: world.dir,
        keys: reopened,
        endpoints: world.setup.endpoints,
        open: async (url) => {
          await (await fetch(url)).text();
        },
        now: () => world.clock.now,
        changed: () => reopenedService?.changed(),
        mcpPolicy: () => NO_MCP_POLICY,
      });
      cleanup.push(() => reopenedBinding.close?.());
      reopenedService = new IntegrationsService({
        store: new IntegrationSettingsStore(world.dir),
        bindings: [reopenedBinding],
      });
      cleanup.push(() => reopenedService?.dispose());
      for (const place of reopenedService.keyHandOver.places()) reopened.registerPlace(place);

      custody.state = "open";
      const tokensBefore = world.google.tokens.length;
      await expect(
        reopenedService.signIn("google", NOTICE_ACCEPTED, { connection: "google" }),
      ).rejects.toThrow();
      expect(
        await reopened.broker({
          id: "req-eio-broker",
          reason: "Brokered Google call while sync ledger is unreadable",
          broker: GOOGLE_BROKER,
          input: {},
        }),
      ).toEqual({
        request: "req-eio-broker",
        state: "unavailable",
      });
      expect(world.google.tokens.slice(tokensBefore)).toEqual([]);
      expect(readFileSync(syncFile, "utf8")).toBe(originalSyncJson);

      // Restore ledger readability: next ordinary Google use catches up with NO Replace or restart.
      failSyncRead = false;
      await reopenedService.signIn("google", NOTICE_ACCEPTED, { connection: "google" });
      world.clock.now += 4_000_000;
      await expect(reopenedService.check("google")).resolves.toBeDefined();
      expect(reopenedService.view().integrations.find((row) => row.id === "google")?.health).toBe(
        "ok",
      );
      const sentTokens = world.google.tokens.slice(tokensBefore);
      expect(sentTokens.length).toBeGreaterThan(0);
      expect(sentTokens.some((form) => form.client_secret === SECOND_CLIENT_SECRET)).toBe(false);
      expect(sentTokens.every((form) => form.client_secret === rotatedSecret)).toBe(true);
      expect(existsSync(syncFile)).toBe(false);
      const afterMeta = reopenedOwner ? await reopenedOwner.metadata() : [];
      expect(afterMeta.find((entry) => entry.ref === giveCopy.ref)?.source).toEqual({
        ref: sourceEntry.ref,
        version: 2,
      });
    }

    // 2. Transient OS read error on source vault metadata: `syncCopyFromSource` uses
    //    `vault.inspectFile()` and returns `"unavailable"` (preserving `secret-gives-sync.json`)
    //    instead of dropping the job as `"current"`, and catches up once source is readable again.
    {
      const {
        syncFile,
        world,
        custody,
        secretsDir,
        entries,
        sourceEntry,
        service,
        giveCopy,
        rotatedSecret,
      } = await prepareRelockedSync("source-meta");
      const sourcePath = vaultValuePath(secretsDir, sourceEntry.ref);

      custody.state = "open";
      chmodSync(sourcePath, 0o000);
      try {
        const tokensBefore = world.google.tokens.length;
        await expect(
          service.signIn("google", NOTICE_ACCEPTED, { connection: "google" }),
        ).rejects.toThrow();
        expect(world.google.tokens.slice(tokensBefore)).toEqual([]);
        expect(existsSync(syncFile)).toBe(true);

        // Restore source metadata readability: next ordinary Google use catches up and renews.
        chmodSync(sourcePath, 0o600);
        await service.signIn("google", NOTICE_ACCEPTED, { connection: "google" });
        world.clock.now += 4_000_000;
        await expect(service.check("google")).resolves.toBeDefined();
        expect(service.view().integrations.find((row) => row.id === "google")?.health).toBe("ok");
        const sentTokens = world.google.tokens.slice(tokensBefore);
        expect(sentTokens.length).toBeGreaterThan(0);
        expect(sentTokens.some((form) => form.client_secret === SECOND_CLIENT_SECRET)).toBe(false);
        expect(sentTokens.every((form) => form.client_secret === rotatedSecret)).toBe(true);
        expect(existsSync(syncFile)).toBe(false);
        const afterMeta = await entries();
        expect(afterMeta.find((entry) => entry.ref === giveCopy.ref)?.source).toEqual({
          ref: sourceEntry.ref,
          version: 2,
        });
      } finally {
        chmodSync(sourcePath, 0o600);
      }
    }
  }, 30_000);
});
