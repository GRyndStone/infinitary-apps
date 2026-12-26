import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as m from "@shared/i18n/messages.generated";
import { NOTICE_ACCEPTED } from "@shared/integrations";
import { secretsViewSchema } from "@shared/secrets";
import { afterEach, describe, expect, it } from "vitest";
import {
  OWN_CLIENT_ID,
  OWN_CLIENT_SECRET,
  STAND_IN_ACCOUNT,
} from "../../../../../tests/helpers/googleStandIn";
import { googleWorld, probeArrived } from "../../../../../tests/helpers/googleWorld";
import { allowIntegrationReads } from "../../../../../tests/helpers/integrationApprovals";
import { sha256 } from "../../../secrets/custody";
import { GOOGLE_SCOPES } from "./client";
import { GOOGLE_BROKER, SECRETS_LOCKED, SIGN_IN_AGAIN } from "./googleAccount";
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

type CustodyMode = "open" | "locked" | "uninitialized" | "unavailable";
type FileMode = "present" | "missing" | "corrupt-json" | "corrupt-sealed";

function vaultValuePath(secretsDir: string, ref: string): string {
  return join(secretsDir, "values", `${sha256(ref).slice(0, 32)}.json`);
}

function mutateVaultEntry(secretsDir: string, ref: string, mode: FileMode): void {
  const path = vaultValuePath(secretsDir, ref);
  if (mode === "missing") {
    rmSync(path, { force: true });
    return;
  }
  if (mode === "corrupt-json") {
    writeFileSync(path, "{corrupt-vault-entry", { mode: 0o600 });
    return;
  }
  if (mode === "corrupt-sealed") {
    // Keep entry metadata and metadata MAC intact while tampering with the AES-256-GCM sealed payload.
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
}

describe("Google missing hidden vault entries vs locked/uninitialized/corrupt Secrets (bounded check)", () => {
  // Formal rule: For every combination of Secrets custody state (open, locked, uninitialized,
  // unavailable), google-client vault state (present, missing, corrupt-json, corrupt-sealed), and
  // google-sign-in vault state (present, missing, corrupt-json, corrupt-sealed), renew() clears
  // orphaned google-client.json and transitions to needs_reauth if and only if custody is open and
  // the referenced vault entry is truly absent (ENOENT) while every other required entry passes
  // both metadata MAC and AES-256-GCM sealed decryption; locked/uninitialized/unavailable custody
  // or any corrupt entry (JSON or sealed ciphertext, in either direction) preserves
  // google-client.json and reports SECRETS_LOCKED. Missing references never leak into SecretsView.
  it("bounded check: renew() across all 64 (4 custody x 4 client x 4 sign-in) states", async () => {
    const custodyModes: readonly CustodyMode[] = ["open", "locked", "uninitialized", "unavailable"];
    const fileModes: readonly FileMode[] = ["present", "missing", "corrupt-json", "corrupt-sealed"];
    const failures: string[] = [];

    for (const custodyMode of custodyModes) {
      for (const clientMode of fileModes) {
        for (const signInMode of fileModes) {
          const uninitialized = custodyMode === "uninitialized";
          const world = await googleWorld(
            cleanup,
            undefined,
            false,
            uninitialized
              ? async (dir) => {
                  new GoogleClientStore(dir).write({ id: OWN_CLIENT_ID, secret: "google-client" });
                  new GoogleSignInStore(dir).write({
                    account: STAND_IN_ACCOUNT,
                    scopes: [...GOOGLE_SCOPES],
                    expiresAt: Date.UTC(2026, 9, 22, 15),
                    health: "ok",
                    signedInAt: Date.UTC(2026, 9, 1),
                    key: "google-sign-in",
                    client: OWN_CLIENT_ID,
                  });
                }
              : undefined,
            undefined,
            false,
          );
          try {
            let clientRef = "google-client";
            let signInRef = "google-sign-in";
            if (uninitialized) {
              allowIntegrationReads(world.integrations);
            } else {
              await world.integrations.keepClient("google", DESKTOP_FILE);
              await world.integrations.signIn("google", NOTICE_ACCEPTED);
              await probeArrived(world);
              allowIntegrationReads(world.integrations);

              const clientRecord = new GoogleClientStore(world.dir).read();
              const signInRecord = new GoogleSignInStore(world.dir).read();
              if (!clientRecord || !signInRecord?.key) {
                failures.push(
                  `setup missing records for ${custodyMode}/${clientMode}/${signInMode}`,
                );
                continue;
              }
              clientRef = clientRecord.secret;
              signInRef = signInRecord.key;
              mutateVaultEntry(world.keys.dir, clientRef, clientMode);
              mutateVaultEntry(world.keys.dir, signInRef, signInMode);

              if (custodyMode === "locked") world.keys.custody.state = "locked";
              else if (custodyMode === "unavailable") world.keys.custody.state = "unavailable";

              // Expire the in-memory access token so the next action must call renew().
              world.clock.now += 4_000_000;
            }

            const historyBefore = (await world.keys.keys.view()).history.length;
            const call = await world.integrations
              .forTask("task-1")
              .call("Google", "search_mail", { max: 1 }, undefined, "Check mail");

            const remainingClient = new GoogleClientStore(world.dir).read();
            const row = world.integrations.view().integrations[0];
            const health = row?.health;
            const unavailableCause = row?.unavailableCause;
            const label = `${custodyMode}/${clientMode}/${signInMode}`;
            // CWE-200 & strict schema regression: missing refs and generations must never leak onto
            // SecretsView uses, entries, message, or any newly appended history record.
            const rawView = await world.keys.keys.view();
            const parsedView = secretsViewSchema.safeParse(rawView);
            if (!parsedView.success) {
              failures.push(
                `${label}: SecretsView failed strict parse: ${parsedView.error.message}`,
              );
            } else {
              const newHistory = parsedView.data.history.slice(historyBefore);
              const surface = JSON.stringify({
                uses: parsedView.data.uses,
                entries: parsedView.data.entries,
                message: parsedView.data.message,
                newHistory,
              });
              if (surface.includes('"missing"') || surface.includes('"missingGenerations"')) {
                failures.push(`${label}: SecretsView leaked a missing field: ${surface}`);
              }
              if (clientMode === "missing" && surface.includes(clientRef)) {
                failures.push(`${label}: SecretsView leaked missing client ref ${clientRef}`);
              }
              if (signInMode === "missing" && surface.includes(signInRef)) {
                failures.push(`${label}: SecretsView leaked missing sign-in ref ${signInRef}`);
              }
            }

            const custodyOpen = custodyMode === "open";
            const anyCorrupt =
              clientMode === "corrupt-json" ||
              clientMode === "corrupt-sealed" ||
              signInMode === "corrupt-json" ||
              signInMode === "corrupt-sealed";
            const clientMissing = custodyOpen && !anyCorrupt && clientMode === "missing";
            const signInOnlyMissing =
              custodyOpen && !anyCorrupt && clientMode === "present" && signInMode === "missing";
            const allGood = custodyOpen && clientMode === "present" && signInMode === "present";

            if (allGood) {
              if (
                call.refused !== undefined ||
                health !== "ok" ||
                unavailableCause !== undefined ||
                !remainingClient
              ) {
                failures.push(
                  `${label}: expected ok, got refused=${call.refused} health=${health} cause=${unavailableCause} client=${!!remainingClient}`,
                );
              }
            } else if (clientMissing) {
              if (
                call.refused !== "refused" ||
                !call.text.includes(m.integrationsGoogleSetUpFirst()) ||
                health !== "needs_reauth" ||
                unavailableCause !== undefined ||
                remainingClient !== undefined
              ) {
                failures.push(
                  `${label}: expected orphaned client removed + needs_reauth + setup-first, got health=${health} cause=${unavailableCause} client=${!!remainingClient} text=${call.text}`,
                );
              }
            } else if (signInOnlyMissing) {
              if (
                call.refused !== "refused" ||
                !call.text.includes(SIGN_IN_AGAIN) ||
                health !== "needs_reauth" ||
                unavailableCause !== undefined ||
                remainingClient?.id !== OWN_CLIENT_ID
              ) {
                failures.push(
                  `${label}: expected client kept + needs_reauth + SIGN_IN_AGAIN, got health=${health} cause=${unavailableCause} client=${remainingClient?.id} text=${call.text}`,
                );
              }
            } else {
              // Locked, uninitialized, unavailable, or ANY corrupt vault entry (JSON or sealed):
              // never delete google-client.json and carry the exact per-connection Secrets cause.
              const expectedCause =
                custodyMode === "locked" ? "secrets-locked" : "secrets-unreadable";
              if (
                call.refused !== "refused" ||
                !call.text.includes(SECRETS_LOCKED) ||
                health !== "unavailable" ||
                unavailableCause !== expectedCause ||
                remainingClient?.id !== OWN_CLIENT_ID
              ) {
                failures.push(
                  `${label}: expected SECRETS_LOCKED + unavailable(${expectedCause}) + client preserved, got health=${health} cause=${unavailableCause} client=${remainingClient?.id} text=${call.text}`,
                );
              }
            }
          } finally {
            for (const run of cleanup.splice(0).reverse()) await run();
          }
        }
      }
    }

    expect(failures).toEqual([]);
  }, 90_000);

  // Bounded check over all 16 (4 custody x 4 client file) states on exchangeAs() during sign-in.
  it("bounded check: exchangeAs() across all 16 (4 custody x 4 client) states", async () => {
    const custodyModes: readonly CustodyMode[] = ["open", "locked", "uninitialized", "unavailable"];
    const fileModes: readonly FileMode[] = ["present", "missing", "corrupt-json", "corrupt-sealed"];
    const failures: string[] = [];

    for (const custodyMode of custodyModes) {
      for (const clientMode of fileModes) {
        const uninitialized = custodyMode === "uninitialized";
        const world = await googleWorld(
          cleanup,
          undefined,
          false,
          uninitialized
            ? async (dir) => {
                new GoogleClientStore(dir).write({ id: OWN_CLIENT_ID, secret: "google-client" });
              }
            : undefined,
          undefined,
          false,
        );
        try {
          let clientRef = "google-client";
          if (!uninitialized) {
            await world.integrations.keepClient("google", DESKTOP_FILE);
            const clientRecord = new GoogleClientStore(world.dir).read();
            if (!clientRecord) {
              failures.push(`setup missing client for ${custodyMode}/${clientMode}`);
              continue;
            }
            clientRef = clientRecord.secret;
            mutateVaultEntry(world.keys.dir, clientRef, clientMode);
            if (custodyMode === "locked") world.keys.custody.state = "locked";
            else if (custodyMode === "unavailable") world.keys.custody.state = "unavailable";
          }

          const historyBefore = (await world.keys.keys.view()).history.length;
          let thrown: string | null = null;
          try {
            await world.integrations.signIn("google", NOTICE_ACCEPTED);
          } catch (error) {
            thrown = error instanceof Error ? error.message : String(error);
          }

          const remainingClient = new GoogleClientStore(world.dir).read();
          const label = `exchange:${custodyMode}/${clientMode}`;
          const parsedView = secretsViewSchema.safeParse(await world.keys.keys.view());
          if (!parsedView.success) {
            failures.push(`${label}: SecretsView failed strict parse: ${parsedView.error.message}`);
          } else {
            const newHistory = parsedView.data.history.slice(historyBefore);
            const surface = JSON.stringify({
              uses: parsedView.data.uses,
              entries: parsedView.data.entries,
              message: parsedView.data.message,
              newHistory,
            });
            if (surface.includes('"missing"')) {
              failures.push(`${label}: SecretsView leaked a missing field`);
            }
            if (clientMode === "missing" && surface.includes(clientRef)) {
              failures.push(`${label}: SecretsView leaked missing client ref ${clientRef}`);
            }
          }

          if (custodyMode === "open" && clientMode === "present") {
            if (thrown !== null || remainingClient?.id !== OWN_CLIENT_ID) {
              failures.push(`${label}: expected sign-in ok, got thrown=${thrown}`);
            }
          } else if (custodyMode === "open" && clientMode === "missing") {
            if (thrown !== m.integrationsGoogleSetUpFirst() || remainingClient !== undefined) {
              failures.push(
                `${label}: expected orphaned client removed + setup-first, got thrown=${thrown} client=${!!remainingClient}`,
              );
            }
          } else {
            if (thrown !== SECRETS_LOCKED || remainingClient?.id !== OWN_CLIENT_ID) {
              failures.push(
                `${label}: expected SECRETS_LOCKED + client preserved, got thrown=${thrown} client=${remainingClient?.id}`,
              );
            }
          }
        } finally {
          for (const run of cleanup.splice(0).reverse()) await run();
        }
      }
    }

    expect(failures).toEqual([]);
  }, 60_000);

  it("never exposes missing references on UseReceipt, default use() results, or SecretsView", async () => {
    const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
    await world.integrations.keepClient("google", DESKTOP_FILE);
    await world.integrations.signIn("google", NOTICE_ACCEPTED);
    await probeArrived(world);

    const clientRecord = new GoogleClientStore(world.dir).read();
    const signInRecord = new GoogleSignInStore(world.dir).read();
    if (!clientRecord || !signInRecord?.key) {
      throw new Error("Expected saved Google client and sign-in records");
    }
    const clientRef = clientRecord.secret;
    const signInRef = signInRecord.key;
    mutateVaultEntry(world.keys.dir, clientRef, "missing");
    const historyBefore = (await world.keys.keys.view()).history.length;

    // 1. Direct broker() receipt boundary: never exposes missing refs or a missing field.
    const receipt = await world.keys.keys.broker({
      id: "receipt-privacy-check",
      reason: "Check receipt boundary",
      broker: GOOGLE_BROKER,
      input: { ref: signInRef },
    });
    expect(receipt.state).toBe("unavailable");
    expect("missing" in receipt).toBe(false);
    expect("missingGenerations" in receipt).toBe(false);
    expect(JSON.stringify(receipt)).not.toContain(clientRef);
    expect(JSON.stringify(receipt)).not.toContain(signInRef);

    // 2. Default use() without reportMissing: never exposes missing refs or generations.
    const defaultUse = await world.keys.keys.use({
      id: "default-use-privacy-check",
      reason: "Check default use boundary",
      broker: GOOGLE_BROKER,
      input: { ref: signInRef },
    });
    expect(defaultUse).toEqual({ state: "unavailable", why: "gone" });
    expect("missing" in defaultUse).toBe(false);
    expect("missingGenerations" in defaultUse).toBe(false);

    // 3. Opt-in use({ reportMissing: true }): returns the missing ref and its generation only to
    //    the caller, and never leaks either into SecretsView.
    const optInUse = await world.keys.keys.use(
      {
        id: "opt-in-use-check",
        reason: "Check opt-in missing reporting",
        broker: GOOGLE_BROKER,
        input: { ref: signInRef },
      },
      { reportMissing: true },
    );
    expect(optInUse).toEqual({
      state: "unavailable",
      why: "gone",
      missing: [clientRef],
      missingGenerations: { [clientRef]: expect.any(String) },
    });

    const view = secretsViewSchema.parse(await world.keys.keys.view());
    expect(view.history).toHaveLength(historyBefore);
    const surface = JSON.stringify({
      uses: view.uses,
      entries: view.entries,
      message: view.message,
    });
    expect(surface).not.toContain('"missing"');
    expect(surface).not.toContain('"missingGenerations"');
    expect(surface).not.toContain(clientRef);
    expect(view.uses.every((u) => !("missing" in u) && !("missingGenerations" in u))).toBe(true);
  });

  it("held-continuation: delayed renew() absence result never deletes a freshly re-saved in-place client", async () => {
    const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
    await world.integrations.keepClient("google", DESKTOP_FILE);
    await world.integrations.signIn("google", NOTICE_ACCEPTED);
    await probeArrived(world);

    const client = new GoogleClientStore(world.dir).read();
    if (!client) throw new Error("expected kept client");
    mutateVaultEntry(world.keys.dir, client.secret, "missing");
    world.clock.now += 4_000_000;

    // Hold the first brokered use() right after Secrets observes the missing client ref.
    const originalUse = world.keys.keys.use.bind(world.keys.keys);
    let arrived!: () => void;
    let release!: () => void;
    const pausedAtUse = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let intercepted = false;
    world.keys.keys.use = async (input, opts) => {
      const answer = await originalUse(input, opts);
      if (!intercepted && opts?.reportMissing && answer.missing?.includes(client.secret)) {
        intercepted = true;
        arrived();
        await gate;
      }
      return answer;
    };

    const delayedCheck = world.integrations.check("google").catch((error: unknown) => error);
    await pausedAtUse;

    // Repair the SAME client id in place (reusing the exact same client.secret ref) while renew() is held.
    await world.integrations.keepClient("google", DESKTOP_FILE);
    expect(new GoogleClientStore(world.dir).read()).toEqual(client);

    // Release the stale renewal: it must not clear google-client.json or overwrite health to needs_reauth.
    release();
    const firstResult = await delayedCheck;
    expect(firstResult).toBeInstanceOf(Error);
    expect(new GoogleClientStore(world.dir).read()).toEqual(client);
    expect(world.integrations.view().integrations[0]).toMatchObject({
      health: "ok",
      client: { kept: true },
    });

    // A fresh check immediately renews cleanly using the repaired client.
    await expect(world.integrations.check("google")).resolves.toBeDefined();
    expect(world.integrations.view().integrations[0]).toMatchObject({
      health: "ok",
      client: { kept: true },
    });
  });

  it("held-continuation: delayed exchangeAs() absence result never deletes a freshly re-saved in-place client", async () => {
    const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
    await world.integrations.keepClient("google", DESKTOP_FILE);
    const client = new GoogleClientStore(world.dir).read();
    if (!client) throw new Error("expected kept client");
    mutateVaultEntry(world.keys.dir, client.secret, "missing");

    const originalUse = world.keys.keys.use.bind(world.keys.keys);
    let arrived!: () => void;
    let release!: () => void;
    const pausedAtUse = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let intercepted = false;
    world.keys.keys.use = async (input, opts) => {
      const answer = await originalUse(input, opts);
      if (!intercepted && opts?.reportMissing && answer.missing?.includes(client.secret)) {
        intercepted = true;
        arrived();
        await gate;
      }
      return answer;
    };

    const delayedSignIn = world.integrations
      .signIn("google", NOTICE_ACCEPTED)
      .catch((error: unknown) => error);
    await pausedAtUse;

    // Repair the SAME client in place before exchangeAs() resumes with its stale absence result.
    await world.integrations.keepClient("google", DESKTOP_FILE);
    release();
    expect(await delayedSignIn).toBeInstanceOf(Error);

    expect(new GoogleClientStore(world.dir).read()).toEqual(client);
    // Signing in again now succeeds using the preserved repaired client.
    await expect(world.integrations.signIn("google", NOTICE_ACCEPTED)).resolves.toBeDefined();
    await probeArrived(world);
    expect(world.integrations.view().integrations[0]).toMatchObject({
      health: "ok",
      client: { kept: true },
    });
  });

  it("held-continuation: custody secret write advancing secretGeneration blocks stale client deletion even without keepClient", async () => {
    const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
    await world.integrations.keepClient("google", DESKTOP_FILE);
    await world.integrations.signIn("google", NOTICE_ACCEPTED);
    await probeArrived(world);

    const client = new GoogleClientStore(world.dir).read();
    if (!client) throw new Error("expected kept client");
    mutateVaultEntry(world.keys.dir, client.secret, "missing");
    world.clock.now += 4_000_000;

    const originalUse = world.keys.keys.use.bind(world.keys.keys);
    let arrived!: () => void;
    let release!: () => void;
    const pausedAtUse = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let intercepted = false;
    world.keys.keys.use = async (input, opts) => {
      const answer = await originalUse(input, opts);
      if (!intercepted && opts?.reportMissing && answer.missing?.includes(client.secret)) {
        intercepted = true;
        arrived();
        await gate;
      }
      return answer;
    };

    const delayedCheck = world.integrations.check("google").catch((error: unknown) => error);
    await pausedAtUse;

    // Restore the hidden secret directly in Secrets (advancing secretGeneration without calling keepClient).
    const restoredRef = await world.keys.keys.keepHidden({
      ref: client.secret,
      label: "Google client",
      value: Buffer.from(OWN_CLIENT_SECRET, "utf8"),
    });
    expect(restoredRef).toBe(client.secret);

    release();
    expect(await delayedCheck).toBeInstanceOf(Error);
    expect(new GoogleClientStore(world.dir).read()).toEqual(client);
    await expect(world.integrations.check("google")).resolves.toBeDefined();
    expect(world.integrations.view().integrations[0]).toMatchObject({
      health: "ok",
      client: { kept: true },
    });
  });

  it("reports needs_reauth in connection() when google-client.json is missing beside google.json", async () => {
    const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
    await world.integrations.keepClient("google", DESKTOP_FILE);
    await world.integrations.signIn("google", NOTICE_ACCEPTED);
    await probeArrived(world);
    expect(world.integrations.view().integrations[0]).toMatchObject({
      account: STAND_IN_ACCOUNT,
      health: "ok",
    });

    new GoogleClientStore(world.dir).remove();
    expect(world.integrations.view().integrations[0]).toMatchObject({
      account: STAND_IN_ACCOUNT,
      health: "needs_reauth",
      client: { kept: false },
    });
  });
});
