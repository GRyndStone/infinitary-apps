import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as m from "@shared/i18n/messages.generated";
import { NOTICE_ACCEPTED } from "@shared/integrations";
import { afterEach, describe, expect, it } from "vitest";
import { OWN_CLIENT_ID, OWN_CLIENT_SECRET } from "../../../../../tests/helpers/googleStandIn";
import { googleWorld, probeArrived } from "../../../../../tests/helpers/googleWorld";
import { sha256 } from "../../../secrets/custody";
import { SECRETS_LOCKED, SIGN_IN_AGAIN } from "./googleAccount";
import { GoogleClientStore, GoogleSignInStore } from "./store";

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

function removeVaultEntry(secretsDir: string, ref: string): void {
  rmSync(join(secretsDir, "values", `${sha256(ref).slice(0, 32)}.json`), { force: true });
}

function corruptSealedEntry(secretsDir: string, ref: string): void {
  const path = join(secretsDir, "values", `${sha256(ref).slice(0, 32)}.json`);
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

describe("Google Check now error propagation", () => {
  it("rejects with SECRETS_LOCKED and marks the row unavailable with cause secrets-locked when Secrets is locked", async () => {
    const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
    await world.integrations.keepClient("google", DESKTOP_FILE);
    await world.integrations.signIn("google", NOTICE_ACCEPTED);
    await probeArrived(world);

    world.keys.custody.state = "locked";
    world.clock.now += 4_000_000;

    await expect(world.integrations.check("google")).rejects.toThrow(SECRETS_LOCKED);
    expect(world.integrations.view().integrations[0]).toMatchObject({
      health: "unavailable",
      unavailableCause: "secrets-locked",
    });
  });

  it("classifies confirmed open-vault entry damage for actionable Google row recovery while keeping custody outages and network failures separate", async () => {
    const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
    await world.integrations.keepClient("google", DESKTOP_FILE);
    await world.integrations.signIn("google", NOTICE_ACCEPTED);
    await probeArrived(world);

    // 1. Open vault with corrupt sealed Google sign-in entry: keeps metadata intact, sets
    //    unavailableCause="sign-in-unreadable", rejects with SIGN_IN_AGAIN (never Settings ->
    //    Secrets), never leaks secret refs, and recovers to health="ok" on Sign in again.
    const clientBefore = new GoogleClientStore(world.dir).read();
    const signInBefore = new GoogleSignInStore(world.dir).read();
    if (!clientBefore || !signInBefore?.key) throw new Error("expected kept client and sign-in");
    corruptSealedEntry(world.keys.dir, signInBefore.key);
    world.clock.now += 4_000_000;

    await expect(world.integrations.check("google")).rejects.toThrow(SIGN_IN_AGAIN);
    expect(new GoogleClientStore(world.dir).read()).toEqual(clientBefore);
    expect(new GoogleSignInStore(world.dir).read()?.account).toBe(signInBefore.account);
    expect(world.integrations.view().integrations[0]).toMatchObject({
      health: "unavailable",
      unavailableCause: "sign-in-unreadable",
      client: { kept: true },
    });
    const signInViewJson = JSON.stringify(world.integrations.view());
    expect(signInViewJson).not.toContain(signInBefore.key);
    expect(signInViewJson).not.toContain(clientBefore.secret);

    // Actual recovery via the next step offered on the row (Sign in again).
    await expect(world.integrations.signIn("google", NOTICE_ACCEPTED)).resolves.toBeDefined();
    await probeArrived(world);
    expect(world.integrations.view().integrations[0]).toMatchObject({
      health: "ok",
      client: { kept: true },
    });
    expect(world.integrations.view().integrations[0]?.unavailableCause).toBeUndefined();
    await expect(world.integrations.check("google")).resolves.toBeDefined();

    // 2. Open vault with corrupt sealed Google client entry: keeps google-client.json intact,
    //    sets unavailableCause="client-unreadable", rejects with Set up first (never Settings ->
    //    Secrets), and recovers after Set up again (keepClient) + sign-in or Check now.
    const clientAfterSignIn = new GoogleClientStore(world.dir).read();
    if (!clientAfterSignIn) throw new Error("expected kept client");
    corruptSealedEntry(world.keys.dir, clientAfterSignIn.secret);
    world.clock.now += 4_000_000;

    await expect(world.integrations.check("google")).rejects.toThrow(
      m.integrationsGoogleSetUpFirst(),
    );
    expect(new GoogleClientStore(world.dir).read()).toEqual(clientAfterSignIn);
    expect(world.integrations.view().integrations[0]).toMatchObject({
      health: "unavailable",
      unavailableCause: "client-unreadable",
      client: { kept: true },
    });

    // Actual recovery via Set up again (keepClient replaces the corrupt entry in place) + check.
    await expect(world.integrations.keepClient("google", DESKTOP_FILE)).resolves.toBeDefined();
    expect(world.integrations.view().integrations[0]?.unavailableCause).toBeUndefined();
    await expect(world.integrations.check("google")).resolves.toBeDefined();
    expect(world.integrations.view().integrations[0]).toMatchObject({
      health: "ok",
      client: { kept: true },
    });

    // Also verify corrupt-json client entry recovers via keepClient + Sign in again.
    writeFileSync(
      join(world.keys.dir, "values", `${sha256(clientAfterSignIn.secret).slice(0, 32)}.json`),
      "{corrupt-client-json",
      { mode: 0o600 },
    );
    world.clock.now += 4_000_000;
    await expect(world.integrations.check("google")).rejects.toThrow(
      m.integrationsGoogleSetUpFirst(),
    );
    expect(new GoogleClientStore(world.dir).read()).toEqual(clientAfterSignIn);
    expect(world.integrations.view().integrations[0]).toMatchObject({
      health: "unavailable",
      unavailableCause: "client-unreadable",
      client: { kept: true },
    });
    await expect(world.integrations.keepClient("google", DESKTOP_FILE)).resolves.toBeDefined();
    await expect(world.integrations.signIn("google", NOTICE_ACCEPTED)).resolves.toBeDefined();
    await probeArrived(world);
    expect(world.integrations.view().integrations[0]).toMatchObject({
      health: "ok",
      client: { kept: true },
    });
    expect(world.integrations.view().integrations[0]?.unavailableCause).toBeUndefined();

    // 3. Custody outage (unavailable custody) must NEVER be misclassified as confirmed entry damage
    //    even if a vault entry on disk is damaged.
    const latestSignIn = new GoogleSignInStore(world.dir).read();
    if (!latestSignIn?.key) throw new Error("expected sign-in key");
    const savedRaw = readFileSync(
      join(world.keys.dir, "values", `${sha256(latestSignIn.key).slice(0, 32)}.json`),
      "utf8",
    );
    corruptSealedEntry(world.keys.dir, latestSignIn.key);
    world.keys.custody.state = "unavailable";
    world.clock.now += 4_000_000;

    await expect(world.integrations.check("google")).rejects.toThrow(
      m.integrationsMcpKeyUnreadable(),
    );
    expect(world.integrations.view().integrations[0]).toMatchObject({
      health: "unavailable",
      unavailableCause: "secrets-unreadable",
      client: { kept: true },
    });

    // Restore custody and intact sealed value.
    world.keys.custody.state = "open";
    writeFileSync(
      join(world.keys.dir, "values", `${sha256(latestSignIn.key).slice(0, 32)}.json`),
      savedRaw,
      { mode: 0o600 },
    );
    await expect(world.integrations.check("google")).resolves.toBeDefined();
    expect(world.integrations.view().integrations[0]).toMatchObject({ health: "ok" });
    expect(world.integrations.view().integrations[0]?.unavailableCause).toBeUndefined();

    // 4. Real Google network failure sets unavailableCause="unreachable" and MUST NOT flip to
    //    secrets-locked just because Secrets locks later without a new renewal attempt.
    await world.google.close();
    world.clock.now += 4_000_000;
    await expect(world.integrations.check("google")).rejects.toThrow();
    expect(world.integrations.view().integrations[0]).toMatchObject({
      health: "unavailable",
      unavailableCause: "unreachable",
    });

    world.keys.custody.state = "locked";
    expect(world.integrations.view().integrations[0]).toMatchObject({
      health: "unavailable",
      unavailableCause: "unreachable",
    });
  });

  it("clears orphaned google-client.json, transitions to needs_reauth, and surfaces the setup error on Check now", async () => {
    const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
    await world.integrations.keepClient("google", DESKTOP_FILE);
    await world.integrations.signIn("google", NOTICE_ACCEPTED);
    await probeArrived(world);

    const client = new GoogleClientStore(world.dir).read();
    if (!client) throw new Error("expected kept client");
    removeVaultEntry(world.keys.dir, client.secret);
    world.clock.now += 4_000_000;

    await expect(world.integrations.check("google")).rejects.toThrow(
      m.integrationsGoogleSetUpFirst(),
    );
    expect(new GoogleClientStore(world.dir).read()).toBeUndefined();
    expect(world.integrations.view().integrations[0]).toMatchObject({
      health: "needs_reauth",
      client: { kept: false },
    });
  });

  it("transitions to needs_reauth and surfaces SIGN_IN_AGAIN on Check now when only google-sign-in is missing", async () => {
    const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
    await world.integrations.keepClient("google", DESKTOP_FILE);
    await world.integrations.signIn("google", NOTICE_ACCEPTED);
    await probeArrived(world);

    const signIn = new GoogleSignInStore(world.dir).read();
    if (!signIn?.key) throw new Error("expected sign-in key ref");
    removeVaultEntry(world.keys.dir, signIn.key);
    world.clock.now += 4_000_000;

    await expect(world.integrations.check("google")).rejects.toThrow(SIGN_IN_AGAIN);
    expect(new GoogleClientStore(world.dir).read()?.id).toBe(OWN_CLIENT_ID);
    expect(world.integrations.view().integrations[0]).toMatchObject({
      health: "needs_reauth",
      client: { kept: true },
    });
  });

  it("still resolves cleanly for in-row MCP refusals and deleted_client", async () => {
    const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
    await world.integrations.keepClient("google", DESKTOP_FILE);
    await world.integrations.signIn("google", NOTICE_ACCEPTED);
    await probeArrived(world);

    world.google.knobs.off.add("calendar");
    await expect(world.integrations.check("google")).resolves.toBeDefined();
    expect(world.integrations.view().integrations[0]?.client?.mcp).toMatchObject({
      refused: "service",
      off: ["calendar"],
    });

    world.google.knobs.off.clear();
    world.google.knobs.deleted.add(OWN_CLIENT_ID);
    world.clock.now += 4_000_000;
    await expect(world.integrations.check("google")).resolves.toBeDefined();
    expect(world.integrations.view().integrations[0]).toMatchObject({
      health: "needs_reauth",
      client: { kept: true, refused: "deleted_client" },
    });
  });

  it("still surfaces SECRETS_LOCKED and cancels follow-up polling even after an earlier MCP refusal", async () => {
    const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
    await world.integrations.keepClient("google", DESKTOP_FILE);
    await world.integrations.signIn("google", NOTICE_ACCEPTED);
    await probeArrived(world);

    // Record an in-memory MCP refusal first, which populates `refusals` and schedules a follow-up.
    world.google.knobs.off.add("calendar");
    await expect(world.integrations.check("google")).resolves.toBeDefined();
    expect(world.timers.length).toBeGreaterThan(0);

    // Later Secrets locks and the token expires: Check now must surface SECRETS_LOCKED, not swallow it.
    world.keys.custody.state = "locked";
    world.clock.now += 4_000_000;
    await expect(world.integrations.check("google")).rejects.toThrow(SECRETS_LOCKED);
    expect(world.integrations.view().integrations[0]?.health).toBe("unavailable");
    expect(world.timers).toEqual([]);
  });
});
