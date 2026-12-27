import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as m from "@shared/i18n/messages.generated";
import { NOTICE_ACCEPTED } from "@shared/integrations";
import { NO_MCP_POLICY } from "@shared/mcpPolicy";
import { SECRET_GIVE_WORDS } from "@shared/secretGive";
import { afterEach, describe, expect, it, vi } from "vitest";
import { disposableCustody } from "../../../../../tests/helpers/disposableCustody";
import {
  OWN_CLIENT_ID,
  OWN_CLIENT_SECRET,
  SECOND_ACCOUNT,
  SECOND_CLIENT_ID,
  SECOND_CLIENT_SECRET,
} from "../../../../../tests/helpers/googleStandIn";
import { googleWorld, probeArrived } from "../../../../../tests/helpers/googleWorld";
import { scratchDir } from "../../../../../tests/helpers/scratchDirs";
import { sha256 } from "../../../secrets/custody";
import type { GiveConnections, SecretGiveEnded } from "../../../secrets/give";
import { ProtectedSecrets } from "../../../secrets/protected";
import { openRecovery, type RecoveryFiles } from "../../../secrets/recoveryArchive";
import { SecretsSettings } from "../../../secrets/settings";
import { cardOfUse, fixture as secretsFixture } from "../../../secrets/settingsTestKit";
import { IntegrationSettingsStore, IntegrationsService } from "../..";
import type { ForgetHiddenExpected, HiddenSecretIdentity } from "../../secrets";
import { googleIntegration } from "./googleIntegration";
import {
  GOOGLE_ACCOUNTS_FOLDER,
  GoogleClientStore,
  GoogleSignInStore,
  GoogleStagedCleanupStore,
  type StagedSecretEntry,
} from "./store";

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

