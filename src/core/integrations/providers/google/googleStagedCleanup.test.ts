import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as m from "@shared/i18n/messages.generated";
import { NOTICE_ACCEPTED } from "@shared/integrations";
import { NO_MCP_POLICY } from "@shared/mcpPolicy";
import { afterEach, describe, expect, it } from "vitest";
import {
  OWN_CLIENT_ID,
  OWN_CLIENT_SECRET,
  SECOND_ACCOUNT,
  SECOND_CLIENT_ID,
  SECOND_CLIENT_SECRET,
} from "../../../../../tests/helpers/googleStandIn";
import { googleWorld, probeArrived } from "../../../../../tests/helpers/googleWorld";
import { asAView } from "../../../askedFromAView";
import { sha256 } from "../../../secrets/custody";
import { lateSecretKeys } from "../../../secrets/lateSecretKeys";
import { ProtectedSecrets } from "../../../secrets/protected";
import { openRecovery, type RecoveryFiles } from "../../../secrets/recoveryArchive";
import { IntegrationSettingsStore, IntegrationsService } from "../..";
import { SECRETS_LOCKED } from "./googleAccount";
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

function vaultFiles(secretsDir: string): string[] {
  const dir = join(secretsDir, "values");
  return existsSync(dir) ? readdirSync(dir) : [];
}

