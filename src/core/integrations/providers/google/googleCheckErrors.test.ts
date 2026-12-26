import { rmSync } from "node:fs";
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

describe("Google Check now error propagation", () => {
  it("rejects with SECRETS_LOCKED and marks the row unavailable when Secrets is locked", async () => {
    const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
    await world.integrations.keepClient("google", DESKTOP_FILE);
    await world.integrations.signIn("google", NOTICE_ACCEPTED);
    await probeArrived(world);

    world.keys.custody.state = "locked";
    world.clock.now += 4_000_000;

    await expect(world.integrations.check("google")).rejects.toThrow(SECRETS_LOCKED);
    expect(world.integrations.view().integrations[0]?.health).toBe("unavailable");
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
