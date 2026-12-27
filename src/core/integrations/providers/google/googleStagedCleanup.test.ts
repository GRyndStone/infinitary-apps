import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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
});