function corruptSealedEntry(secretsDir: string, ref: string): void {
  const path = vaultValuePath(secretsDir, ref);
  const parsed = JSON.parse(readFileSync(path, "utf8")) as {
    entry: unknown;
    mac: string;
    sealed: string;
  };
  const raw = Buffer.from(parsed.sealed, "base64");
  raw[raw.length - 1] = (raw[raw.length - 1] ?? 0) ^ 0xff;
  parsed.sealed = raw.toString("base64");
  writeFileSync(path, JSON.stringify(parsed), { mode: 0o600 });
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

async function setupLockedStagedRestart() {
  const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
  const unrelatedRef = await world.keys.keys.keepHidden({
    label: "Other service token",
    value: Buffer.from("unrelated-hidden-value", "utf8"),
  });
  if (!unrelatedRef) throw new Error("expected unrelated hidden entry");
  const captainView = await world.keys.keys.put({
    label: "Captain API key",
    value: "sk-captain-preserved-1234",
    environment: "",
    alwaysAllowed: false,
    expectedVersion: 0,
    expectedRevision: null,
  });
  const captainRef = captainView.saved?.ref;
  if (!captainRef) throw new Error("expected captain discoverable secret");

  await world.integrations.keepClient("google", DESKTOP_FILE);
  await world.integrations.signIn("google", NOTICE_ACCEPTED);
  await probeArrived(world);
  const client = new GoogleClientStore(world.dir).read();
  if (!client) throw new Error("expected connected client");
  corruptSealedEntry(world.keys.dir, client.secret);
  world.clock.now += 4_000_000;
  await expect(world.integrations.check("google")).rejects.toThrow(
    m.integrationsGoogleSetUpFirst(),
  );
  const recovery = world.integrations.view().integrations[0]?.client?.recovery;
  if (!recovery) throw new Error("expected recovery token");

  const originalKeepHiddenEntry = world.keys.keys.keepHiddenEntry.bind(world.keys.keys);
  let arrived!: () => void;
  let release!: () => void;
  const paused = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let staged: StagedSecretEntry | undefined;
  let held = false;
  world.keys.keys.keepHiddenEntry = async (input) => {
    const kept = await originalKeepHiddenEntry(input);
    if (!held && input.label === "Google client") {
      held = true;
      staged = kept;
      arrived();
      await gate;
    }
    return kept;
  };

  const winASave = world.integrations
    .keepClient("google", CLIENT_A_FILE, { recovery })
    .catch((error: unknown) => error);
  await paused;
  if (!staged?.revision) throw new Error("expected staged entry with revision");

  await world.integrations.remove("google");
  world.keys.custody.state = "locked";
  release();
  expect(((await winASave) as Error).message).toBe(m.integrationsMcpEditChanged());
  await world.binding.close?.();

  const cleanupStore = new GoogleStagedCleanupStore(world.dir);
  expect(await cleanupStore.read()).toEqual([staged]);

  // Restart with production lateSecretKeys wiring while custody is STILL locked.
  const late = lateSecretKeys(() => true);
  if (!world.setup) throw new Error("expected google setup");
  const restarted = googleIntegration({
    root: world.dir,
    keys: late.keys,
    ...world.setup,
    open: async () => {},
    now: () => world.clock.now,
    changed: () => {},
    version: "0.0.0-test",
    mcpPolicy: () => NO_MCP_POLICY,
  });
  cleanup.push(() => restarted.close?.());
  const restartedSecrets = world.keys.restart();
  late.attach(restartedSecrets);

  // Confirm initial locked reads (local + paired) keep staged cleanup pending.
  const localLocked = await restartedSecrets.view();
  const pairedLocked = await asAView(() => restartedSecrets.view(), { view: "paired-mac" });
  expect(localLocked.availability).toBe("locked");
  expect(pairedLocked.availability).toBe("locked");
  expect(await cleanupStore.read()).toEqual([staged]);

  return {
    world,
    restarted,
    restartedSecrets,
    cleanupStore,
    staged,
    unrelatedRef,
    captainRef,
  };
}

describe("Google staged secret cleanup reopen order and ref-reuse safety", () => {
  it("cleanup-led reopen of an externally unlocked vault via lateSecretKeys never deadlocks and unblocks local and paired Secrets reads", async () => {
    const { world, restarted, restartedSecrets, cleanupStore, staged, unrelatedRef, captainRef } =
      await setupLockedStagedRestart();

    // Custody unlocks externally while app is running with a locked owner.
    world.keys.custody.state = "open";

    // Intercept forgetHidden so we guarantee Google cleanup enters ready() FIRST (true
    // cleanup-led reopen), and launch concurrent local and paired Secrets reads right as
    // cleanup begins reopening the vault.
    const originalForgetHidden = restartedSecrets.forgetHidden.bind(restartedSecrets);
    let cleanupEnteredForget!: () => void;
    const forgetStarted = new Promise<void>((resolve) => {
      cleanupEnteredForget = resolve;
    });
    restartedSecrets.forgetHidden = async (ref, expected) => {
      cleanupEnteredForget();
      return originalForgetHidden(ref, expected);
    };

    const cleanupRun = restarted.moveKeys();
    await forgetStarted;
    // Allow cleanup's forgetHidden -> ready() to enter SecretsSettings.ready() first, then
    // issue concurrent local and paired Secrets views while the reopen is underway.
    const localRead = restartedSecrets.view();
    const pairedRead = asAView(() => restartedSecrets.view(), { view: "paired-mac" });

    const [_, localView, pairedView] = await within(
      Promise.all([cleanupRun, localRead, pairedRead]),
      "cleanup-led reopen with concurrent local and paired Secrets views",
    );

    expect(localView.availability).toBe("available");
    expect(pairedView.availability).toBe("available");
    expect(localView.entries.some((entry) => entry.ref === captainRef)).toBe(true);
    expect(pairedView.entries.some((entry) => entry.ref === captainRef)).toBe(true);
    expect(await cleanupStore.read()).toEqual([]);
    expect(existsSync(vaultValuePath(world.keys.dir, staged.ref))).toBe(false);
    expect(existsSync(vaultValuePath(world.keys.dir, unrelatedRef))).toBe(true);
    expect(existsSync(vaultValuePath(world.keys.dir, captainRef))).toBe(true);
    expect((await world.keys.entries()).map((entry) => entry.ref).sort()).toEqual(
      [captainRef, unrelatedRef].sort(),
    );
    expect(vaultFiles(world.keys.dir)).toHaveLength(2);
  }, 20_000);

  it("Secrets-led reopen (paired retry then local read) via lateSecretKeys drains only the tracked staged secret and preserves other entries", async () => {
    const { world, restartedSecrets, cleanupStore, staged, unrelatedRef, captainRef } =
      await setupLockedStagedRestart();

    world.keys.custody.state = "open";

    // Paired Secrets view retries FIRST and reopens the vault.
    const pairedView = await within(
      asAView(() => restartedSecrets.view(), { view: "paired-mac" }),
      "paired Secrets-led reopen",
    );
    const localView = await within(restartedSecrets.view(), "local Secrets follow-up view");

    expect(pairedView.availability).toBe("available");
    expect(localView.availability).toBe("available");
    expect(pairedView.entries.some((entry) => entry.ref === staged.ref)).toBe(false);
    expect(pairedView.entries.some((entry) => entry.ref === captainRef)).toBe(true);
    expect(localView.entries.some((entry) => entry.ref === captainRef)).toBe(true);
    expect(await cleanupStore.read()).toEqual([]);
    expect(existsSync(vaultValuePath(world.keys.dir, staged.ref))).toBe(false);
    expect(existsSync(vaultValuePath(world.keys.dir, unrelatedRef))).toBe(true);
    expect(existsSync(vaultValuePath(world.keys.dir, captainRef))).toBe(true);
    expect((await world.keys.entries()).map((entry) => entry.ref).sort()).toEqual(
      [captainRef, unrelatedRef].sort(),
    );
    expect(vaultFiles(world.keys.dir)).toHaveLength(2);
  }, 20_000);

  it("delayed duplicate immediate forgetHidden after ref reuse leaves the newly saved Google client, sealed entry, and sign-in renewal intact", async () => {
    const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
    // Keep primary google occupying `google-client` so fresh staged + new second-account clients
    // both receive `google-client-2` once the first `google-client-2` is deleted.
    await world.integrations.keepClient("google", DESKTOP_FILE);
    await world.integrations.signIn("google", NOTICE_ACCEPTED);
    await probeArrived(world);
    const primaryClient = new GoogleClientStore(world.dir).read();
    if (!primaryClient) throw new Error("expected primary client");
    corruptSealedEntry(world.keys.dir, primaryClient.secret);
    world.clock.now += 4_000_000;
    await expect(world.integrations.check("google")).rejects.toThrow(
      m.integrationsGoogleSetUpFirst(),
    );
    const recovery = world.integrations.view().integrations[0]?.client?.recovery;
    if (!recovery) throw new Error("expected recovery token");

    // Hold Window A after staging `google-client-2` (revA), and also hold Window A's immediate
    // forgetHidden call right after discardStagedSecret records it in GoogleStagedCleanupStore.
    const originalKeepHiddenEntry = world.keys.keys.keepHiddenEntry.bind(world.keys.keys);
    const originalForgetHidden = world.keys.keys.forgetHidden.bind(world.keys.keys);
    let keepArrived!: () => void;
    let releaseKeep!: () => void;
    const pausedAtKeep = new Promise<void>((resolve) => {
      keepArrived = resolve;
    });
    const keepGate = new Promise<void>((resolve) => {
      releaseKeep = resolve;
    });
    let staged: StagedSecretEntry | undefined;
    let heldKeep = false;
    world.keys.keys.keepHiddenEntry = async (input) => {
      const kept = await originalKeepHiddenEntry(input);
      if (!heldKeep && input.label === "Google client") {
        heldKeep = true;
        staged = kept;
        keepArrived();
        await keepGate;
      }
      return kept;
    };

    let forgetArrived!: () => void;
    let releaseForget!: () => void;
    const pausedAtImmediateForget = new Promise<void>((resolve) => {
      forgetArrived = resolve;
    });
    const forgetGate = new Promise<void>((resolve) => {
      releaseForget = resolve;
    });
    let heldImmediateForget = false;
    world.keys.keys.forgetHidden = async (ref, expected) => {
      if (!heldImmediateForget && staged && ref === staged.ref) {
        heldImmediateForget = true;
        forgetArrived();
        await forgetGate;
      }
      return originalForgetHidden(ref, expected);
    };

    const windowASave = world.integrations
      .keepClient("google", CLIENT_A_FILE, { recovery })
      .catch((error: unknown) => error);
    await pausedAtKeep;
    if (!staged?.revision) throw new Error("expected staged entry with revision");

    // Window B repairs primary client in place (keeping `google-client` occupied), then release A
    // so A declines publication and stalls on its immediate forgetHidden(staged.ref, expected).
    await world.integrations.keepClient("google", DESKTOP_FILE);
    releaseKeep();
    await pausedAtImmediateForget;

    // While Window A's immediate forget is delayed, availability drain deletes revA cleanly.
    const cleanupStore = new GoogleStagedCleanupStore(world.dir);
    expect(await cleanupStore.read()).toEqual([staged]);
    await world.keys.keys.view();
    expect(await cleanupStore.read()).toEqual([]);
    expect(existsSync(vaultValuePath(world.keys.dir, staged.ref))).toBe(false);

    // Now a second Google account saves SECOND_CLIENT_FILE and REUSES the exact same ref string
    // (`staged.ref`, e.g. `google-client-2`) with a new sealed revision (revB !== revA).
    world.google.knobs.account = SECOND_ACCOUNT;
    await world.integrations.keepClient("google", SECOND_CLIENT_FILE, { add: true });
    const second = await world.integrations.signIn("google", NOTICE_ACCEPTED, { add: true });
    await probeArrived(world);
    const secondSlot = second.id.slice("google-".length);
    const secondFolder = join(world.dir, GOOGLE_ACCOUNTS_FOLDER, secondSlot);
    const newClient = new GoogleClientStore(secondFolder).read();
    const newSignIn = new GoogleSignInStore(secondFolder).read();
    if (!newClient || !newSignIn) throw new Error("expected newly saved second account");
    expect(newClient.secret).toBe(staged.ref);
    expect(newClient.id).toBe(SECOND_CLIENT_ID);
    const newEntry = (await world.keys.entries()).find((entry) => entry.ref === newClient.secret);
    expect(newEntry?.revision).toBeTruthy();
    expect(newEntry?.revision).not.toBe(staged.revision);
    const sealedBytesBeforeDelayedForget = readFileSync(
      vaultValuePath(world.keys.dir, newClient.secret),
      "utf8",
    );

    // Release Window A's delayed immediate forgetHidden: conditioned on revA, it must NOT delete
    // the reused revB credential!
    releaseForget();
    expect(((await windowASave) as Error).message).toBe(m.integrationsMcpEditChanged());

    expect(new GoogleClientStore(secondFolder).read()).toEqual(newClient);
    expect(new GoogleSignInStore(secondFolder).read()).toEqual(newSignIn);
    expect(existsSync(vaultValuePath(world.keys.dir, newClient.secret))).toBe(true);
    expect(readFileSync(vaultValuePath(world.keys.dir, newClient.secret), "utf8")).toBe(
      sealedBytesBeforeDelayedForget,
    );
    expect(await cleanupStore.read()).toEqual([]);

    // Renewing the newly saved second account still succeeds cleanly.
    world.clock.now += 4_000_000;
    await expect(world.integrations.check(second.id)).resolves.toBeDefined();
    expect(
      world.integrations.view().integrations.find((row) => row.id === second.id),
    ).toMatchObject({
      account: SECOND_ACCOUNT,
      health: "ok",
      client: { kept: true },
    });
  }, 20_000);

  it("delayed drainStagedSecrets forgetHidden after immediate cleanup and ref reuse also leaves the reused client intact", async () => {
    const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
    await world.integrations.keepClient("google", DESKTOP_FILE);
    await world.integrations.signIn("google", NOTICE_ACCEPTED);
    await probeArrived(world);
    const primaryClient = new GoogleClientStore(world.dir).read();
    if (!primaryClient) throw new Error("expected primary client");
    corruptSealedEntry(world.keys.dir, primaryClient.secret);
    world.clock.now += 4_000_000;
    await expect(world.integrations.check("google")).rejects.toThrow(
      m.integrationsGoogleSetUpFirst(),
    );
    const recovery = world.integrations.view().integrations[0]?.client?.recovery;
    if (!recovery) throw new Error("expected recovery token");

    const originalKeepHiddenEntry = world.keys.keys.keepHiddenEntry.bind(world.keys.keys);
    const originalForgetHidden = world.keys.keys.forgetHidden.bind(world.keys.keys);
    let keepArrived!: () => void;
    let releaseKeep!: () => void;
    const pausedAtKeep = new Promise<void>((resolve) => {
      keepArrived = resolve;
    });
    const keepGate = new Promise<void>((resolve) => {
      releaseKeep = resolve;
    });
    let staged: StagedSecretEntry | undefined;
    let heldKeep = false;
    world.keys.keys.keepHiddenEntry = async (input) => {
      const kept = await originalKeepHiddenEntry(input);
      if (!heldKeep && input.label === "Google client") {
        heldKeep = true;
        staged = kept;
        keepArrived();
        await keepGate;
      }
      return kept;
    };

    const windowASave = world.integrations
      .keepClient("google", CLIENT_A_FILE, { recovery })
      .catch((error: unknown) => error);
    await pausedAtKeep;
    if (!staged?.revision) throw new Error("expected staged entry with revision");

    // Lock custody so Window A records `staged` in GoogleStagedCleanupStore, then unlock and hold
    // the drainStagedSecrets() forgetHidden call while immediate cleanup + ref reuse happen.
    await world.integrations.keepClient("google", DESKTOP_FILE);
    world.keys.custody.state = "locked";
    releaseKeep();
    expect(((await windowASave) as Error).message).toBe(m.integrationsMcpEditChanged());
    const cleanupStore = new GoogleStagedCleanupStore(world.dir);
    expect(await cleanupStore.read()).toEqual([staged]);

    world.keys.custody.state = "open";
    let drainForgetArrived!: () => void;
    let releaseDrainForget!: () => void;
    const pausedAtDrainForget = new Promise<void>((resolve) => {
      drainForgetArrived = resolve;
    });
    const drainForgetGate = new Promise<void>((resolve) => {
      releaseDrainForget = resolve;
    });
    let heldDrainForget = false;
    world.keys.keys.forgetHidden = async (ref, expected) => {
      if (!heldDrainForget && staged && ref === staged.ref) {
        heldDrainForget = true;
        drainForgetArrived();
        await drainForgetGate;
      }
      return originalForgetHidden(ref, expected);
    };

    // Start availability drain (pauses right before its forgetHidden executes).
    const viewPromise = world.keys.keys.view();
    await pausedAtDrainForget;

    // Delete revA directly via originalForgetHidden, then save a second Google account reusing
    // the exact same ref string with a new sealed revision revB and complete sign-in.
    expect(
      await originalForgetHidden(staged.ref, {
        version: staged.version,
        revision: staged.revision,
      }),
    ).toBe(true);
    expect(existsSync(vaultValuePath(world.keys.dir, staged.ref))).toBe(false);

    world.google.knobs.account = SECOND_ACCOUNT;
    await world.integrations.keepClient("google", SECOND_CLIENT_FILE, { add: true });
    const second = await world.integrations.signIn("google", NOTICE_ACCEPTED, { add: true });
    await probeArrived(world);
    const secondSlot = second.id.slice("google-".length);
    const secondFolder = join(world.dir, GOOGLE_ACCOUNTS_FOLDER, secondSlot);
    const newClient = new GoogleClientStore(secondFolder).read();
    if (!newClient) throw new Error("expected reused second client");
    expect(newClient.secret).toBe(staged.ref);
    const sealedBytesBeforeDrain = readFileSync(
      vaultValuePath(world.keys.dir, newClient.secret),
      "utf8",
    );

    // Release delayed drainStagedSecrets forgetHidden: conditioned on revA, it leaves revB intact.
    releaseDrainForget();
    await viewPromise;
    expect(existsSync(vaultValuePath(world.keys.dir, newClient.secret))).toBe(true);
    expect(readFileSync(vaultValuePath(world.keys.dir, newClient.secret), "utf8")).toBe(
      sealedBytesBeforeDrain,
    );
    expect(await cleanupStore.read()).toEqual([]);

    world.clock.now += 4_000_000;
    await expect(world.integrations.check(second.id)).resolves.toBeDefined();
    expect(world.integrations.view().integrations.find((row) => row.id === second.id)?.health).toBe(
      "ok",
    );
  }, 20_000);

  it("successful same-client-ID recovery across custody relock retires only the unshared replaced entry on unlock while keeping shared and unrelated entries intact", async () => {
    // 1. Unshared replaced entry: custody relocks after staging newRef and before retiring
    //    earlier.secret -> publication succeeds, earlierIdentity is queued in
    //    GoogleStagedCleanupStore, unlock deletes ONLY earlier.secret, and renewal succeeds.
    {
      const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
      const unrelatedRef = await world.keys.keys.keepHidden({
        label: "Other service token",
        value: Buffer.from("unrelated-replaced-secret", "utf8"),
      });
      if (!unrelatedRef) throw new Error("expected unrelated hidden entry");
      const captainView = await world.keys.keys.put({
        label: "Captain API key",
        value: "sk-captain-replaced-9876",
        environment: "",
        alwaysAllowed: false,
        expectedVersion: 0,
        expectedRevision: null,
      });
      const captainRef = captainView.saved?.ref;
      if (!captainRef) throw new Error("expected captain discoverable secret");

      await world.integrations.keepClient("google", DESKTOP_FILE);
      await world.integrations.signIn("google", NOTICE_ACCEPTED);
      await probeArrived(world);

      // Connect a second Google account with its own distinct client secret.
      world.google.knobs.account = SECOND_ACCOUNT;
      await world.integrations.keepClient("google", SECOND_CLIENT_FILE, { add: true });
      const second = await world.integrations.signIn("google", NOTICE_ACCEPTED, { add: true });
      await probeArrived(world);
      const secondFolder = join(
        world.dir,
        GOOGLE_ACCOUNTS_FOLDER,
        second.id.slice("google-".length),
      );
      const secondClient = new GoogleClientStore(secondFolder).read();
      if (!secondClient) throw new Error("expected second account client");

      const earlier = new GoogleClientStore(world.dir).read();
      if (!earlier) throw new Error("expected primary client");
      corruptSealedEntry(world.keys.dir, earlier.secret);
      const earlierLookup = await world.keys.keys.hiddenEntryIdentity(earlier.secret);
      if (earlierLookup.kind !== "entry") throw new Error("expected earlier hidden entry identity");
      const earlierIdentity = earlierLookup.identity;

      world.clock.now += 4_000_000;
      await expect(world.integrations.check("google")).rejects.toThrow(
        m.integrationsGoogleSetUpFirst(),
      );
      const recovery = world.integrations.view().integrations.find((row) => row.id === "google")
        ?.client?.recovery;
      if (!recovery) throw new Error("expected primary recovery token");

      // Relock live custody right after keepHiddenEntry writes the fresh secret and before
      // keepClient retires the replaced unshared entry.
      const originalKeepHiddenEntry = world.keys.keys.keepHiddenEntry.bind(world.keys.keys);
      let relockedOnce = false;
      let newRef: string | undefined;
      world.keys.keys.keepHiddenEntry = async (input) => {
        const kept = await originalKeepHiddenEntry(input);
        if (!relockedOnce && input.label === "Google client") {
          relockedOnce = true;
          newRef = kept?.ref;
          world.keys.custody.state = "locked";
        }
        return kept;
      };

      // Same-client-ID recovery publishes the fresh ref cleanly without undoing publication.
      await expect(
        world.integrations.keepClient("google", DESKTOP_FILE, { recovery }),
      ).resolves.toBeDefined();
      if (!newRef || newRef === earlier.secret)
        throw new Error("expected fresh secret ref distinct from replaced ref");
      expect(new GoogleClientStore(world.dir).read()).toEqual({
        id: OWN_CLIENT_ID,
        secret: newRef,
      });

      // While custody stays locked: custody was NOT bypassed and ONLY earlierIdentity is tracked.
      const cleanupStore = new GoogleStagedCleanupStore(world.dir);
      expect(await cleanupStore.read()).toEqual([earlierIdentity]);
      expect(existsSync(vaultValuePath(world.keys.dir, earlier.secret))).toBe(true);
      expect(existsSync(vaultValuePath(world.keys.dir, newRef))).toBe(true);
      expect(existsSync(vaultValuePath(world.keys.dir, secondClient.secret))).toBe(true);
      expect(existsSync(vaultValuePath(world.keys.dir, unrelatedRef))).toBe(true);
      expect(existsSync(vaultValuePath(world.keys.dir, captainRef))).toBe(true);

      // Unlock custody and read Secrets view: ONLY the retired earlier.secret is deleted.
      world.keys.custody.state = "open";
      const unlockedView = await world.keys.keys.view();
      expect(unlockedView.availability).toBe("available");
      expect(await cleanupStore.read()).toEqual([]);
      expect(existsSync(vaultValuePath(world.keys.dir, earlier.secret))).toBe(false);
      expect(existsSync(vaultValuePath(world.keys.dir, newRef))).toBe(true);
      expect(existsSync(vaultValuePath(world.keys.dir, secondClient.secret))).toBe(true);
      expect(existsSync(vaultValuePath(world.keys.dir, unrelatedRef))).toBe(true);
      expect(existsSync(vaultValuePath(world.keys.dir, captainRef))).toBe(true);

      // Both the repaired primary account and the second account renew cleanly.
      world.clock.now += 4_000_000;
      await expect(world.integrations.check("google")).resolves.toBeDefined();
      await expect(world.integrations.check(second.id)).resolves.toBeDefined();
      expect(
        world.integrations.view().integrations.find((row) => row.id === "google")?.health,
      ).toBe("ok");
      expect(
        world.integrations.view().integrations.find((row) => row.id === second.id)?.health,
      ).toBe("ok");
    }

    // 2. Shared replaced entry (adopted by a second account): guarded recovery across relock
    //    and unlock NEVER queues or deletes the shared secret entry.
    {
      const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
      await world.integrations.keepClient("google", DESKTOP_FILE);
      await world.integrations.signIn("google", NOTICE_ACCEPTED);
      await probeArrived(world);

      // Sign in as a second Google account on the primary row and Add it, adopting & sharing
      // the primary client's secret ref.
      world.google.knobs.account = SECOND_ACCOUNT;
      await world.integrations.signIn("google", NOTICE_ACCEPTED, { connection: "google" });
      await world.integrations.answerOtherAccount("google", true);

      const earlier = new GoogleClientStore(world.dir).read();
      if (!earlier) throw new Error("expected shared primary client");
      const secondRow = world.integrations.view().integrations.find((row) => row.id !== "google");
      if (!secondRow) throw new Error("expected adopted second account");
      const secondFolder = join(
        world.dir,
        GOOGLE_ACCOUNTS_FOLDER,
        secondRow.id.slice("google-".length),
      );
      expect(new GoogleClientStore(secondFolder).read()?.secret).toBe(earlier.secret);

      corruptSealedEntry(world.keys.dir, earlier.secret);
      world.clock.now += 4_000_000;
      await expect(world.integrations.check("google")).rejects.toThrow(
        m.integrationsGoogleSetUpFirst(),
      );
      const recovery = world.integrations.view().integrations.find((row) => row.id === "google")
        ?.client?.recovery;
      if (!recovery) throw new Error("expected recovery token on primary row");

      const originalKeepHiddenEntry = world.keys.keys.keepHiddenEntry.bind(world.keys.keys);
      let relockedOnce = false;
      let newRef: string | undefined;
      world.keys.keys.keepHiddenEntry = async (input) => {
        const kept = await originalKeepHiddenEntry(input);
        if (!relockedOnce && input.label === "Google client") {
          relockedOnce = true;
          newRef = kept?.ref;
          world.keys.custody.state = "locked";
        }
        return kept;
      };

      await expect(
        world.integrations.keepClient("google", DESKTOP_FILE, { recovery }),
      ).resolves.toBeDefined();
      if (!newRef || newRef === earlier.secret) throw new Error("expected new ref for primary");

      const cleanupStore = new GoogleStagedCleanupStore(world.dir);
      expect(await cleanupStore.read()).toEqual([]);

      world.keys.custody.state = "open";
      await world.keys.keys.view();
      expect(existsSync(vaultValuePath(world.keys.dir, earlier.secret))).toBe(true);
      expect(existsSync(vaultValuePath(world.keys.dir, newRef))).toBe(true);
      world.clock.now += 4_000_000;
      await expect(world.integrations.check("google")).resolves.toBeDefined();
      expect(
        world.integrations.view().integrations.find((row) => row.id === "google")?.health,
      ).toBe("ok");
    }
  }, 25_000);

  it("late Add adopting a queued retired ref while locked survives unlock and renews cleanly while unrelated entries stay intact", async () => {
    const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
    const unrelatedRef = await world.keys.keys.keepHidden({
      label: "Other service token",
      value: Buffer.from("unrelated-late-add-secret", "utf8"),
    });
    if (!unrelatedRef) throw new Error("expected unrelated hidden entry");

    await world.integrations.keepClient("google", DESKTOP_FILE);
    await world.integrations.signIn("google", NOTICE_ACCEPTED);
    await probeArrived(world);
    const earlier = new GoogleClientStore(world.dir).read();
    if (!earlier) throw new Error("expected original client record");
    const earlierLookup = await world.keys.keys.hiddenEntryIdentity(earlier.secret);
    if (earlierLookup.kind !== "entry") throw new Error("expected original hidden entry identity");
    const earlierIdentity = earlierLookup.identity;

    // Leave Add open after a sign-in on the original row returns as SECOND_ACCOUNT.
    world.google.knobs.account = SECOND_ACCOUNT;
    await world.integrations.signIn("google", NOTICE_ACCEPTED, { connection: "google" });
    expect(world.integrations.view().otherAccount).toMatchObject({
      connection: "google",
      account: SECOND_ACCOUNT,
    });

    // Replace the original row's client with a different client ID and relock right after staging
    // so retirement of `earlier.secret` is queued in GoogleStagedCleanupStore.
    const originalKeepHiddenEntry = world.keys.keys.keepHiddenEntry.bind(world.keys.keys);
    let relockedOnce = false;
    let replacementRef: string | undefined;
    world.keys.keys.keepHiddenEntry = async (input) => {
      const kept = await originalKeepHiddenEntry(input);
      if (!relockedOnce && input.label === "Google client") {
        relockedOnce = true;
        replacementRef = kept?.ref;
        world.keys.custody.state = "locked";
      }
      return kept;
    };

    await expect(
      world.integrations.keepClient("google", SECOND_CLIENT_FILE, { connection: "google" }),
    ).resolves.toBeDefined();
    if (!replacementRef || replacementRef === earlier.secret)
      throw new Error("expected replacement ref distinct from earlier ref");

    const cleanupStore = new GoogleStagedCleanupStore(world.dir);
    expect(await cleanupStore.read()).toEqual([earlierIdentity]);

    // Accept Add while custody is STILL locked so the new row adopts `earlier.secret`
    // and drops its queued cleanup record immediately.
    const added = await world.integrations.answerOtherAccount("google", true);
    if (!added.id) throw new Error("expected adopted account id");
    const adoptedFolder = join(world.dir, GOOGLE_ACCOUNTS_FOLDER, added.id.slice("google-".length));
    expect(new GoogleClientStore(adoptedFolder).read()).toEqual({
      id: OWN_CLIENT_ID,
      secret: earlier.secret,
    });
    expect(await cleanupStore.read()).toEqual([]);

    // Unlock custody and drain via Secrets view: drain sees live ownership of `earlier.secret`,
    // drops the cleanup record WITHOUT deleting the adopted vault secret, and preserves unrelated.
    world.keys.custody.state = "open";
    const unlockedView = await world.keys.keys.view();
    expect(unlockedView.availability).toBe("available");
    expect(await cleanupStore.read()).toEqual([]);
    expect(existsSync(vaultValuePath(world.keys.dir, earlier.secret))).toBe(true);
    expect(existsSync(vaultValuePath(world.keys.dir, replacementRef))).toBe(true);
    expect(existsSync(vaultValuePath(world.keys.dir, unrelatedRef))).toBe(true);

    // The adopted row renews cleanly using its adopted `earlier.secret`.
    world.clock.now += 4_000_000;
    await expect(world.integrations.check(added.id)).resolves.toBeDefined();
    expect(world.integrations.view().integrations.find((row) => row.id === added.id)).toMatchObject(
      {
        account: SECOND_ACCOUNT,
        health: "ok",
        client: { kept: true },
      },
    );
  }, 20_000);

  it("lock -> open -> relock still captures the replaced client's exact identity during staging and retires only it on unlock", async () => {
    const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
    const unrelatedRef = await world.keys.keys.keepHidden({
      label: "Other service token",
      value: Buffer.from("unrelated-lock-open-relock-secret", "utf8"),
    });
    if (!unrelatedRef) throw new Error("expected unrelated hidden entry");

    await world.integrations.keepClient("google", DESKTOP_FILE);
    await world.integrations.signIn("google", NOTICE_ACCEPTED);
    await probeArrived(world);
    const earlier = new GoogleClientStore(world.dir).read();
    if (!earlier) throw new Error("expected primary client");
    corruptSealedEntry(world.keys.dir, earlier.secret);
    const expectedLookup = await world.keys.keys.hiddenEntryIdentity(earlier.secret);
    if (expectedLookup.kind !== "entry") throw new Error("expected earlier hidden entry identity");
    const expectedEarlierIdentity = expectedLookup.identity;

    world.clock.now += 4_000_000;
    await expect(world.integrations.check("google")).rejects.toThrow(
      m.integrationsGoogleSetUpFirst(),
    );
    const recovery = world.integrations.view().integrations.find((row) => row.id === "google")
      ?.client?.recovery;
    if (!recovery) throw new Error("expected recovery token");

    // Start LOCKED so the initial pre-staging hiddenEntryIdentity() returns { kind: "unavailable" };
    // open custody for keepHiddenEntry() staging; relock immediately before retirement runs.
    const originalIdentity = world.keys.keys.hiddenEntryIdentity.bind(world.keys.keys);
    const originalKeepHiddenEntry = world.keys.keys.keepHiddenEntry.bind(world.keys.keys);
    let preReadWasUnavailable = false;
    world.keys.keys.hiddenEntryIdentity = async (ref) => {
      const result = await originalIdentity(ref);
      if (ref === earlier.secret && result.kind === "unavailable") preReadWasUnavailable = true;
      return result;
    };
    let cycled = false;
    let newRef: string | undefined;
    world.keys.keys.keepHiddenEntry = async (input) => {
      if (!cycled && input.label === "Google client") {
        cycled = true;
        world.keys.custody.state = "open";
        const kept = await originalKeepHiddenEntry(input);
        newRef = kept?.ref;
        world.keys.custody.state = "locked";
        return kept;
      }
      return originalKeepHiddenEntry(input);
    };

    world.keys.custody.state = "locked";
    await expect(
      world.integrations.keepClient("google", DESKTOP_FILE, { recovery }),
    ).resolves.toBeDefined();
    expect(preReadWasUnavailable).toBe(true);
    if (!newRef || newRef === earlier.secret) throw new Error("expected fresh published ref");
    expect(new GoogleClientStore(world.dir).read()).toEqual({
      id: OWN_CLIENT_ID,
      secret: newRef,
    });

    // While relocked: exact { ref, version, revision } is recorded in GoogleStagedCleanupStore.
    const cleanupStore = new GoogleStagedCleanupStore(world.dir);
    expect(await cleanupStore.read()).toEqual([expectedEarlierIdentity]);
    expect(existsSync(vaultValuePath(world.keys.dir, earlier.secret))).toBe(true);
    expect(existsSync(vaultValuePath(world.keys.dir, newRef))).toBe(true);
    expect(existsSync(vaultValuePath(world.keys.dir, unrelatedRef))).toBe(true);

    // Unlocking retires ONLY the replaced entry and leaves newRef + unrelatedRef intact.
    world.keys.custody.state = "open";
    const unlockedView = await world.keys.keys.view();
    expect(unlockedView.availability).toBe("available");
    expect(await cleanupStore.read()).toEqual([]);
    expect(existsSync(vaultValuePath(world.keys.dir, earlier.secret))).toBe(false);
    expect(existsSync(vaultValuePath(world.keys.dir, newRef))).toBe(true);
    expect(existsSync(vaultValuePath(world.keys.dir, unrelatedRef))).toBe(true);

    // Repaired connection renews cleanly.
    world.clock.now += 4_000_000;
    await expect(world.integrations.check("google")).resolves.toBeDefined();
    expect(world.integrations.view().integrations.find((row) => row.id === "google")?.health).toBe(
      "ok",
    );
  }, 20_000);

  it("open held Add offer preserves the held client ref across open-custody replacement and retires it immediately if dismissed", async () => {
    const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
    await world.integrations.keepClient("google", DESKTOP_FILE);
    await world.integrations.signIn("google", NOTICE_ACCEPTED);
    await probeArrived(world);
    const earlier = new GoogleClientStore(world.dir).read();
    if (!earlier) throw new Error("expected original client");

    // Leave Add open referencing `earlier.secret`.
    world.google.knobs.account = SECOND_ACCOUNT;
    await world.integrations.signIn("google", NOTICE_ACCEPTED, { connection: "google" });

    // Replacing `google`'s client under open custody stages a fresh ref (never mutating in place)
    // and defers retiring `earlier.secret` while Add is still open.
    await expect(
      world.integrations.keepClient("google", DESKTOP_FILE, { connection: "google" }),
    ).resolves.toBeDefined();
    const replaced = new GoogleClientStore(world.dir).read();
    if (!replaced || replaced.secret === earlier.secret)
      throw new Error("expected fresh ref while held Add offer still references earlier.secret");
    expect(existsSync(vaultValuePath(world.keys.dir, earlier.secret))).toBe(true);

    // Dismissing Add ("Not now") clears `held` and retires `earlier.secret` immediately.
    await world.integrations.answerOtherAccount("google", false);
    expect(existsSync(vaultValuePath(world.keys.dir, earlier.secret))).toBe(false);
    expect(existsSync(vaultValuePath(world.keys.dir, replaced.secret))).toBe(true);
    expect(await new GoogleStagedCleanupStore(world.dir).read()).toEqual([]);
  }, 20_000);

  it("unavailable identity read refuses publication without orphaning old or staged entries, while confirmed absence publishes cleanly", async () => {
    // 1. Unavailable identity read: never publishes replacement, preserves earlier client record,
    //    tracks the rejected staged secret across relock, and cleans up ONLY staged on unlock.
    {
      const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
      const unrelatedRef = await world.keys.keys.keepHidden({
        label: "Other service token",
        value: Buffer.from("unrelated-unavail-identity", "utf8"),
      });
      if (!unrelatedRef) throw new Error("expected unrelated hidden entry");

      await world.integrations.keepClient("google", DESKTOP_FILE);
      await world.integrations.signIn("google", NOTICE_ACCEPTED);
      await probeArrived(world);
      const earlier = new GoogleClientStore(world.dir).read();
      if (!earlier) throw new Error("expected original client");
      corruptSealedEntry(world.keys.dir, earlier.secret);

      world.clock.now += 4_000_000;
      await expect(world.integrations.check("google")).rejects.toThrow(
        m.integrationsGoogleSetUpFirst(),
      );
      const recovery = world.integrations.view().integrations.find((row) => row.id === "google")
        ?.client?.recovery;
      if (!recovery) throw new Error("expected recovery token");

      // Simulate an identity read that stays `{ kind: "unavailable" }` across staging and relocks
      // right after staging writes the fresh secret.
      const originalKeepHiddenEntry = world.keys.keys.keepHiddenEntry.bind(world.keys.keys);
      let stagedEntry: StagedSecretEntry | undefined;
      world.keys.keys.hiddenEntryIdentity = async () => ({ kind: "unavailable" });
      world.keys.keys.keepHiddenEntry = async (input) => {
        const kept = await originalKeepHiddenEntry(input);
        if (kept && input.label === "Google client") {
          stagedEntry = { ref: kept.ref, version: kept.version, revision: kept.revision };
          world.keys.custody.state = "locked";
          return { ...kept, inspected: { kind: "unavailable" } };
        }
        return kept;
      };

      await expect(
        world.integrations.keepClient("google", DESKTOP_FILE, { recovery }),
      ).rejects.toThrow(/Secrets is locked|locked/i);
      if (!stagedEntry) throw new Error("expected staged entry before refusal");

      // Publication was refused: google-client.json STILL points to `earlier`, and ONLY the
      // rejected `stagedEntry` is queued for unlock cleanup.
      expect(new GoogleClientStore(world.dir).read()).toEqual(earlier);
      const cleanupStore = new GoogleStagedCleanupStore(world.dir);
      expect(await cleanupStore.read()).toEqual([stagedEntry]);

      // Unlocking cleans up ONLY `stagedEntry` while keeping `earlier.secret` and `unrelatedRef`.
      world.keys.custody.state = "open";
      await world.keys.keys.view();
      expect(await cleanupStore.read()).toEqual([]);
      expect(existsSync(vaultValuePath(world.keys.dir, stagedEntry.ref))).toBe(false);
      expect(existsSync(vaultValuePath(world.keys.dir, earlier.secret))).toBe(true);
      expect(existsSync(vaultValuePath(world.keys.dir, unrelatedRef))).toBe(true);
    }

    // 2. Confirmed absence (`ENOENT` under open custody) publishes replacement cleanly.
    {
      const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
      await world.integrations.keepClient("google", DESKTOP_FILE);
      const earlier = new GoogleClientStore(world.dir).read();
      if (!earlier) throw new Error("expected earlier client");
      // Remove the vault file directly so open custody confirms `{ kind: "absent" }`.
      expect(await world.keys.keys.forgetHidden(earlier.secret)).toBe(true);
      expect(await world.keys.keys.hiddenEntryIdentity(earlier.secret)).toEqual({
        kind: "absent",
      });
      await expect(
        world.integrations.keepClient("google", SECOND_CLIENT_FILE),
      ).resolves.toBeDefined();
      const published = new GoogleClientStore(world.dir).read();
      expect(published?.id).toBe(SECOND_CLIENT_ID);
      expect(await new GoogleStagedCleanupStore(world.dir).read()).toEqual([]);
    }
  }, 20_000);

  it("held fallback hiddenEntryIdentity enforces target validity synchronously before clients.write on account removal and client replacement", async () => {
    // 1. Account removed in another window during held fallback hiddenEntryIdentity:
    //    rejects cleanly, never recreates the removed folder, discards ONLY the staged secret.
    {
      const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
      const unrelatedRef = await world.keys.keys.keepHidden({
        label: "Other service token",
        value: Buffer.from("unrelated-fallback-removal", "utf8"),
      });
      if (!unrelatedRef) throw new Error("expected unrelated hidden entry");

      await world.integrations.keepClient("google", DESKTOP_FILE);
      await world.integrations.signIn("google", NOTICE_ACCEPTED);
      await probeArrived(world);
      const primaryClient = new GoogleClientStore(world.dir).read();
      if (!primaryClient) throw new Error("expected primary client");

      // Add a second account with its own distinct client in its own slot folder.
      world.google.knobs.account = SECOND_ACCOUNT;
      await world.integrations.keepClient("google", SECOND_CLIENT_FILE, { add: true });
      const second = await world.integrations.signIn("google", NOTICE_ACCEPTED, {
        add: true,
      });
      if (!second.id) throw new Error("expected second account id");
      const secondFolder = join(
        world.dir,
        GOOGLE_ACCOUNTS_FOLDER,
        second.id.slice("google-".length),
      );
      const secondClient = new GoogleClientStore(secondFolder).read();
      if (!secondClient) throw new Error("expected second account client");

      corruptSealedEntry(world.keys.dir, secondClient.secret);
      world.clock.now += 4_000_000;
      await expect(world.integrations.check(second.id)).rejects.toThrow(
        m.integrationsGoogleSetUpFirst(),
      );
      const recovery = world.integrations.view().integrations.find((row) => row.id === second.id)
        ?.client?.recovery;
      if (!recovery) throw new Error("expected recovery token on second account");

      const originalIdentity = world.keys.keys.hiddenEntryIdentity.bind(world.keys.keys);
      const originalKeepHiddenEntry = world.keys.keys.keepHiddenEntry.bind(world.keys.keys);
      let stagedRef: string | undefined;
      let identityCalls = 0;
      let fallbackReached!: () => void;
      const onFallback = new Promise<void>((resolve) => {
        fallbackReached = resolve;
      });
      let releaseFallback!: () => void;
      const fallbackGate = new Promise<void>((resolve) => {
        releaseFallback = resolve;
      });

      world.keys.keys.hiddenEntryIdentity = async (ref) => {
        if (ref === secondClient.secret) {
          identityCalls += 1;
          if (identityCalls === 1) return { kind: "unavailable" };
          if (identityCalls === 2) {
            fallbackReached();
            await fallbackGate;
            return originalIdentity(ref);
          }
        }
        return originalIdentity(ref);
      };
      world.keys.keys.keepHiddenEntry = async (input) => {
        const kept = await originalKeepHiddenEntry(input);
        if (kept && input.label === "Google client") {
          stagedRef = kept.ref;
          return { ...kept, inspected: { kind: "unavailable" } };
        }
        return kept;
      };

      const winASave = world.integrations
        .keepClient("google", SECOND_CLIENT_FILE, { recovery })
        .catch((error: unknown) => error);
      await within(onFallback, "fallback hiddenEntryIdentity during second-account removal");
      if (!stagedRef) throw new Error("expected staged ref before fallback hold");

      // Window B removes the second account while Window A awaits fallback identity read.
      await world.integrations.remove(second.id);
      expect(existsSync(secondFolder)).toBe(false);

      releaseFallback();
      expect(((await winASave) as Error).message).toBe(m.integrationsMcpEditChanged());

      // Removed folder stayed absent; staged secret was cleaned up; primary & unrelated intact.
      expect(existsSync(secondFolder)).toBe(false);
      expect(existsSync(vaultValuePath(world.keys.dir, stagedRef))).toBe(false);
      expect(existsSync(vaultValuePath(world.keys.dir, primaryClient.secret))).toBe(true);
      expect(existsSync(vaultValuePath(world.keys.dir, unrelatedRef))).toBe(true);
      expect(await new GoogleStagedCleanupStore(world.dir).read()).toEqual([]);
    }

    // 2. Client replaced in another window during held fallback hiddenEntryIdentity:
    //    rejects cleanly, preserves the newer client, discards ONLY the staged secret.
    {
      const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
      const unrelatedRef = await world.keys.keys.keepHidden({
        label: "Other service token",
        value: Buffer.from("unrelated-fallback-replace", "utf8"),
      });
      if (!unrelatedRef) throw new Error("expected unrelated hidden entry");

      await world.integrations.keepClient("google", DESKTOP_FILE);
      await world.integrations.signIn("google", NOTICE_ACCEPTED);
      await probeArrived(world);
      const earlier = new GoogleClientStore(world.dir).read();
      if (!earlier) throw new Error("expected primary client");

      corruptSealedEntry(world.keys.dir, earlier.secret);
      world.clock.now += 4_000_000;
      await expect(world.integrations.check("google")).rejects.toThrow(
        m.integrationsGoogleSetUpFirst(),
      );
      const recovery = world.integrations.view().integrations.find((row) => row.id === "google")
        ?.client?.recovery;
      if (!recovery) throw new Error("expected recovery token on primary account");

      const originalIdentity = world.keys.keys.hiddenEntryIdentity.bind(world.keys.keys);
      const originalKeepHiddenEntry = world.keys.keys.keepHiddenEntry.bind(world.keys.keys);
      let stagedRef: string | undefined;
      let identityCalls = 0;
      let fallbackReached!: () => void;
      const onFallback = new Promise<void>((resolve) => {
        fallbackReached = resolve;
      });
      let releaseFallback!: () => void;
      const fallbackGate = new Promise<void>((resolve) => {
        releaseFallback = resolve;
      });

      world.keys.keys.hiddenEntryIdentity = async (ref) => {
        if (ref === earlier.secret) {
          identityCalls += 1;
          if (identityCalls === 1) return { kind: "unavailable" };
          if (identityCalls === 2) {
            fallbackReached();
            await fallbackGate;
            return originalIdentity(ref);
          }
        }
        return originalIdentity(ref);
      };
      let interceptedFirst = false;
      world.keys.keys.keepHiddenEntry = async (input) => {
        const kept = await originalKeepHiddenEntry(input);
        if (!interceptedFirst && kept && input.label === "Google client") {
          interceptedFirst = true;
          stagedRef = kept.ref;
          return { ...kept, inspected: { kind: "unavailable" } };
        }
        return kept;
      };

      const winASave = world.integrations
        .keepClient("google", DESKTOP_FILE, { recovery })
        .catch((error: unknown) => error);
      await within(onFallback, "fallback hiddenEntryIdentity during client replacement");
      if (!stagedRef) throw new Error("expected staged ref before fallback hold");

      // Window B replaces `google`'s client with SECOND_CLIENT_FILE while Window A is held.
      await expect(
        world.integrations.keepClient("google", SECOND_CLIENT_FILE, { connection: "google" }),
      ).resolves.toBeDefined();
      const newer = new GoogleClientStore(world.dir).read();
      if (!newer || newer.id !== SECOND_CLIENT_ID)
        throw new Error("expected Window B newer client");

      releaseFallback();
      expect(((await winASave) as Error).message).toBe(m.integrationsMcpEditChanged());

      // Newer client survived untouched; Window A's staged secret was cleaned up; unrelated intact.
      expect(new GoogleClientStore(world.dir).read()).toEqual(newer);
      expect(existsSync(vaultValuePath(world.keys.dir, newer.secret))).toBe(true);
      expect(existsSync(vaultValuePath(world.keys.dir, stagedRef))).toBe(false);
      expect(existsSync(vaultValuePath(world.keys.dir, unrelatedRef))).toBe(true);
      expect(await new GoogleStagedCleanupStore(world.dir).read()).toEqual([]);
    }
  }, 25_000);

  it("profile-wait sign-in racing with in-flight or completed forgetHidden refuses stale Add without saving a broken row", async () => {
    const runRace = async (mode: "immediate-inflight" | "drain-inflight" | "already-deleted") => {
      const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
      await world.binding.close?.();

      // Build an IntegrationsService over the same stand-in Google & real Secrets with a
      // fetchImpl that lets us hold the second sign-in's Gmail profile response.
      let holdNextProfile = false;
      let profileArrived!: () => void;
      const onProfile = new Promise<void>((resolve) => {
        profileArrived = resolve;
      });
      let releaseProfile!: () => void;
      const profileGate = new Promise<void>((resolve) => {
        releaseProfile = resolve;
      });

      const fetchWithProfileGate: typeof fetch = async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (holdNextProfile && url.includes("/gmail/v1/users/me/profile")) {
          holdNextProfile = false;
          profileArrived();
          await profileGate;
        }
        return fetch(input, init);
      };

      let service: IntegrationsService | undefined;
      const binding = googleIntegration({
        root: world.dir,
        keys: world.keys.keys,
        endpoints: world.setup.endpoints,
        fetch: fetchWithProfileGate,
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
        readers: { is: () => false, holds: () => undefined },
        asks: {
          keep: (taskId, ask) => world.tasks.delivery.keepWriteAsk(taskId, ask),
          keepForFirstmate: (ask) => `integration-ask-${ask.id}`,
          keepForPanel: (ask) => ({ card: `panel-ask-${ask.id}` }),
          take: (taskId, askId) => world.tasks.delivery.takeWriteAsk(taskId, askId),
          record: (taskId, askId, outcome) =>
            world.tasks.delivery.recordWriteAskOutcome(taskId, askId, outcome),
          allow: (taskId, allowance) => world.tasks.delivery.allowIntegration(taskId, allowance),
          allowances: (taskId) => world.tasks.delivery.integrationAllowances(taskId),
        },
        reads: world.reads,
        files: {
          refusal: () => undefined,
          save: async (_taskId, name) => ({ file: name, path: join(world.dir, name) }),
        },
        now: () => world.clock.now,
        push: () => {},
      });
      cleanup.push(() => service?.dispose());

      const unrelatedRef = await world.keys.keys.keepHidden({
        label: "Other service token",
        value: Buffer.from(`unrelated-race-${mode}`, "utf8"),
      });
      if (!unrelatedRef) throw new Error("expected unrelated hidden entry");

      await service.keepClient("google", DESKTOP_FILE);
      await service.signIn("google", NOTICE_ACCEPTED);
      const earlier = new GoogleClientStore(world.dir).read();
      if (!earlier) throw new Error("expected initial Google client");

      // Start signing in as SECOND_ACCOUNT on `google`, holding the Gmail profile response so
      // `held` is NOT set yet while Window B replaces the client and begins `forgetHidden`.
      world.google.knobs.account = SECOND_ACCOUNT;
      holdNextProfile = true;
      const signInPromise = service.signIn("google", NOTICE_ACCEPTED, { connection: "google" });
      await within(onProfile, "Gmail profile fetch held");

      const originalForgetHidden = world.keys.keys.forgetHidden.bind(world.keys.keys);
      const originalKeepHiddenEntry = world.keys.keys.keepHiddenEntry.bind(world.keys.keys);
      let forgetStarted!: () => void;
      const onForget = new Promise<void>((resolve) => {
        forgetStarted = resolve;
      });
      let releaseForget!: () => void;
      const forgetGate = new Promise<void>((resolve) => {
        releaseForget = resolve;
      });

      let pendingForget: Promise<unknown>;
      if (mode === "drain-inflight") {
        // Relock right after staging so `discardStagedSecret` queues `earlier.secret` in
        // GoogleStagedCleanupStore, then unlock so `drainStagedSecrets()` starts `forgetHidden`
        // and holds inside `deletingRefs`.
        let relocked = false;
        world.keys.keys.keepHiddenEntry = async (input) => {
          const kept = await originalKeepHiddenEntry(input);
          if (!relocked && input.label === "Google client") {
            relocked = true;
            world.keys.custody.state = "locked";
          }
          return kept;
        };
        await service.keepClient("google", SECOND_CLIENT_FILE, { connection: "google" });
        expect((await new GoogleStagedCleanupStore(world.dir).read()).map((e) => e.ref)).toEqual([
          earlier.secret,
        ]);

        let heldDrainForget = false;
        world.keys.keys.forgetHidden = async (ref, expected) => {
          if (!heldDrainForget && ref === earlier.secret) {
            heldDrainForget = true;
            forgetStarted();
            await forgetGate;
          }
          return originalForgetHidden(ref, expected);
        };
        world.keys.custody.state = "open";
        pendingForget = world.keys.keys.view();
        await within(onForget, "drainStagedSecrets forgetHidden held on earlier client secret");
      } else {
        // Hold `forgetHidden(earlier.secret)` right after the ownership check inside `discardStagedSecret`.
        let heldImmediateForget = false;
        world.keys.keys.forgetHidden = async (ref, expected) => {
          if (!heldImmediateForget && ref === earlier.secret) {
            heldImmediateForget = true;
            forgetStarted();
            await forgetGate;
          }
          return originalForgetHidden(ref, expected);
        };
        pendingForget = service.keepClient("google", SECOND_CLIENT_FILE, {
          connection: "google",
        });
        await within(onForget, "discardStagedSecret forgetHidden held on earlier client secret");
        if (mode === "already-deleted") {
          releaseForget();
          await pendingForget;
        }
      }

      // Now release the Gmail profile response so the Add offer appears for SECOND_ACCOUNT.
      releaseProfile();
      await signInPromise;
      expect(service.view().otherAccount).toMatchObject({
        connection: "google",
        account: SECOND_ACCOUNT,
      });

      // Clicking Add MUST refuse honestly without saving a broken second row.
      await expect(service.answerOtherAccount("google", true)).rejects.toThrow(
        m.integrationsGoogleOtherAccountGone(),
      );
      expect(service.view().integrations.map((row) => row.id)).toEqual(["google"]);
      expect(service.view().otherAccount).toBeUndefined();

      if (mode !== "already-deleted") {
        releaseForget();
        await pendingForget;
        // Ensure availability drain settles before checking store state.
        await world.keys.keys.view();
      }

      // Cleanup completed cleanly: earlier secret removed, newer client + unrelated intact.
      const replacement = new GoogleClientStore(world.dir).read();
      if (!replacement || replacement.id !== SECOND_CLIENT_ID)
        throw new Error("expected replacement client record");
      expect(await new GoogleStagedCleanupStore(world.dir).read()).toEqual([]);
      expect(existsSync(vaultValuePath(world.keys.dir, earlier.secret))).toBe(false);
      expect(existsSync(vaultValuePath(world.keys.dir, replacement.secret))).toBe(true);
      expect(existsSync(vaultValuePath(world.keys.dir, unrelatedRef))).toBe(true);
    };

    // Case 1: Add clicked while immediate `discardStagedSecret` `forgetHidden` is in flight.
    await runRace("immediate-inflight");
    // Case 2: Add clicked while unlock `drainStagedSecrets` `forgetHidden` is in flight.
    await runRace("drain-inflight");
    // Case 3: Add clicked AFTER `forgetHidden` already deleted the old client secret.
    await runRace("already-deleted");
  }, 30_000);

  it("corrupt JSON or invalid metadata MAC on an unshared signed-in Google client is retired cleanly on same-ID repair so both Google renewal and Secrets recovery export succeed, while OS read errors report unreadable Secrets instead of locked", async () => {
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
          exported = {
            archive: Buffer.from(files.archive),
            key: Buffer.from(files.key),
          };
          return "saved";
        }),
      ).toBe("saved");
      if (!exported) throw new Error("expected recovery export files");
      const opened = openRecovery(exported.archive, exported.key);
      expect(opened).toBeDefined();
      const recoveredRefs = (opened?.values ?? []).map((entry) => entry.ref);
      for (const ref of expectedRefs) {
        expect(recoveredRefs).toContain(ref);
      }
    };

    // 1. Malformed JSON on unshared signed-in client under open custody.
    {
      const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
      const unrelatedRef = await world.keys.keys.keepHidden({
        label: "Other service token",
        value: Buffer.from("unrelated-corrupt-json", "utf8"),
      });
      if (!unrelatedRef) throw new Error("expected unrelated hidden entry");
      const addedCaptain = await world.keys.keys.put({
        label: "Captain API Key",
        value: "captain-corrupt-json-value",
        environment: "",
        alwaysAllowed: false,
        expectedVersion: 0,
        expectedRevision: null,
      });
      const captainRef = addedCaptain.saved?.ref;
      if (!captainRef) throw new Error("expected captain secret ref");

      await world.integrations.keepClient("google", DESKTOP_FILE);
      await world.integrations.signIn("google", NOTICE_ACCEPTED);
      await probeArrived(world);
      const earlier = new GoogleClientStore(world.dir).read();
      if (!earlier) throw new Error("expected original client");

      // Corrupt the vault file with malformed JSON.
      const corruptPath = vaultValuePath(world.keys.dir, earlier.secret);
      writeFileSync(corruptPath, "{not-valid-json", { mode: 0o600 });

      const lookup = await world.keys.keys.hiddenEntryIdentity(earlier.secret);
      expect(lookup.kind).toBe("corrupt");
      if (lookup.kind !== "corrupt") throw new Error("expected corrupt lookup");
      expect(lookup.corruptDigest).toBe(sha256(Buffer.from("{not-valid-json", "utf8")));

      // Confirm Secrets standby sealing fails while the corrupt file sits in values/.
      expect(await world.keys.keys.sealForStandbys((files) => files)).toBe("unavailable");

      world.clock.now += 4_000_000;
      await expect(world.integrations.check("google")).rejects.toThrow(
        m.integrationsGoogleSetUpFirst(),
      );
      const recovery = world.integrations.view().integrations.find((row) => row.id === "google")
        ?.client?.recovery;
      if (!recovery) throw new Error("expected recovery token on corrupt JSON client");

      // Repair with the SAME client ID: publishes fresh ref AND removes the corrupt file.
      await expect(
        world.integrations.keepClient("google", DESKTOP_FILE, { recovery }),
      ).resolves.toBeDefined();
      const repaired = new GoogleClientStore(world.dir).read();
      if (!repaired || repaired.secret === earlier.secret)
        throw new Error("expected fresh repaired client ref");
      expect(existsSync(corruptPath)).toBe(false);
      expect(await new GoogleStagedCleanupStore(world.dir).read()).toEqual([]);

      // Both Google renewal AND Secrets recovery export (with unrelated + captain entries) succeed.
      world.clock.now += 4_000_000;
      await expect(world.integrations.check("google")).resolves.toBeDefined();
      expect(
        world.integrations.view().integrations.find((row) => row.id === "google")?.health,
      ).toBe("ok");
      await verifyRecoveryExport(world, [repaired.secret, unrelatedRef, captainRef]);

      // Negative guard: forgetHidden with corruptDigest never removes a valid captain entry.
      expect(
        await world.keys.keys.forgetHidden(captainRef, { corruptDigest: "0".repeat(64) }),
      ).toBe(true);
      expect(existsSync(vaultValuePath(world.keys.dir, captainRef))).toBe(true);
    }

    // 2. Invalid metadata MAC on unshared signed-in client + relock right after staging:
    //    queued with corruptDigest and retired cleanly on unlock so recovery export succeeds.
    {
      const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
      const unrelatedRef = await world.keys.keys.keepHidden({
        label: "Other service token",
        value: Buffer.from("unrelated-corrupt-mac", "utf8"),
      });
      if (!unrelatedRef) throw new Error("expected unrelated hidden entry");

      await world.integrations.keepClient("google", DESKTOP_FILE);
      await world.integrations.signIn("google", NOTICE_ACCEPTED);
      await probeArrived(world);
      const earlier = new GoogleClientStore(world.dir).read();
      if (!earlier) throw new Error("expected original client");

      const corruptPath = vaultValuePath(world.keys.dir, earlier.secret);
      const parsed = JSON.parse(readFileSync(corruptPath, "utf8")) as {
        entry: unknown;
        mac: string;
        sealed: string;
      };
      parsed.mac = `${parsed.mac.slice(0, -1)}${parsed.mac.endsWith("0") ? "1" : "0"}`;
      const tamperedBytes = Buffer.from(JSON.stringify(parsed), "utf8");
      writeFileSync(corruptPath, tamperedBytes, { mode: 0o600 });

      const lookup = await world.keys.keys.hiddenEntryIdentity(earlier.secret);
      expect(lookup).toEqual({ kind: "corrupt", corruptDigest: sha256(tamperedBytes) });

      world.clock.now += 4_000_000;
      await expect(world.integrations.check("google")).rejects.toThrow(
        m.integrationsGoogleSetUpFirst(),
      );
      const recovery = world.integrations.view().integrations.find((row) => row.id === "google")
        ?.client?.recovery;
      if (!recovery) throw new Error("expected recovery token on tampered MAC client");

      const originalKeepHiddenEntry = world.keys.keys.keepHiddenEntry.bind(world.keys.keys);
      let relocked = false;
      world.keys.keys.keepHiddenEntry = async (input) => {
        const kept = await originalKeepHiddenEntry(input);
        if (!relocked && input.label === "Google client") {
          relocked = true;
          world.keys.custody.state = "locked";
        }
        return kept;
      };

      await expect(
        world.integrations.keepClient("google", DESKTOP_FILE, { recovery }),
      ).resolves.toBeDefined();
      const repaired = new GoogleClientStore(world.dir).read();
      if (!repaired || repaired.secret === earlier.secret)
        throw new Error("expected repaired client ref");
      const cleanupStore = new GoogleStagedCleanupStore(world.dir);
      expect(await cleanupStore.read()).toEqual([
        { ref: earlier.secret, corruptDigest: sha256(tamperedBytes) },
      ]);
      expect(existsSync(corruptPath)).toBe(true);

      world.keys.custody.state = "open";
      await world.keys.keys.view();
      expect(await cleanupStore.read()).toEqual([]);
      expect(existsSync(corruptPath)).toBe(false);

      world.clock.now += 4_000_000;
      await expect(world.integrations.check("google")).resolves.toBeDefined();
      expect(
        world.integrations.view().integrations.find((row) => row.id === "google")?.health,
      ).toBe("ok");
      await verifyRecoveryExport(world, [repaired.secret, unrelatedRef]);
    }

    // 3. Generic non-ENOENT OS read error (EACCES) under open custody returns `io-error`
    //    (NOT `corrupt` and NOT locked custody), refuses publication with unreadable-key
    //    wording rather than unlock wording, and leaves both google-client.json and the file intact.
    if (process.getuid?.() !== 0) {
      const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
      await world.integrations.keepClient("google", DESKTOP_FILE);
      const earlier = new GoogleClientStore(world.dir).read();
      if (!earlier) throw new Error("expected earlier client");
      const clientPath = vaultValuePath(world.keys.dir, earlier.secret);
      chmodSync(clientPath, 0o000);
      try {
        expect(await world.keys.keys.hiddenEntryIdentity(earlier.secret)).toEqual({
          kind: "io-error",
        });
        const refused = await world.integrations
          .keepClient("google", SECOND_CLIENT_FILE)
          .catch((error: unknown) => error);
        expect(refused).toBeInstanceOf(Error);
        expect((refused as Error).message).toBe(m.integrationsMcpKeyUnreadable());
        expect((refused as Error).message).not.toBe(SECRETS_LOCKED);
        expect(new GoogleClientStore(world.dir).read()).toEqual(earlier);
        expect(existsSync(clientPath)).toBe(true);
      } finally {
        chmodSync(clientPath, 0o600);
      }
    }
  }, 30_000);

  it("stale Add refusal after custody relock during in-flight drain retires the rejected refresh credential cleanly on unlock", async () => {
    const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
    await world.binding.close?.();

    let holdNextProfile = false;
    let profileArrived!: () => void;
    const onProfile = new Promise<void>((resolve) => {
      profileArrived = resolve;
    });
    let releaseProfile!: () => void;
    const profileGate = new Promise<void>((resolve) => {
      releaseProfile = resolve;
    });

    const fetchWithProfileGate: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (holdNextProfile && url.includes("/gmail/v1/users/me/profile")) {
        holdNextProfile = false;
        profileArrived();
        await profileGate;
      }
      return fetch(input, init);
    };

    let service: IntegrationsService | undefined;
    const binding = googleIntegration({
      root: world.dir,
      keys: world.keys.keys,
      endpoints: world.setup.endpoints,
      fetch: fetchWithProfileGate,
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
      readers: { is: () => false, holds: () => undefined },
      asks: {
        keep: (taskId, ask) => world.tasks.delivery.keepWriteAsk(taskId, ask),
        keepForFirstmate: (ask) => `integration-ask-${ask.id}`,
        keepForPanel: (ask) => ({ card: `panel-ask-${ask.id}` }),
        take: (taskId, askId) => world.tasks.delivery.takeWriteAsk(taskId, askId),
        record: (taskId, askId, outcome) =>
          world.tasks.delivery.recordWriteAskOutcome(taskId, askId, outcome),
        allow: (taskId, allowance) => world.tasks.delivery.allowIntegration(taskId, allowance),
        allowances: (taskId) => world.tasks.delivery.integrationAllowances(taskId),
      },
      reads: world.reads,
      files: {
        refusal: () => undefined,
        save: async (_taskId, name) => ({ file: name, path: join(world.dir, name) }),
      },
      now: () => world.clock.now,
      push: () => {},
    });
    cleanup.push(() => service?.dispose());

    const unrelatedRef = await world.keys.keys.keepHidden({
      label: "Other service token",
      value: Buffer.from("unrelated-stale-add-refresh", "utf8"),
    });
    if (!unrelatedRef) throw new Error("expected unrelated hidden entry");

    await service.keepClient("google", DESKTOP_FILE);
    await service.signIn("google", NOTICE_ACCEPTED);
    const earlier = new GoogleClientStore(world.dir).read();
    const primarySignIn = new GoogleSignInStore(world.dir).read();
    if (!earlier || !primarySignIn?.key)
      throw new Error("expected primary Google client & sign-in");

    // Capture the second sign-in's newly stored refresh credential identity before profile fetch.
    const originalKeepHiddenEntry = world.keys.keys.keepHiddenEntry.bind(world.keys.keys);
    let heldRefreshIdentity: StagedSecretEntry | undefined;
    let relockNextClientSave = false;
    world.keys.keys.keepHiddenEntry = async (input) => {
      const kept = await originalKeepHiddenEntry(input);
      if (kept && input.label === "Google sign-in" && kept.ref !== primarySignIn.key) {
        heldRefreshIdentity = { ref: kept.ref, version: kept.version, revision: kept.revision };
      }
      if (relockNextClientSave && kept && input.label === "Google client") {
        relockNextClientSave = false;
        world.keys.custody.state = "locked";
      }
      return kept;
    };

    // Start signing in as SECOND_ACCOUNT on `google`, holding Gmail profile response after
    // its refresh credential is already written to Secrets.
    world.google.knobs.account = SECOND_ACCOUNT;
    holdNextProfile = true;
    const signInPromise = service.signIn("google", NOTICE_ACCEPTED, { connection: "google" });
    await within(onProfile, "Gmail profile fetch held for refresh disposal test");
    if (!heldRefreshIdentity) throw new Error("expected held refresh credential identity");
    expect(existsSync(vaultValuePath(world.keys.dir, heldRefreshIdentity.ref))).toBe(true);

    // Replace `google`'s client with SECOND_CLIENT_FILE and relock so `earlier.secret` queues.
    relockNextClientSave = true;
    await service.keepClient("google", SECOND_CLIENT_FILE, { connection: "google" });
    const replacement = new GoogleClientStore(world.dir).read();
    if (!replacement || replacement.id !== SECOND_CLIENT_ID)
      throw new Error("expected replacement client");

    // Unlock so `drainStagedSecrets()` starts `forgetHidden(earlier.secret)` and hold it.
    const originalForgetHidden = world.keys.keys.forgetHidden.bind(world.keys.keys);
    let drainForgetStarted!: () => void;
    const onDrainForget = new Promise<void>((resolve) => {
      drainForgetStarted = resolve;
    });
    let releaseDrainForget!: () => void;
    const drainForgetGate = new Promise<void>((resolve) => {
      releaseDrainForget = resolve;
    });
    let heldDrainForget = false;
    world.keys.keys.forgetHidden = async (ref, expected) => {
      if (!heldDrainForget && ref === earlier.secret) {
        heldDrainForget = true;
        drainForgetStarted();
        await drainForgetGate;
      }
      return originalForgetHidden(ref, expected);
    };
    world.keys.custody.state = "open";
    const drainView = world.keys.keys.view();
    await within(onDrainForget, "drainStagedSecrets forgetHidden held before relock");

    // Custody RELOCKS while drain's forgetHidden(earlier.secret) is still in flight!
    world.keys.custody.state = "locked";

    // Release Gmail profile response -> held Add offer appears -> click Add -> refused!
    releaseProfile();
    await signInPromise;
    expect(service.view().otherAccount).toMatchObject({
      connection: "google",
      account: SECOND_ACCOUNT,
    });
    await expect(service.answerOtherAccount("google", true)).rejects.toThrow(
      m.integrationsGoogleOtherAccountGone(),
    );
    expect(service.view().integrations.map((row) => row.id)).toEqual(["google"]);
    expect(service.view().otherAccount).toBeUndefined();

    // Release the held drain forgetHidden while still locked; both entries stay queued.
    releaseDrainForget();
    await drainView;
    const cleanupStore = new GoogleStagedCleanupStore(world.dir);
    const queuedWhileLocked = await cleanupStore.read();
    expect(queuedWhileLocked).toContainEqual(heldRefreshIdentity);
    expect(queuedWhileLocked.some((entry) => entry.ref === earlier.secret)).toBe(true);
    expect(existsSync(vaultValuePath(world.keys.dir, heldRefreshIdentity.ref))).toBe(true);

    // Unlock custody -> BOTH the rejected refresh credential AND the retired old client drain cleanly,
    // while primary sign-in, replacement client, and unrelated entry stay intact.
    world.keys.custody.state = "open";
    const unlockedView = await world.keys.keys.view();
    expect(unlockedView.availability).toBe("available");
    expect(await cleanupStore.read()).toEqual([]);
    expect(existsSync(vaultValuePath(world.keys.dir, heldRefreshIdentity.ref))).toBe(false);
    expect(existsSync(vaultValuePath(world.keys.dir, earlier.secret))).toBe(false);
    expect(existsSync(vaultValuePath(world.keys.dir, replacement.secret))).toBe(true);
    expect(existsSync(vaultValuePath(world.keys.dir, primarySignIn.key))).toBe(true);
    expect(existsSync(vaultValuePath(world.keys.dir, unrelatedRef))).toBe(true);
    expect(service.view().integrations.map((row) => row.id)).toEqual(["google"]);
  }, 30_000);
});