const CLIENT_A_FILE = JSON.stringify({
  installed: {
    client_id: "111111111111-stagedcleanup.apps.googleusercontent.com",
    client_secret: "GOCSPX-staged-cleanup-secret",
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

describe("Google Add corrupt-queued refusal and Secrets Give target lifetime", () => {
  it("refuses Add adoption when the queued client ref carries corruptDigest (open custody and across relock) while preserving healthy queued Add adoption", async () => {
    const verifyRecoveryExport = async (
      world: Awaited<ReturnType<typeof googleWorld>>,
      expectedRefs: readonly string[],
    ) => {
      const sealed = await world.keys.keys.sealForStandbys((files) => files);
      expect(sealed).not.toBe("unavailable");
      const owner = await ProtectedSecrets.open({
        dir: world.keys.dir,
        custody: world.keys.custody,
        environment: () => ({}),
        authentication: { available: async () => true, confirm: async () => true },
      });
      let exported: RecoveryFiles | undefined;
      expect(
        await owner.backupRecovery(async (files) => {
          exported = { archive: Buffer.from(files.archive), key: Buffer.from(files.key) };
          return "saved";
        }),
      ).toBe("saved");
      if (!exported) throw new Error("expected recovery export files");
      const opened = openRecovery(exported.archive, exported.key);
      expect(opened).toBeDefined();
      const refs = (opened?.values ?? []).map((entry) => entry.ref);
      for (const ref of expectedRefs) expect(refs).toContain(ref);
    };

    const runCorruptAddCase = async (relockBeforeAnswer: boolean) => {
      const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
      const unrelatedRef = await world.keys.keys.keepHidden({
        label: "Other service token",
        value: Buffer.from(`unrelated-corrupt-add-${relockBeforeAnswer}`, "utf8"),
      });
      if (!unrelatedRef) throw new Error("expected unrelated hidden entry");

      await world.integrations.keepClient("google", DESKTOP_FILE);
      await world.integrations.signIn("google", NOTICE_ACCEPTED);
      await probeArrived(world);
      const earlier = new GoogleClientStore(world.dir).read();
      const primarySignIn = new GoogleSignInStore(world.dir).read();
      if (!earlier || !primarySignIn?.key) throw new Error("expected primary client & sign-in");

      const originalKeepHiddenEntry = world.keys.keys.keepHiddenEntry.bind(world.keys.keys);
      let heldRefreshIdentity: StagedSecretEntry | undefined;
      world.keys.keys.keepHiddenEntry = async (input) => {
        const kept = await originalKeepHiddenEntry(input);
        if (kept && input.label === "Google sign-in" && kept.ref !== primarySignIn.key) {
          heldRefreshIdentity = { ref: kept.ref, version: kept.version, revision: kept.revision };
        }
        return kept;
      };

      world.google.knobs.account = SECOND_ACCOUNT;
      await world.integrations.signIn("google", NOTICE_ACCEPTED, { connection: "google" });
      expect(world.integrations.view().otherAccount).toMatchObject({
        connection: "google",
        account: SECOND_ACCOUNT,
      });
      if (!heldRefreshIdentity) throw new Error("expected held refresh credential identity");

      // Corrupt `earlier.secret` on disk while the Add offer is open, then replace primary's client.
      const corruptPath = vaultValuePath(world.keys.dir, earlier.secret);
      const corruptBytes = Buffer.from("{corrupt-while-add-open", "utf8");
      writeFileSync(corruptPath, corruptBytes, { mode: 0o600 });

      await world.integrations.keepClient("google", SECOND_CLIENT_FILE, { connection: "google" });
      const replacement = new GoogleClientStore(world.dir).read();
      if (!replacement || replacement.secret === earlier.secret)
        throw new Error("expected replacement client");

      const cleanupStore = new GoogleStagedCleanupStore(world.dir);
      expect(await cleanupStore.read()).toEqual([
        { ref: earlier.secret, corruptDigest: sha256(corruptBytes) },
      ]);
      expect(existsSync(corruptPath)).toBe(true);

      if (relockBeforeAnswer) {
        world.keys.custody.state = "locked";
      }

      // Clicking Add refuses rather than adopting the known-corrupt queued client.
      await expect(world.integrations.answerOtherAccount("google", true)).rejects.toThrow(
        m.integrationsGoogleOtherAccountGone(),
      );
      expect(world.integrations.view().integrations.map((row) => row.id)).toEqual(["google"]);
      expect(world.integrations.view().otherAccount).toBeUndefined();

      if (relockBeforeAnswer) {
        const queuedWhileLocked = await cleanupStore.read();
        expect(queuedWhileLocked).toContainEqual({
          ref: earlier.secret,
          corruptDigest: sha256(corruptBytes),
        });
        expect(queuedWhileLocked).toContainEqual(heldRefreshIdentity);

        world.keys.custody.state = "open";
        const unlockedView = await world.keys.keys.view();
        expect(unlockedView.availability).toBe("available");
      }

      expect(await cleanupStore.read()).toEqual([]);
      expect(existsSync(corruptPath)).toBe(false);
      expect(existsSync(vaultValuePath(world.keys.dir, heldRefreshIdentity.ref))).toBe(false);
      expect(existsSync(vaultValuePath(world.keys.dir, replacement.secret))).toBe(true);
      expect(existsSync(vaultValuePath(world.keys.dir, primarySignIn.key))).toBe(true);
      expect(existsSync(vaultValuePath(world.keys.dir, unrelatedRef))).toBe(true);
      await verifyRecoveryExport(world, [replacement.secret, primarySignIn.key, unrelatedRef]);
    };

    await runCorruptAddCase(false);
    await runCorruptAddCase(true);

    // Positive control: a healthy queued client (no corruptDigest) still adopts cleanly.
    {
      const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
      await world.integrations.keepClient("google", DESKTOP_FILE);
      await world.integrations.signIn("google", NOTICE_ACCEPTED);
      await probeArrived(world);
      const earlier = new GoogleClientStore(world.dir).read();
      if (!earlier) throw new Error("expected earlier client");

      world.google.knobs.account = SECOND_ACCOUNT;
      await world.integrations.signIn("google", NOTICE_ACCEPTED, { connection: "google" });
      await world.integrations.keepClient("google", SECOND_CLIENT_FILE, { connection: "google" });
      const queued = await new GoogleStagedCleanupStore(world.dir).read();
      expect(queued).toHaveLength(1);
      expect(queued[0]?.ref).toBe(earlier.secret);
      expect(queued[0]?.corruptDigest).toBeUndefined();

      const adopted = await world.integrations.answerOtherAccount("google", true);
      const adoptedId = adopted.id;
      if (!adoptedId) throw new Error("expected adopted account id");
      expect(adopted.view.integrations).toHaveLength(2);
      expect(await new GoogleStagedCleanupStore(world.dir).read()).toEqual([]);
      world.clock.now += 4_000_000;
      await expect(world.integrations.check(adoptedId)).resolves.toBeDefined();
      expect(
        world.integrations.view().integrations.find((row) => row.id === adoptedId)?.health,
      ).toBe("ok");
    }
  }, 30_000);

  it("Secrets Give path enforces approved target synchronously before clients.write after fallback identity await on both account removal and client replacement", async () => {
    const setupGiveWorld = async () => {
      const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
      await world.binding.close?.();

      const heard: SecretGiveEnded[] = [];
      const f = secretsFixture({
        joined: {
          connections: () =>
            ({ holding: () => [], restart: async () => {} }) as never as GiveConnections,
          gave: (_task, ended) => heard.push(ended),
          notGiven: () => {},
        },
      });

      await f.settings.put({
        label: "Google Give Secret",
        value: SECOND_CLIENT_SECRET,
        environment: "",
        alwaysAllowed: false,
        expectedVersion: 0,
        expectedRevision: null,
      });
      const secretRef = (await f.entries()).find((entry) => entry.discoverable)?.ref;
      if (!secretRef) throw new Error("expected discoverable give secret");
      const unrelatedRef = await f.settings.keepHidden({
        label: "Other service token",
        value: Buffer.from("unrelated-give-preserved", "utf8"),
      });
      if (!unrelatedRef) throw new Error("expected unrelated hidden entry");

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

      return { world, f, heard, secretRef, unrelatedRef, service };
    };

    // 1. Account removal during held fallback hiddenEntryIdentity on the real Give path
    //    never recreates the removed slot folder and deletes only the refused staged copy.
    {
      const { world, f, heard, secretRef, unrelatedRef, service } = await setupGiveWorld();
      await service.keepClient("google", DESKTOP_FILE);
      await service.signIn("google", NOTICE_ACCEPTED);
      const firstClient = new GoogleClientStore(world.dir).read();
      if (!firstClient) throw new Error("expected first client");

      world.google.knobs.account = SECOND_ACCOUNT;
      await service.keepClient("google", DESKTOP_FILE, { add: true });
      const secondId = (await service.signIn("google", NOTICE_ACCEPTED, { add: true })).id;
      const secondSlot = secondId.slice("google-".length);
      const secondFolder = join(world.dir, GOOGLE_ACCOUNTS_FOLDER, secondSlot);
      const secondEarlier = new GoogleClientStore(secondFolder).read();
      if (!secondEarlier) throw new Error("expected second account client");

      const secondRowName = service.view().integrations.find((row) => row.id === secondId)?.name;
      if (!secondRowName) throw new Error("expected second Google row name");
      const askAnswer = await f.settings.commandFor({ task: "task-give-remove" }).give?.({
        id: "give-remove",
        reason: "Replace the second Google account's client secret",
        secret: secretRef,
        to: { place: "google-client", name: secondRowName, with: { client: SECOND_CLIENT_ID } },
      });
      expect(askAnswer).toEqual({ give: "give-remove", state: "waiting" });

      // Force pre-staging identity read unavailable once, then hold the post-keepCopy fallback.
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
        if (ref === secondEarlier.secret) {
          callsForEarlier += 1;
          if (callsForEarlier === 1) return { kind: "unavailable" };
          if (callsForEarlier === 2) {
            fallbackReached();
            await fallbackGate;
          }
        }
        return originalIdentity(ref);
      };

      const card = f.up().find((one) => one.id === cardOfUse(f));
      if (!card) throw new Error("expected Give approval card");
      const clickPromise = f.click(SECRET_GIVE_WORDS.allow, card);
      await within(onFallback, "Give fallback hiddenEntryIdentity during account removal");

      await service.remove(secondId);
      expect(existsSync(secondFolder)).toBe(false);

      releaseFallback();
      await clickPromise;
      await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 10_000 });
      expect(heard[0]?.state).toBe("failed");

      expect(existsSync(secondFolder)).toBe(false);
      expect(service.view().integrations.map((row) => row.id)).toEqual(["google"]);
      const remainingHidden = (await f.entries()).filter((entry) => !entry.discoverable);
      expect(remainingHidden.some((entry) => entry.source?.ref === secretRef)).toBe(false);
      expect(remainingHidden.some((entry) => entry.ref === firstClient.secret)).toBe(true);
      expect(remainingHidden.some((entry) => entry.ref === unrelatedRef)).toBe(true);
      expect(await new GoogleStagedCleanupStore(world.dir).read()).toEqual([]);
    }

    // 2. Concurrent client replacement during held fallback hiddenEntryIdentity on the real Give path
    //    preserves the newer client & sign-in and deletes only the refused staged Give copy.
    {
      const { world, f, heard, secretRef, unrelatedRef, service } = await setupGiveWorld();
      await service.keepClient("google", DESKTOP_FILE);
      await service.signIn("google", NOTICE_ACCEPTED);
      const earlier = new GoogleClientStore(world.dir).read();
      if (!earlier) throw new Error("expected primary client");

      const askAnswer = await f.settings.commandFor({ task: "task-give-replace" }).give?.({
        id: "give-replace",
        reason: "Replace the primary Google account's client secret",
        secret: secretRef,
        to: { place: "google-client", name: "Google", with: { client: SECOND_CLIENT_ID } },
      });
      expect(askAnswer).toEqual({ give: "give-replace", state: "waiting" });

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

      const card = f.up().find((one) => one.id === cardOfUse(f));
      if (!card) throw new Error("expected Give approval card");
      const clickPromise = f.click(SECRET_GIVE_WORDS.allow, card);
      await within(onFallback, "Give fallback hiddenEntryIdentity during client replacement");

      await service.keepClient("google", CLIENT_A_FILE, { connection: "google" });
      const newer = new GoogleClientStore(world.dir).read();
      if (newer?.id !== "111111111111-stagedcleanup.apps.googleusercontent.com")
        throw new Error("expected newer client");

      releaseFallback();
      await clickPromise;
      await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 10_000 });
      expect(heard[0]?.state).toBe("failed");

      expect(new GoogleClientStore(world.dir).read()).toEqual(newer);
      const remainingHidden = (await f.entries()).filter((entry) => !entry.discoverable);
      expect(remainingHidden.some((entry) => entry.source?.ref === secretRef)).toBe(false);
      expect(remainingHidden.some((entry) => entry.ref === newer.secret)).toBe(true);
      expect(remainingHidden.some((entry) => entry.ref === unrelatedRef)).toBe(true);
      expect(await new GoogleStagedCleanupStore(world.dir).read()).toEqual([]);
    }
  }, 30_000);

  it("refused Give uses single-owner identity-bound cleanup across ref reuse (orders A and B) and custody relock without deleting or misreporting a reused client", async () => {
    const setupGiveReuseWorld = async (options?: {
      asksFile?: string;
      wrapPlace?: (
        place: ReturnType<IntegrationsService["keyHandOver"]["places"]>[number],
      ) => ReturnType<IntegrationsService["keyHandOver"]["places"]>[number];
    }) => {
      const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
      await world.binding.close?.();

      const heard: SecretGiveEnded[] = [];
      const custody = disposableCustody();
      const secretsDir = scratchDir("give-reuse-secrets-");
      let activeOwner: ProtectedSecrets | undefined;
      const f = secretsFixture({
        joined: {
          ...(options?.asksFile ? { asksFile: options.asksFile } : {}),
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
      const secretRef = (await entries()).find((entry) => entry.discoverable)?.ref;
      if (!secretRef) throw new Error("expected discoverable give secret");
      const unrelatedRef = await f.settings.keepHidden({
        label: "Other service token",
        value: Buffer.from("unrelated-give-reuse-preserved", "utf8"),
      });
      if (!unrelatedRef) throw new Error("expected unrelated hidden entry");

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
      for (const place of service.keyHandOver.places()) {
        f.settings.registerPlace(options?.wrapPlace ? options.wrapPlace(place) : place);
      }
      return { world, f, custody, secretsDir, entries, heard, secretRef, unrelatedRef, service };
    };

    // Reuse Order A: single-owner identity-bound cleanup; new Google client reuses the freed
    // `ref` and publishes AFTER `target.holds` and BEFORE `forgetHidden` reads metadata.
    {
      const { world, f, entries, heard, secretRef, unrelatedRef, service } =
        await setupGiveReuseWorld();
      await service.keepClient("google", DESKTOP_FILE);
      await service.signIn("google", NOTICE_ACCEPTED);
      const earlier = new GoogleClientStore(world.dir).read();
      if (!earlier) throw new Error("expected primary client");

      const askAnswer = await f.settings.commandFor({ task: "task-give-reuse-a" }).give?.({
        id: "give-reuse-a",
        reason: "Replace primary Google client secret (reuse order A)",
        secret: secretRef,
        to: { place: "google-client", name: "Google", with: { client: SECOND_CLIENT_ID } },
      });
      expect(askAnswer).toEqual({ give: "give-reuse-a", state: "waiting" });

      // Record exact written Give copy identity and every forgetHidden call against it.
      const originalKeepHiddenEntry = f.settings.keepHiddenEntry.bind(f.settings);
      let giveCopy: HiddenSecretIdentity | undefined;
      f.settings.keepHiddenEntry = async (input) => {
        const kept = await originalKeepHiddenEntry(input);
        if (kept && input.source?.ref === secretRef) {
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
      const forgetCallsForCopy: Array<{ ref: string; expected?: ForgetHiddenExpected }> = [];
      let reusedByOrderA = false;
      f.settings.forgetHidden = async (ref, expected) => {
        if (giveCopy && ref === giveCopy.ref) {
          forgetCallsForCopy.push({ ref, expected });
          if (!reusedByOrderA) {
            reusedByOrderA = true;
            // Free `giveCopy` and publish a new Google client reusing `giveCopy.ref`
            // AFTER `target.holds` returned false and BEFORE `give.ts` reads metadata.
            await originalForgetHidden(giveCopy.ref, {
              version: giveCopy.version,
              revision: giveCopy.revision,
            });
            await service.keepClient("google", SECOND_CLIENT_FILE, { connection: "google" });
            const reused = new GoogleClientStore(world.dir).read();
            expect(reused?.secret).toBe(giveCopy.ref);
          }
        }
        return originalForgetHidden(ref, expected);
      };

      const card = f.up().find((one) => one.id === cardOfUse(f));
      if (!card) throw new Error("expected Give approval card");
      const clickPromise = f.click(SECRET_GIVE_WORDS.allow, card);
      await within(onFallback, "Give fallback for reuse order A");

      // Another window replaces primary's client so Give is refused.
      await service.keepClient("google", CLIENT_A_FILE, { connection: "google" });
      releaseFallback();
      await clickPromise;
      await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 10_000 });

      if (!giveCopy) throw new Error("expected Give copy identity");
      expect(heard[0]?.state).toBe("failed");
      // Reused client survived and renews cleanly.
      const savedAfter = new GoogleClientStore(world.dir).read();
      expect(savedAfter).toEqual({ id: SECOND_CLIENT_ID, secret: giveCopy.ref });
      const liveReused = (await entries()).find((entry) => entry.ref === giveCopy?.ref);
      expect(liveReused).toBeDefined();
      expect(liveReused?.revision).not.toBe(giveCopy.revision);
      expect(liveReused?.source).toBeUndefined();
      // Single owner (`SecretGives`) called forgetHidden ONCE with exact `{ version, revision }`.
      expect(forgetCallsForCopy).toEqual([
        { ref: giveCopy.ref, expected: { version: giveCopy.version, revision: giveCopy.revision } },
      ]);
      // Sign in with SECOND_CLIENT_ID and confirm renewal succeeds on the surviving reused client.
      await service.signIn("google", NOTICE_ACCEPTED, { connection: "google" });
      world.clock.now += 4_000_000;
      await expect(service.check("google")).resolves.toBeDefined();
      expect(service.view().integrations.find((row) => row.id === "google")?.health).toBe("ok");
      expect((await entries()).some((entry) => entry.ref === unrelatedRef)).toBe(true);
    }

    // Reuse Order B: new Google client reuses the freed `ref` and publishes BEFORE `target.holds`
    // runs — tested both when `target.give` rejects AND when `target.give` returns without throwing
    // so vault identity binding alone prevents misreporting `Given` or deleting the reused client.
    for (const swallowGiveError of [false, true]) {
      let injectReuseBeforeHolds: (() => Promise<void>) | undefined;
      const { world, f, entries, heard, secretRef, unrelatedRef, service } =
        await setupGiveReuseWorld({
          wrapPlace: (place) => ({
            ...place,
            find: async (to, caller) => {
              const found = await place.find(to, caller);
              if ("refused" in found) return found;
              return {
                ...found,
                give: async (key) => {
                  try {
                    await found.give(key);
                  } catch (error) {
                    await injectReuseBeforeHolds?.();
                    if (!swallowGiveError) throw error;
                  }
                },
              };
            },
          }),
        });
      await service.keepClient("google", DESKTOP_FILE);
      await service.signIn("google", NOTICE_ACCEPTED);
      const earlier = new GoogleClientStore(world.dir).read();
      if (!earlier) throw new Error("expected primary client");

      const askAnswer = await f.settings
        .commandFor({ task: `task-give-reuse-b-${swallowGiveError}` })
        .give?.({
          id: `give-reuse-b-${swallowGiveError}`,
          reason: "Replace primary Google client secret (reuse order B)",
          secret: secretRef,
          to: { place: "google-client", name: "Google", with: { client: SECOND_CLIENT_ID } },
        });
      expect(askAnswer).toEqual({ give: `give-reuse-b-${swallowGiveError}`, state: "waiting" });

      const originalKeepHiddenEntry = f.settings.keepHiddenEntry.bind(f.settings);
      let giveCopy: HiddenSecretIdentity | undefined;
      f.settings.keepHiddenEntry = async (input) => {
        const kept = await originalKeepHiddenEntry(input);
        if (kept && input.source?.ref === secretRef) {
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
      injectReuseBeforeHolds = async () => {
        if (!giveCopy) throw new Error("expected giveCopy before holds");
        // Free `giveCopy` and publish a new Google client reusing `giveCopy.ref` BEFORE
        // `SecretGives` runs `target.holds(copy.ref)` (so `target.holds(giveCopy.ref)` is true).
        await originalForgetHidden(giveCopy.ref, {
          version: giveCopy.version,
          revision: giveCopy.revision,
        });
        await service.keepClient("google", SECOND_CLIENT_FILE, { connection: "google" });
        const reused = new GoogleClientStore(world.dir).read();
        expect(reused?.secret).toBe(giveCopy.ref);
      };

      const card = f.up().find((one) => one.id === cardOfUse(f));
      if (!card) throw new Error("expected Give approval card");
      const clickPromise = f.click(SECRET_GIVE_WORDS.allow, card);
      await within(onFallback, "Give fallback for reuse order B");

      await service.keepClient("google", CLIENT_A_FILE, { connection: "google" });
      releaseFallback();
      await clickPromise;
      await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 10_000 });

      if (!giveCopy) throw new Error("expected Give copy identity");
      // Refused Give NEVER misreports `Given` even though `target.holds(giveCopy.ref)` was true.
      expect(heard[0]?.state).toBe("failed");
      const savedAfter = new GoogleClientStore(world.dir).read();
      expect(savedAfter).toEqual({ id: SECOND_CLIENT_ID, secret: giveCopy.ref });
      const liveReused = (await entries()).find((entry) => entry.ref === giveCopy?.ref);
      expect(liveReused).toBeDefined();
      expect(liveReused?.revision).not.toBe(giveCopy.revision);
      await service.signIn("google", NOTICE_ACCEPTED, { connection: "google" });
      world.clock.now += 4_000_000;
      await expect(service.check("google")).resolves.toBeDefined();
      expect(service.view().integrations.find((row) => row.id === "google")?.health).toBe("ok");
      expect((await entries()).some((entry) => entry.ref === unrelatedRef)).toBe(true);
    }

    // Custody relock across Give refusal (including restart while locked): refused copy is
    // owned and drained solely by `SecretGives` on unlock without touching newer or unrelated entries.
    {
      const asksFile = join(scratchDir("give-relock-asks-"), "secret-asks.json");
      const cleanupFile = join(dirname(asksFile), "secret-gives-cleanup.json");
      const { world, f, custody, secretsDir, heard, secretRef, unrelatedRef, service } =
        await setupGiveReuseWorld({
          asksFile,
        });
      await service.keepClient("google", DESKTOP_FILE);
      await service.signIn("google", NOTICE_ACCEPTED);
      const earlier = new GoogleClientStore(world.dir).read();
      if (!earlier) throw new Error("expected primary client");

      const askAnswer = await f.settings.commandFor({ task: "task-give-relock" }).give?.({
        id: "give-relock",
        reason: "Replace primary Google client secret across custody relock",
        secret: secretRef,
        to: { place: "google-client", name: "Google", with: { client: SECOND_CLIENT_ID } },
      });
      expect(askAnswer).toEqual({ give: "give-relock", state: "waiting" });

      const originalKeepHiddenEntry = f.settings.keepHiddenEntry.bind(f.settings);
      let giveCopy: HiddenSecretIdentity | undefined;
      f.settings.keepHiddenEntry = async (input) => {
        const kept = await originalKeepHiddenEntry(input);
        if (kept && input.source?.ref === secretRef) {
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

      const card = f.up().find((one) => one.id === cardOfUse(f));
      if (!card) throw new Error("expected Give approval card");
      const clickPromise = f.click(SECRET_GIVE_WORDS.allow, card);
      await within(onFallback, "Give fallback for custody relock");

      // Another window replaces primary's client, then custody relocks before Give refuses.
      await service.keepClient("google", SECOND_CLIENT_FILE, { connection: "google" });
      const newer = new GoogleClientStore(world.dir).read();
      if (newer?.id !== SECOND_CLIENT_ID) throw new Error("expected replacement client");
      custody.state = "locked";

      releaseFallback();
      await clickPromise;
      await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 10_000 });
      if (!giveCopy) throw new Error("expected Give copy identity");

      expect(heard[0]?.state).toBe("failed");
      // Google did NOT also track the Give copy: SecretGives is its sole owner.
      expect(await new GoogleStagedCleanupStore(world.dir).read()).toEqual([]);
      expect(existsSync(cleanupFile)).toBe(true);
      expect(existsSync(vaultValuePath(secretsDir, giveCopy.ref))).toBe(true);

      // Simulate restart while locked, then unlock custody and view Secrets:
      // SecretGives drains ONLY the exact refused Give copy.
      const reopened = new SecretsSettings({
        open: (initialize) =>
          ProtectedSecrets.open({
            dir: secretsDir,
            custody,
            initialize,
            environment: () => ({}),
            authentication: { available: async () => true, confirm: async () => true },
          }),
        asksFile,
        raise: () => {},
        withdraw: () => {},
        changed: () => {},
      });
      custody.state = "open";
      const unlockedView = await reopened.view();
      expect(unlockedView.availability).toBe("available");
      expect(existsSync(vaultValuePath(secretsDir, giveCopy.ref))).toBe(false);
      expect(existsSync(cleanupFile)).toBe(false);
      expect(existsSync(vaultValuePath(secretsDir, newer.secret))).toBe(true);
      expect(existsSync(vaultValuePath(secretsDir, unrelatedRef))).toBe(true);
      expect(new GoogleClientStore(world.dir).read()).toEqual(newer);
    }
  }, 30_000);

  it("keeps published Google Give client live, renewing, and honestly reported when post-publication old-client retirement fails", async () => {
    const setupPublishedGiveWorld = async (options?: {
      wrapPlace?: (
        place: ReturnType<IntegrationsService["keyHandOver"]["places"]>[number],
      ) => ReturnType<IntegrationsService["keyHandOver"]["places"]>[number];
    }) => {
      const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
      await world.binding.close?.();

      const heard: SecretGiveEnded[] = [];
      const custody = disposableCustody();
      const secretsDir = scratchDir("give-postpub-secrets-");
      let activeOwner: ProtectedSecrets | undefined;
      const f = secretsFixture({
        joined: {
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
      const secretRef = (await entries()).find((entry) => entry.discoverable)?.ref;
      if (!secretRef) throw new Error("expected discoverable give secret");
      const unrelatedRef = await f.settings.keepHidden({
        label: "Other service token",
        value: Buffer.from("unrelated-postpub-preserved", "utf8"),
      });
      if (!unrelatedRef) throw new Error("expected unrelated hidden entry");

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
      for (const place of service.keyHandOver.places()) {
        f.settings.registerPlace(options?.wrapPlace ? options.wrapPlace(place) : place);
      }
      return { world, f, custody, secretsDir, entries, heard, secretRef, unrelatedRef, service };
    };

    // 1. Open custody: real OS error writing `google-staged-cleanup.json` after `clients.write`
    //    keeps the published client live, reports `given`, still retires the old entry, and renews cleanly.
    {
      const { world, f, secretsDir, entries, heard, secretRef, unrelatedRef, service } =
        await setupPublishedGiveWorld();
      await service.keepClient("google", DESKTOP_FILE);
      await service.signIn("google", NOTICE_ACCEPTED);
      const earlier = new GoogleClientStore(world.dir).read();
      if (!earlier) throw new Error("expected primary client");

      // Block `google-staged-cleanup.json` with a non-empty directory so ledger rename throws EISDIR/ENOTEMPTY
      // while `clients.write` (`google-client.json`) succeeds normally.
      const ledgerObstacle = join(world.dir, "google-staged-cleanup.json");
      mkdirSync(ledgerObstacle, { recursive: true });
      writeFileSync(join(ledgerObstacle, "keep"), "blocks-rename", "utf8");

      const originalKeepHiddenEntry = f.settings.keepHiddenEntry.bind(f.settings);
      let giveCopy: HiddenSecretIdentity | undefined;
      f.settings.keepHiddenEntry = async (input) => {
        const kept = await originalKeepHiddenEntry(input);
        if (kept && input.source?.ref === secretRef) {
          giveCopy = { ref: kept.ref, version: kept.version, revision: kept.revision };
        }
        return kept;
      };

      const askAnswer = await f.settings.commandFor({ task: "task-postpub-open" }).give?.({
        id: "give-postpub-open",
        reason: "Replace primary Google client secret despite cleanup ledger write error",
        secret: secretRef,
        to: { place: "google-client", name: "Google", with: { client: SECOND_CLIENT_ID } },
      });
      expect(askAnswer).toEqual({ give: "give-postpub-open", state: "waiting" });

      const card = f.up().find((one) => one.id === cardOfUse(f));
      if (!card) throw new Error("expected Give approval card");
      await f.click(SECRET_GIVE_WORDS.allow, card);
      await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 10_000 });

      if (!giveCopy) throw new Error("expected published Give copy identity");
      expect(heard[0]?.state).toBe("given");
      expect(new GoogleClientStore(world.dir).read()).toEqual({
        id: SECOND_CLIENT_ID,
        secret: giveCopy.ref,
      });
      expect(existsSync(vaultValuePath(secretsDir, giveCopy.ref))).toBe(true);
      expect(existsSync(vaultValuePath(secretsDir, earlier.secret))).toBe(false);
      expect((await entries()).some((entry) => entry.ref === unrelatedRef)).toBe(true);

      await service.signIn("google", NOTICE_ACCEPTED, { connection: "google" });
      world.clock.now += 4_000_000;
      await expect(service.check("google")).resolves.toBeDefined();
      expect(service.view().integrations.find((row) => row.id === "google")?.health).toBe("ok");
    }

    // 2. Relock + ledger write error: published client stays live and `given`, retirement state is
    //    safely retained in memory, persists once writable, and retires the old entry on unlock.
    {
      const { world, f, custody, secretsDir, entries, heard, secretRef, unrelatedRef, service } =
        await setupPublishedGiveWorld();
      await service.keepClient("google", DESKTOP_FILE);
      await service.signIn("google", NOTICE_ACCEPTED);
      const earlier = new GoogleClientStore(world.dir).read();
      if (!earlier) throw new Error("expected primary client");
      const earlierMeta = (await entries()).find((entry) => entry.ref === earlier.secret);
      if (!earlierMeta) throw new Error("expected earlier client metadata");

      const ledgerObstacle = join(world.dir, "google-staged-cleanup.json");
      mkdirSync(ledgerObstacle, { recursive: true });
      writeFileSync(join(ledgerObstacle, "keep"), "blocks-rename", "utf8");

      const originalKeepHiddenEntry = f.settings.keepHiddenEntry.bind(f.settings);
      let giveCopy: HiddenSecretIdentity | undefined;
      f.settings.keepHiddenEntry = async (input) => {
        const kept = await originalKeepHiddenEntry(input);
        if (kept && input.source?.ref === secretRef) {
          giveCopy = { ref: kept.ref, version: kept.version, revision: kept.revision };
        }
        return kept;
      };

      // Relock custody right when post-publication retirement tries to forget `earlier.secret`.
      const originalForgetHidden = f.settings.forgetHidden.bind(f.settings);
      let lockedOnce = false;
      f.settings.forgetHidden = async (ref, expected) => {
        if (ref === earlier.secret && !lockedOnce) {
          lockedOnce = true;
          custody.state = "locked";
        }
        return originalForgetHidden(ref, expected);
      };

      const askAnswer = await f.settings.commandFor({ task: "task-postpub-lock" }).give?.({
        id: "give-postpub-lock",
        reason: "Replace primary Google client secret across ledger write error and relock",
        secret: secretRef,
        to: { place: "google-client", name: "Google", with: { client: SECOND_CLIENT_ID } },
      });
      expect(askAnswer).toEqual({ give: "give-postpub-lock", state: "waiting" });

      const card = f.up().find((one) => one.id === cardOfUse(f));
      if (!card) throw new Error("expected Give approval card");
      await f.click(SECRET_GIVE_WORDS.allow, card);
      await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 10_000 });

      if (!giveCopy) throw new Error("expected published Give copy identity");
      expect(heard[0]?.state).toBe("given");
      expect(new GoogleClientStore(world.dir).read()).toEqual({
        id: SECOND_CLIENT_ID,
        secret: giveCopy.ref,
      });
      expect(existsSync(vaultValuePath(secretsDir, giveCopy.ref))).toBe(true);
      expect(existsSync(vaultValuePath(secretsDir, earlier.secret))).toBe(true);

      // Clear the ledger obstacle while custody is still locked; next check drains & persists
      // the retained retirement state to disk safely before unlock.
      rmSync(ledgerObstacle, { recursive: true, force: true });
      await service.check("google").catch(() => undefined);
      await vi.waitFor(
        async () => {
          expect(await new GoogleStagedCleanupStore(world.dir).read()).toEqual([
            {
              ref: earlier.secret,
              version: earlierMeta.version,
              revision: earlierMeta.revision,
            },
          ]);
        },
        { timeout: 5_000 },
      );

      // Unlock custody: retained retirement drains cleanly and published client renews to `ok`.
      custody.state = "open";
      expect((await f.settings.view()).availability).toBe("available");
      expect(existsSync(vaultValuePath(secretsDir, earlier.secret))).toBe(false);
      expect(await new GoogleStagedCleanupStore(world.dir).read()).toEqual([]);
      expect(existsSync(vaultValuePath(secretsDir, giveCopy.ref))).toBe(true);
      expect((await entries()).some((entry) => entry.ref === unrelatedRef)).toBe(true);

      await service.signIn("google", NOTICE_ACCEPTED, { connection: "google" });
      world.clock.now += 4_000_000;
      await expect(service.check("google")).resolves.toBeDefined();
      expect(service.view().integrations.find((row) => row.id === "google")?.health).toBe("ok");
    }

    // 3. Defense-in-depth in `SecretGives`: even if a KeyPlace throws AFTER publishing our exact
    //    written copy, `give.ts` never classifies or deletes the live committed copy.
    {
      const { world, f, secretsDir, entries, heard, secretRef, unrelatedRef, service } =
        await setupPublishedGiveWorld({
          wrapPlace: (place) => ({
            ...place,
            find: async (to, caller) => {
              const found = await place.find(to, caller);
              if ("refused" in found) return found;
              return {
                ...found,
                give: async (key) => {
                  await found.give(key);
                  throw new Error("Simulated post-publication error after clients.write");
                },
              };
            },
          }),
        });
      await service.keepClient("google", DESKTOP_FILE);
      await service.signIn("google", NOTICE_ACCEPTED);

      const originalKeepHiddenEntry = f.settings.keepHiddenEntry.bind(f.settings);
      let giveCopy: HiddenSecretIdentity | undefined;
      f.settings.keepHiddenEntry = async (input) => {
        const kept = await originalKeepHiddenEntry(input);
        if (kept && input.source?.ref === secretRef) {
          giveCopy = { ref: kept.ref, version: kept.version, revision: kept.revision };
        }
        return kept;
      };
      const originalForgetHidden = f.settings.forgetHidden.bind(f.settings);
      let forgotPublishedCopy = false;
      f.settings.forgetHidden = async (ref, expected) => {
        if (giveCopy && ref === giveCopy.ref) forgotPublishedCopy = true;
        return originalForgetHidden(ref, expected);
      };

      const askAnswer = await f.settings.commandFor({ task: "task-postpub-throw" }).give?.({
        id: "give-postpub-throw",
        reason: "Guard published Give copy against post-publication place throw",
        secret: secretRef,
        to: { place: "google-client", name: "Google", with: { client: SECOND_CLIENT_ID } },
      });
      expect(askAnswer).toEqual({ give: "give-postpub-throw", state: "waiting" });

      const card = f.up().find((one) => one.id === cardOfUse(f));
      if (!card) throw new Error("expected Give approval card");
      await f.click(SECRET_GIVE_WORDS.allow, card);
      await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 10_000 });

      if (!giveCopy) throw new Error("expected published Give copy identity");
      expect(heard[0]?.state).toBe("given");
      expect(forgotPublishedCopy).toBe(false);
      expect(new GoogleClientStore(world.dir).read()).toEqual({
        id: SECOND_CLIENT_ID,
        secret: giveCopy.ref,
      });
      expect(existsSync(vaultValuePath(secretsDir, giveCopy.ref))).toBe(true);
      expect((await entries()).some((entry) => entry.ref === unrelatedRef)).toBe(true);

      await service.signIn("google", NOTICE_ACCEPTED, { connection: "google" });
      world.clock.now += 4_000_000;
      await expect(service.check("google")).resolves.toBeDefined();
      expect(service.view().integrations.find((row) => row.id === "google")?.health).toBe("ok");
    }
  }, 30_000);

  it("prevents Secrets Replace on the source from stranding a refused Give copy (open custody and across relock/reopen) while still updating a published Give copy", async () => {
    const setupReplaceGiveWorld = async (asksFile?: string) => {
      const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
      await world.binding.close?.();

      const heard: SecretGiveEnded[] = [];
      const custody = disposableCustody();
      const secretsDir = scratchDir("give-replace-source-secrets-");
      let activeOwner: ProtectedSecrets | undefined;
      const f = secretsFixture({
        joined: {
          ...(asksFile ? { asksFile } : {}),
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
      const secretEntry = (await entries()).find((entry) => entry.discoverable);
      if (!secretEntry) throw new Error("expected discoverable give secret");
      const unrelatedRef = await f.settings.keepHidden({
        label: "Other service token",
        value: Buffer.from("unrelated-replace-preserved", "utf8"),
      });
      if (!unrelatedRef) throw new Error("expected unrelated hidden entry");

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
      return {
        world,
        f,
        custody,
        secretsDir,
        entries,
        heard,
        secretRef: secretEntry.ref,
        unrelatedRef,
        service,
      };
    };

    // 1. Open custody: Secrets Replace runs on source while Give is paused between staging and refusal.
    {
      const { world, f, secretsDir, entries, heard, secretRef, unrelatedRef, service } =
        await setupReplaceGiveWorld();
      await service.keepClient("google", DESKTOP_FILE);
      await service.signIn("google", NOTICE_ACCEPTED);
      const earlier = new GoogleClientStore(world.dir).read();
      if (!earlier) throw new Error("expected primary client");

      const originalKeepHiddenEntry = f.settings.keepHiddenEntry.bind(f.settings);
      let giveCopy: HiddenSecretIdentity | undefined;
      f.settings.keepHiddenEntry = async (input) => {
        const kept = await originalKeepHiddenEntry(input);
        if (kept && input.source?.ref === secretRef) {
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

      const askAnswer = await f.settings.commandFor({ task: "task-replace-open" }).give?.({
        id: "give-replace-open",
        reason: "Replace Google client secret while source Replace races refusal",
        secret: secretRef,
        to: { place: "google-client", name: "Google", with: { client: SECOND_CLIENT_ID } },
      });
      expect(askAnswer).toEqual({ give: "give-replace-open", state: "waiting" });

      const card = f.up().find((one) => one.id === cardOfUse(f));
      if (!card) throw new Error("expected Give approval card");
      const clickPromise = f.click(SECRET_GIVE_WORDS.allow, card);
      await within(onFallback, "Give fallback for source Replace (open custody)");

      const beforeSource = (await entries()).find((entry) => entry.ref === secretRef);
      if (!beforeSource || !giveCopy) throw new Error("expected source & staged Give copy");

      // Replace the source secret while the unpublished Give copy is paused before refusal.
      const replaceView = await f.settings.put({
        ref: secretRef,
        label: beforeSource.label,
        value: "replaced-source-value-v2",
        environment: "",
        alwaysAllowed: false,
        expectedVersion: beforeSource.version,
        expectedRevision: beforeSource.revision,
      });
      expect(replaceView.saved).toEqual({ ref: secretRef, version: 2 });

      // Another window replaces primary's Google client so Give refuses.
      await service.keepClient("google", CLIENT_A_FILE, { connection: "google" });
      const newer = new GoogleClientStore(world.dir).read();
      if (newer?.id !== "111111111111-stagedcleanup.apps.googleusercontent.com")
        throw new Error("expected newer client");

      releaseFallback();
      await clickPromise;
      await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 10_000 });

      expect(heard[0]?.state).toBe("failed");
      expect(existsSync(vaultValuePath(secretsDir, giveCopy.ref))).toBe(false);
      const remaining = await entries();
      expect(remaining.find((entry) => entry.ref === giveCopy?.ref)).toBeUndefined();
      expect(remaining.find((entry) => entry.ref === secretRef)?.version).toBe(2);
      expect(remaining.some((entry) => entry.ref === newer.secret)).toBe(true);
      expect(remaining.some((entry) => entry.ref === unrelatedRef)).toBe(true);
      expect(new GoogleClientStore(world.dir).read()).toEqual(newer);
    }

    // 2. Across relock + restart + reopen (including an immediate Replace after unlock before
    //    drain completes): refused copy is never advanced and is cleanly removed on unlock.
    {
      const asksFile = join(scratchDir("give-replace-relock-asks-"), "secret-asks.json");
      const cleanupFile = join(dirname(asksFile), "secret-gives-cleanup.json");
      const { world, f, custody, secretsDir, entries, heard, secretRef, unrelatedRef, service } =
        await setupReplaceGiveWorld(asksFile);
      await service.keepClient("google", DESKTOP_FILE);
      await service.signIn("google", NOTICE_ACCEPTED);
      const earlier = new GoogleClientStore(world.dir).read();
      if (!earlier) throw new Error("expected primary client");

      const originalKeepHiddenEntry = f.settings.keepHiddenEntry.bind(f.settings);
      let giveCopy: HiddenSecretIdentity | undefined;
      f.settings.keepHiddenEntry = async (input) => {
        const kept = await originalKeepHiddenEntry(input);
        if (kept && input.source?.ref === secretRef) {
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

      const askAnswer = await f.settings.commandFor({ task: "task-replace-relock" }).give?.({
        id: "give-replace-relock",
        reason: "Replace Google client secret across source Replace and custody relock",
        secret: secretRef,
        to: { place: "google-client", name: "Google", with: { client: SECOND_CLIENT_ID } },
      });
      expect(askAnswer).toEqual({ give: "give-replace-relock", state: "waiting" });

      const card = f.up().find((one) => one.id === cardOfUse(f));
      if (!card) throw new Error("expected Give approval card");
      const clickPromise = f.click(SECRET_GIVE_WORDS.allow, card);
      await within(onFallback, "Give fallback for source Replace (relock)");

      const beforeSource = (await entries()).find((entry) => entry.ref === secretRef);
      if (!beforeSource || !giveCopy) throw new Error("expected source & staged Give copy");

      // Replace source secret while Give is paused, then replace Google client and relock custody.
      const replaceV2 = await f.settings.put({
        ref: secretRef,
        label: beforeSource.label,
        value: "replaced-source-value-v2",
        environment: "",
        alwaysAllowed: false,
        expectedVersion: beforeSource.version,
        expectedRevision: beforeSource.revision,
      });
      expect(replaceV2.saved).toEqual({ ref: secretRef, version: 2 });
      const v2Source = (await entries()).find((entry) => entry.ref === secretRef);
      if (!v2Source) throw new Error("expected v2 source");

      await service.keepClient("google", SECOND_CLIENT_FILE, { connection: "google" });
      const newer = new GoogleClientStore(world.dir).read();
      if (newer?.id !== SECOND_CLIENT_ID) throw new Error("expected replacement client");
      custody.state = "locked";

      releaseFallback();
      await clickPromise;
      await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 10_000 });

      expect(heard[0]?.state).toBe("failed");
      expect(existsSync(cleanupFile)).toBe(true);
      expect(existsSync(vaultValuePath(secretsDir, giveCopy.ref))).toBe(true);

      // Reopen Secrets after restart while locked, unlock, and immediately run ANOTHER Replace
      // on the source BEFORE `view()` drains pending cleanup.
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
        raise: () => {},
        withdraw: () => {},
        changed: () => {},
      });
      custody.state = "open";
      const replaceV3 = await reopened.put({
        ref: secretRef,
        label: v2Source.label,
        value: "replaced-source-value-v3",
        environment: "",
        alwaysAllowed: false,
        expectedVersion: v2Source.version,
        expectedRevision: v2Source.revision,
      });
      expect(replaceV3.saved).toEqual({ ref: secretRef, version: 3 });

      const unlockedView = await reopened.view();
      expect(unlockedView.availability).toBe("available");
      expect(existsSync(vaultValuePath(secretsDir, giveCopy.ref))).toBe(false);
      expect(existsSync(cleanupFile)).toBe(false);
      const afterMeta = reopenedOwner ? await reopenedOwner.metadata() : [];
      expect(afterMeta.find((entry) => entry.ref === secretRef)?.version).toBe(3);
      expect(existsSync(vaultValuePath(secretsDir, newer.secret))).toBe(true);
      expect(existsSync(vaultValuePath(secretsDir, unrelatedRef))).toBe(true);
      expect(new GoogleClientStore(world.dir).read()).toEqual(newer);
    }

    // 3. Positive control: if Secrets Replace runs while Give is paused and Give SUCCEEDS,
    //    the published copy is synced to the replaced source value and renews cleanly with it.
    {
      const { world, f, entries, heard, secretRef, service } = await setupReplaceGiveWorld();
      await service.keepClient("google", DESKTOP_FILE);
      await service.signIn("google", NOTICE_ACCEPTED);
      const earlier = new GoogleClientStore(world.dir).read();
      if (!earlier) throw new Error("expected primary client");

      const originalKeepHiddenEntry = f.settings.keepHiddenEntry.bind(f.settings);
      let giveCopy: HiddenSecretIdentity | undefined;
      f.settings.keepHiddenEntry = async (input) => {
        const kept = await originalKeepHiddenEntry(input);
        if (kept && input.source?.ref === secretRef) {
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

      const askAnswer = await f.settings.commandFor({ task: "task-replace-succeed" }).give?.({
        id: "give-replace-succeed",
        reason: "Replace Google client secret while source Replace races successful Give",
        secret: secretRef,
        to: { place: "google-client", name: "Google", with: { client: SECOND_CLIENT_ID } },
      });
      expect(askAnswer).toEqual({ give: "give-replace-succeed", state: "waiting" });

      const card = f.up().find((one) => one.id === cardOfUse(f));
      if (!card) throw new Error("expected Give approval card");
      const clickPromise = f.click(SECRET_GIVE_WORDS.allow, card);
      await within(onFallback, "Give fallback for source Replace (success control)");

      const beforeSource = (await entries()).find((entry) => entry.ref === secretRef);
      if (!beforeSource || !giveCopy) throw new Error("expected source & staged Give copy");

      // Rotate the source secret AND update Google's stand-in to accept ONLY the rotated secret.
      const rotatedSecret = "GOCSPX-rotated-during-give-v2";
      world.google.knobs.clients.set(SECOND_CLIENT_ID, rotatedSecret);
      const replaceV2 = await f.settings.put({
        ref: secretRef,
        label: beforeSource.label,
        value: rotatedSecret,
        environment: "",
        alwaysAllowed: false,
        expectedVersion: beforeSource.version,
        expectedRevision: beforeSource.revision,
      });
      expect(replaceV2.saved).toEqual({ ref: secretRef, version: 2 });

      releaseFallback();
      await clickPromise;
      await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 10_000 });

      expect(heard[0]?.state).toBe("given");
      expect(new GoogleClientStore(world.dir).read()).toEqual({
        id: SECOND_CLIENT_ID,
        secret: giveCopy.ref,
      });
      const publishedMeta = (await entries()).find((entry) => entry.ref === giveCopy?.ref);
      expect(publishedMeta?.source).toEqual({ ref: secretRef, version: 2 });

      // Signing in and renewing succeeds ONLY if the published copy received `rotatedSecret`.
      await service.signIn("google", NOTICE_ACCEPTED, { connection: "google" });
      world.clock.now += 4_000_000;
      await expect(service.check("google")).resolves.toBeDefined();
      expect(service.view().integrations.find((row) => row.id === "google")?.health).toBe("ok");
    }
  }, 30_000);
});
