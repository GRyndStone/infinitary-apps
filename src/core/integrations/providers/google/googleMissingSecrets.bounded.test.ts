import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as m from "@shared/i18n/messages.generated";
import { NOTICE_ACCEPTED } from "@shared/integrations";
import { secretsViewSchema } from "@shared/secrets";
import { afterEach, describe, expect, it } from "vitest";
import {
  OWN_CLIENT_ID,
  OWN_CLIENT_SECRET,
  SECOND_ACCOUNT,
  SECOND_CLIENT_ID,
  SECOND_CLIENT_SECRET,
  STAND_IN_ACCOUNT,
} from "../../../../../tests/helpers/googleStandIn";
import { googleWorld, probeArrived } from "../../../../../tests/helpers/googleWorld";
import { allowIntegrationReads } from "../../../../../tests/helpers/integrationApprovals";
import { sha256 } from "../../../secrets/custody";
import { GOOGLE_SCOPES } from "./client";
import { GOOGLE_BROKER, SECRETS_LOCKED, SIGN_IN_AGAIN } from "./googleAccount";
import {
  GOOGLE_ACCOUNTS_FOLDER,
  GoogleClientStore,
  GoogleSignInStore,
  GoogleStagedCleanupStore,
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
            const remainingSignIn = new GoogleSignInStore(world.dir).read();
            const row = world.integrations.view().integrations[0];
            const health = row?.health;
            const unavailableCause = row?.unavailableCause;
            const label = `${custodyMode}/${clientMode}/${signInMode}`;
            // CWE-200 & strict schema regression: missing/unreadable refs and generations must
            // never leak onto IntegrationView, SecretsView uses, entries, message, or new history.
            const rowJson = JSON.stringify(row);
            if (rowJson.includes(clientRef) || rowJson.includes(signInRef)) {
              failures.push(`${label}: IntegrationView leaked a secret ref: ${rowJson}`);
            }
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
            } else if (custodyOpen && anyCorrupt) {
              // Confirmed per-entry corruption on an open vault: preserve BOTH metadata files and
              // offer an actionable Google row next step (Set up again when the client entry is
              // unreadable or missing beside corrupt sign-in; Sign in again when only sign-in is
              // unreadable), never pointing to Settings -> Secrets.
              const clientBroken = clientMode !== "present";
              const expectedCause = clientBroken ? "client-unreadable" : "sign-in-unreadable";
              const expectedText = clientBroken ? m.integrationsGoogleSetUpFirst() : SIGN_IN_AGAIN;
              if (
                call.refused !== "refused" ||
                !call.text.includes(expectedText) ||
                health !== "unavailable" ||
                unavailableCause !== expectedCause ||
                remainingClient?.id !== OWN_CLIENT_ID ||
                remainingSignIn?.account !== STAND_IN_ACCOUNT
              ) {
                failures.push(
                  `${label}: expected ${expectedCause} (${expectedText}) + metadata preserved, got health=${health} cause=${unavailableCause} client=${remainingClient?.id} signIn=${remainingSignIn?.account} text=${call.text}`,
                );
              }
            } else {
              // Locked, uninitialized, or unavailable custody: never misclassify as entry damage,
              // never delete google-client.json, and match row cause + action error copy.
              const expectedCause =
                custodyMode === "locked" ? "secrets-locked" : "secrets-unreadable";
              const expectedText =
                custodyMode === "locked" ? SECRETS_LOCKED : m.integrationsMcpKeyUnreadable();
              if (
                call.refused !== "refused" ||
                !call.text.includes(expectedText) ||
                health !== "unavailable" ||
                unavailableCause !== expectedCause ||
                remainingClient?.id !== OWN_CLIENT_ID ||
                remainingSignIn?.account !== STAND_IN_ACCOUNT
              ) {
                failures.push(
                  `${label}: expected ${expectedCause} (${expectedText}) + metadata preserved, got health=${health} cause=${unavailableCause} client=${remainingClient?.id} text=${call.text}`,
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
          const addableGoogle = world.integrations
            .view()
            .addable.find((entry) => entry.kind === "google");
          const label = `exchange:${custodyMode}/${clientMode}`;
          if (JSON.stringify(world.integrations.view()).includes(clientRef)) {
            failures.push(`${label}: IntegrationsView leaked client ref ${clientRef}`);
          }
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
            if (
              thrown !== null ||
              remainingClient?.id !== OWN_CLIENT_ID ||
              addableGoogle?.client?.unreadable !== undefined
            ) {
              failures.push(`${label}: expected sign-in ok, got thrown=${thrown}`);
            }
          } else if (custodyMode === "open" && clientMode === "missing") {
            if (
              thrown !== m.integrationsGoogleSetUpFirst() ||
              remainingClient !== undefined ||
              addableGoogle?.client?.kept !== false ||
              addableGoogle?.client?.unreadable !== undefined
            ) {
              failures.push(
                `${label}: expected orphaned client removed + setup-first, got thrown=${thrown} client=${!!remainingClient}`,
              );
            }
          } else if (
            custodyMode === "open" &&
            (clientMode === "corrupt-json" || clientMode === "corrupt-sealed")
          ) {
            if (
              thrown !== m.integrationsGoogleSetUpFirst() ||
              remainingClient?.id !== OWN_CLIENT_ID ||
              addableGoogle?.client?.kept !== true ||
              addableGoogle?.client?.unreadable !== true
            ) {
              failures.push(
                `${label}: expected setup-first + client preserved + addable.client.unreadable=true, got thrown=${thrown} client=${remainingClient?.id} viewClient=${JSON.stringify(addableGoogle?.client)}`,
              );
            }
          } else {
            const expectedText =
              custodyMode === "locked" ? SECRETS_LOCKED : m.integrationsMcpKeyUnreadable();
            if (
              thrown !== expectedText ||
              remainingClient?.id !== OWN_CLIENT_ID ||
              addableGoogle?.client?.kept !== true ||
              addableGoogle?.client?.unreadable !== undefined
            ) {
              failures.push(
                `${label}: expected ${expectedText} + client preserved without unreadable flag, got thrown=${thrown} client=${remainingClient?.id} viewClient=${JSON.stringify(addableGoogle?.client)}`,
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
      missingGenerations: {
        [clientRef]: expect.any(String),
        [signInRef]: expect.any(String),
      },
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

    // Release the stale renewal: must not clear google-client.json, overwrite health, or emit Set up first.
    release();
    const firstResult = await delayedCheck;
    expect(firstResult).toBeInstanceOf(Error);
    expect((firstResult as Error).message).toBe(m.integrationsMcpKeyUnreadable());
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

  it("held-continuation: delayed exchangeAs() absence result discards stale cleanup and Set up first after in-place keepClient", async () => {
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
    const delayedError = await delayedSignIn;
    expect(delayedError).toBeInstanceOf(Error);
    expect((delayedError as Error).message).toBe(m.integrationsMcpKeyUnreadable());

    expect(new GoogleClientStore(world.dir).read()).toEqual(client);
    // Signing in again now succeeds using the preserved repaired client.
    await expect(world.integrations.signIn("google", NOTICE_ACCEPTED)).resolves.toBeDefined();
    await probeArrived(world);
    expect(world.integrations.view().integrations[0]).toMatchObject({
      health: "ok",
      client: { kept: true },
    });
  });

  it("held-continuation: restoring client secret directly blocks stale client deletion and stale Set up first", async () => {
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
    const delayedError = await delayedCheck;
    expect(delayedError).toBeInstanceOf(Error);
    expect((delayedError as Error).message).toBe(m.integrationsMcpKeyUnreadable());
    expect(new GoogleClientStore(world.dir).read()).toEqual(client);
    expect(world.integrations.view().integrations[0]).toMatchObject({
      health: "ok",
      client: { kept: true },
    });
    await expect(world.integrations.check("google")).resolves.toBeDefined();
    expect(world.integrations.view().integrations[0]).toMatchObject({
      health: "ok",
      client: { kept: true },
    });
  });

  it("held-continuation: locking custody while renew() holds a missing-client result preserves client and reports SECRETS_LOCKED", async () => {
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

    // Lock custody while the negative result is suspended before renew() decides cleanup.
    world.keys.custody.state = "locked";
    release();

    const delayedError = await delayedCheck;
    expect(delayedError).toBeInstanceOf(Error);
    expect((delayedError as Error).message).toBe(SECRETS_LOCKED);
    expect(new GoogleClientStore(world.dir).read()).toEqual(client);
    expect(world.integrations.view().integrations[0]).toMatchObject({
      health: "unavailable",
      unavailableCause: "secrets-locked",
      client: { kept: true },
    });
  });

  it("held-continuation: locking custody while exchangeAs() holds a missing-client result preserves client and reports SECRETS_LOCKED", async () => {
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

    world.keys.custody.state = "locked";
    release();

    const delayedError = await delayedSignIn;
    expect(delayedError).toBeInstanceOf(Error);
    expect((delayedError as Error).message).toBe(SECRETS_LOCKED);
    expect(new GoogleClientStore(world.dir).read()).toEqual(client);
  });

  it("held-continuation: restoring sign-in secret or locking custody while renew() holds a missing sign-in avoids false needs_reauth and SIGN_IN_AGAIN", async () => {
    // 1. Sign-in secret restored in place before held renewal finishes.
    const restoredWorld = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
    await restoredWorld.integrations.keepClient("google", DESKTOP_FILE);
    await restoredWorld.integrations.signIn("google", NOTICE_ACCEPTED);
    await probeArrived(restoredWorld);

    const signIn = new GoogleSignInStore(restoredWorld.dir).read();
    if (!signIn?.key) throw new Error("expected sign-in key ref");
    const savedSignInFile = readFileSync(
      vaultValuePath(restoredWorld.keys.dir, signIn.key),
      "utf8",
    );
    mutateVaultEntry(restoredWorld.keys.dir, signIn.key, "missing");
    restoredWorld.clock.now += 4_000_000;

    const origRestoredUse = restoredWorld.keys.keys.use.bind(restoredWorld.keys.keys);
    let arrivedRestore!: () => void;
    let releaseRestore!: () => void;
    const pausedRestore = new Promise<void>((resolve) => {
      arrivedRestore = resolve;
    });
    const gateRestore = new Promise<void>((resolve) => {
      releaseRestore = resolve;
    });
    let hitRestore = false;
    restoredWorld.keys.keys.use = async (input, opts) => {
      const answer = await origRestoredUse(input, opts);
      if (!hitRestore && opts?.reportMissing && answer.missing?.includes(signIn.key as string)) {
        hitRestore = true;
        arrivedRestore();
        await gateRestore;
      }
      return answer;
    };

    const delayedRestore = restoredWorld.integrations
      .check("google")
      .catch((error: unknown) => error);
    await pausedRestore;

    // Restore the sealed sign-in file (or via keepHidden) while the negative result is paused.
    writeFileSync(vaultValuePath(restoredWorld.keys.dir, signIn.key), savedSignInFile, {
      mode: 0o600,
    });
    releaseRestore();

    const restoreErr = await delayedRestore;
    expect(restoreErr).toBeInstanceOf(Error);
    expect((restoreErr as Error).message).toBe(m.integrationsMcpKeyUnreadable());
    expect(restoredWorld.integrations.view().integrations[0]).toMatchObject({
      health: "ok",
      client: { kept: true },
    });
    await expect(restoredWorld.integrations.check("google")).resolves.toBeDefined();

    // 2. Custody locks while renew() holds a missing sign-in result.
    const lockedWorld = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
    await lockedWorld.integrations.keepClient("google", DESKTOP_FILE);
    await lockedWorld.integrations.signIn("google", NOTICE_ACCEPTED);
    await probeArrived(lockedWorld);

    const lockedSignIn = new GoogleSignInStore(lockedWorld.dir).read();
    if (!lockedSignIn?.key) throw new Error("expected sign-in key ref");
    mutateVaultEntry(lockedWorld.keys.dir, lockedSignIn.key, "missing");
    lockedWorld.clock.now += 4_000_000;

    const origLockedUse = lockedWorld.keys.keys.use.bind(lockedWorld.keys.keys);
    let arrivedLock!: () => void;
    let releaseLock!: () => void;
    const pausedLock = new Promise<void>((resolve) => {
      arrivedLock = resolve;
    });
    const gateLock = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let hitLock = false;
    lockedWorld.keys.keys.use = async (input, opts) => {
      const answer = await origLockedUse(input, opts);
      if (!hitLock && opts?.reportMissing && answer.missing?.includes(lockedSignIn.key as string)) {
        hitLock = true;
        arrivedLock();
        await gateLock;
      }
      return answer;
    };

    const delayedLock = lockedWorld.integrations.check("google").catch((error: unknown) => error);
    await pausedLock;

    lockedWorld.keys.custody.state = "locked";
    releaseLock();

    const lockErr = await delayedLock;
    expect(lockErr).toBeInstanceOf(Error);
    expect((lockErr as Error).message).toBe(SECRETS_LOCKED);
    expect(lockedWorld.integrations.view().integrations[0]).toMatchObject({
      health: "unavailable",
      unavailableCause: "secrets-locked",
      client: { kept: true },
    });
  });

  it("held-continuation: corrupting the other required entry while renew() holds missing-client preserves client and reports unreadable", async () => {
    const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
    await world.integrations.keepClient("google", DESKTOP_FILE);
    await world.integrations.signIn("google", NOTICE_ACCEPTED);
    await probeArrived(world);

    const client = new GoogleClientStore(world.dir).read();
    const signIn = new GoogleSignInStore(world.dir).read();
    if (!client || !signIn?.key) throw new Error("expected kept client and sign-in");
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

    mutateVaultEntry(world.keys.dir, signIn.key, "corrupt-sealed");
    release();

    const err = await delayedCheck;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(m.integrationsGoogleSetUpFirst());
    expect(new GoogleClientStore(world.dir).read()).toEqual(client);
    expect(world.integrations.view().integrations[0]).toMatchObject({
      health: "unavailable",
      unavailableCause: "client-unreadable",
      client: { kept: true },
    });
  });

  it("held-continuation: cancelling sign-in while exchangeAs() holds a confirmed missing-client result preserves saved client and earlier sign-in", async () => {
    const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
    await world.integrations.keepClient("google", DESKTOP_FILE);
    await world.integrations.signIn("google", NOTICE_ACCEPTED);
    await probeArrived(world);

    const clientBefore = new GoogleClientStore(world.dir).read();
    const signInBefore = new GoogleSignInStore(world.dir).read();
    if (!clientBefore || !signInBefore) throw new Error("expected kept client and sign-in");
    // Leave client secret genuinely absent on disk so confirmAbsence returns "confirmed".
    mutateVaultEntry(world.keys.dir, clientBefore.secret, "missing");

    const originalConfirm = world.keys.keys.confirmAbsence?.bind(world.keys.keys);
    if (!originalConfirm) throw new Error("expected confirmAbsence on IntegrationKeys");
    let arrived!: () => void;
    let release!: () => void;
    const pausedAtConfirm = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let confirmedValue: string | undefined;
    world.keys.keys.confirmAbsence = async (expectedGenerations, expectedMissing) => {
      const answer = await originalConfirm(expectedGenerations, expectedMissing);
      confirmedValue = answer;
      arrived();
      await gate;
      return answer;
    };

    const cancelledSignIn = world.integrations
      .signIn("google", NOTICE_ACCEPTED)
      .catch((error: unknown) => error);
    await pausedAtConfirm;
    expect(confirmedValue).toBe("confirmed");

    // Cancel through the integration service right before confirmAbsence returns to exchangeAs.
    world.integrations.cancelSignIn();
    release();

    const err = await cancelledSignIn;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(m.integrationsSignInCancelled());
    // Saved client and earlier healthy sign-in stay completely intact on disk and in the row view.
    expect(new GoogleClientStore(world.dir).read()).toEqual(clientBefore);
    expect(new GoogleSignInStore(world.dir).read()).toEqual(signInBefore);
    expect(world.integrations.view().integrations[0]).toMatchObject({
      account: STAND_IN_ACCOUNT,
      health: "ok",
      client: { kept: true },
    });
  });

  it("held-continuation: cancelling sign-in while exchangeAs() inspects a damaged unsigned-in client does not mark client unreadable or offer replacement", async () => {
    const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
    await world.integrations.keepClient("google", DESKTOP_FILE);
    const clientBefore = new GoogleClientStore(world.dir).read();
    if (!clientBefore) throw new Error("expected saved unsigned-in client");
    mutateVaultEntry(world.keys.dir, clientBefore.secret, "corrupt-sealed");

    const originalInspect = world.keys.keys.inspectEntries?.bind(world.keys.keys);
    if (!originalInspect) throw new Error("expected inspectEntries on IntegrationKeys");
    let arrived!: () => void;
    let release!: () => void;
    const pausedAtInspect = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    world.keys.keys.inspectEntries = async (refs) => {
      const answer = await originalInspect(refs);
      arrived();
      await gate;
      return answer;
    };

    const cancelledSignIn = world.integrations
      .signIn("google", NOTICE_ACCEPTED)
      .catch((error: unknown) => error);
    await pausedAtInspect;

    world.integrations.cancelSignIn();
    release();

    const err = await cancelledSignIn;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(m.integrationsSignInCancelled());
    expect(new GoogleClientStore(world.dir).read()).toEqual(clientBefore);
    const addableGoogle = world.integrations
      .view()
      .addable.find((entry) => entry.kind === "google");
    expect(addableGoogle?.client).toEqual({ kept: true });
    expect(addableGoogle?.client?.unreadable).toBeUndefined();
  });

  it("unsigned-in damaged client marks addable.client.unreadable with recovery binding while preserving metadata and recovers via keepClient + signIn", async () => {
    const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
    await world.integrations.keepClient("google", DESKTOP_FILE);
    const clientBefore = new GoogleClientStore(world.dir).read();
    if (!clientBefore) throw new Error("expected saved unsigned-in client");
    mutateVaultEntry(world.keys.dir, clientBefore.secret, "corrupt-sealed");

    // 1. Temporary custody outage does not mark client.unreadable or offer replacement.
    world.keys.custody.state = "locked";
    await expect(world.integrations.signIn("google", NOTICE_ACCEPTED)).rejects.toThrow(
      SECRETS_LOCKED,
    );
    expect(
      world.integrations.view().addable.find((entry) => entry.kind === "google")?.client,
    ).toEqual({ kept: true });

    // 2. Open custody confirms damaged client entry, preserves google-client.json, and exposes client.unreadable + opaque recovery token.
    world.keys.custody.state = "open";
    await expect(world.integrations.signIn("google", NOTICE_ACCEPTED)).rejects.toThrow(
      m.integrationsGoogleSetUpFirst(),
    );
    expect(new GoogleClientStore(world.dir).read()).toEqual(clientBefore);
    const addableClient = world.integrations
      .view()
      .addable.find((entry) => entry.kind === "google")?.client;
    expect(addableClient).toEqual({
      kept: true,
      unreadable: true,
      recovery: expect.any(String),
    });
    const recovery = addableClient?.recovery;
    if (!recovery) throw new Error("expected recovery token on damaged unsigned-in client");
    expect(recovery).not.toContain(clientBefore.secret);

    // 3. Invalid client file rejects without consuming the recovery token.
    await expect(
      world.integrations.keepClient(
        "google",
        JSON.stringify({ web: { client_id: OWN_CLIENT_ID, client_secret: OWN_CLIENT_SECRET } }),
        { recovery },
      ),
    ).rejects.toThrow("web application client");
    expect(
      world.integrations.view().addable.find((entry) => entry.kind === "google")?.client?.recovery,
    ).toBe(recovery);

    // 4. Replacing the client with the recovery token clears unreadable/recovery and allows first sign-in to reach Signed in (ok).
    await expect(
      world.integrations.keepClient("google", DESKTOP_FILE, { recovery }),
    ).resolves.toBeDefined();
    expect(
      world.integrations.view().addable.find((entry) => entry.kind === "google")?.client,
    ).toEqual({ kept: true });
    await expect(world.integrations.signIn("google", NOTICE_ACCEPTED)).resolves.toBeDefined();
    await probeArrived(world);
    expect(world.integrations.view().integrations[0]).toMatchObject({
      account: STAND_IN_ACCOUNT,
      health: "ok",
      client: { kept: true },
    });
  });

  it("two-window recovery: stale submission after another window replaces client and signs in changes neither client nor sign-in", async () => {
    const CLIENT_B_ID = SECOND_CLIENT_ID;
    const CLIENT_B_SECRET = SECOND_CLIENT_SECRET;
    const CLIENT_B_FILE = JSON.stringify({
      installed: {
        client_id: CLIENT_B_ID,
        client_secret: CLIENT_B_SECRET,
        redirect_uris: ["http://localhost"],
      },
    });
    const CLIENT_A_ID = "841269553028-window-a-stale.apps.googleusercontent.com";
    const CLIENT_A_SECRET = "GOCSPX-window-a-stale-secret";
    const CLIENT_A_FILE = JSON.stringify({
      installed: {
        client_id: CLIENT_A_ID,
        client_secret: CLIENT_A_SECRET,
        redirect_uris: ["http://localhost"],
      },
    });

    // 1. Unsigned-in damaged client: Window A opens recovery, Window B replaces client & signs in,
    //    then Window A submits its stale recovery form with a different client file.
    const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
    world.google.knobs.clients.set(CLIENT_A_ID, CLIENT_A_SECRET);
    await world.integrations.keepClient("google", DESKTOP_FILE);
    const damagedClient = new GoogleClientStore(world.dir).read();
    if (!damagedClient) throw new Error("expected saved unsigned-in client");
    mutateVaultEntry(world.keys.dir, damagedClient.secret, "corrupt-sealed");

    await expect(world.integrations.signIn("google", NOTICE_ACCEPTED)).rejects.toThrow(
      m.integrationsGoogleSetUpFirst(),
    );
    const recoveryA = world.integrations.view().addable.find((entry) => entry.kind === "google")
      ?.client?.recovery;
    if (!recoveryA) throw new Error("expected recovery token for Window A");

    // Window B repairs the pending slot with Client B and completes first sign-in.
    await expect(
      world.integrations.keepClient("google", CLIENT_B_FILE, { recovery: recoveryA }),
    ).resolves.toBeDefined();
    await expect(world.integrations.signIn("google", NOTICE_ACCEPTED)).resolves.toBeDefined();
    await probeArrived(world);

    const clientAfterB = new GoogleClientStore(world.dir).read();
    const signInAfterB = new GoogleSignInStore(world.dir).read();
    if (!clientAfterB) throw new Error("expected Window B client record");
    const entriesAfterB = (await world.keys.keys.view()).entries;
    const secretBytesAfterB = readFileSync(
      vaultValuePath(world.keys.dir, clientAfterB.secret),
      "utf8",
    );
    expect(clientAfterB.id).toBe(CLIENT_B_ID);
    expect(signInAfterB).toMatchObject({
      account: STAND_IN_ACCOUNT,
      client: CLIENT_B_ID,
      health: "ok",
    });

    // Window A submits its still-open recovery form with Client A: MUST decline before any write.
    await expect(
      world.integrations.keepClient("google", CLIENT_A_FILE, { recovery: recoveryA }),
    ).rejects.toThrow(m.integrationsMcpEditChanged());

    expect(new GoogleClientStore(world.dir).read()).toEqual(clientAfterB);
    expect(new GoogleSignInStore(world.dir).read()).toEqual(signInAfterB);
    expect((await world.keys.keys.view()).entries).toEqual(entriesAfterB);
    expect(readFileSync(vaultValuePath(world.keys.dir, clientAfterB.secret), "utf8")).toBe(
      secretBytesAfterB,
    );
    expect(world.integrations.view().integrations[0]).toMatchObject({
      account: STAND_IN_ACCOUNT,
      health: "ok",
      client: { kept: true },
    });
    // Prove Window B's hidden client secret and sign-in still renew cleanly after the declined save.
    world.clock.now += 4_000_000;
    await expect(world.integrations.check("google")).resolves.toBeDefined();
    expect(world.integrations.view().integrations[0]).toMatchObject({
      account: STAND_IN_ACCOUNT,
      health: "ok",
      client: { kept: true },
    });

    // 2. Pending slot replaced without signing in yet: stale recovery token is still declined
    //    because client generation advanced.
    const pendingWorld = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
    await pendingWorld.integrations.keepClient("google", DESKTOP_FILE);
    const pendingDamaged = new GoogleClientStore(pendingWorld.dir).read();
    if (!pendingDamaged) throw new Error("expected pending client");
    mutateVaultEntry(pendingWorld.keys.dir, pendingDamaged.secret, "corrupt-sealed");
    await expect(pendingWorld.integrations.signIn("google", NOTICE_ACCEPTED)).rejects.toThrow(
      m.integrationsGoogleSetUpFirst(),
    );
    const pendingRecovery = pendingWorld.integrations
      .view()
      .addable.find((entry) => entry.kind === "google")?.client?.recovery;
    if (!pendingRecovery) throw new Error("expected pending recovery token");

    await pendingWorld.integrations.keepClient("google", CLIENT_B_FILE, {
      recovery: pendingRecovery,
    });
    const pendingClientB = new GoogleClientStore(pendingWorld.dir).read();
    if (!pendingClientB) throw new Error("expected pending Window B client record");
    const pendingEntriesB = (await pendingWorld.keys.keys.view()).entries;
    const pendingSecretAfterB = readFileSync(
      vaultValuePath(pendingWorld.keys.dir, pendingClientB.secret),
      "utf8",
    );
    await expect(
      pendingWorld.integrations.keepClient("google", CLIENT_A_FILE, {
        recovery: pendingRecovery,
      }),
    ).rejects.toThrow(m.integrationsMcpEditChanged());
    expect(new GoogleClientStore(pendingWorld.dir).read()).toEqual(pendingClientB);
    expect((await pendingWorld.keys.keys.view()).entries).toEqual(pendingEntriesB);
    expect(readFileSync(vaultValuePath(pendingWorld.keys.dir, pendingClientB.secret), "utf8")).toBe(
      pendingSecretAfterB,
    );

    // 3. Unsigned-in missing-client recovery ({ kept: false, recovery }): Window B saves & signs in,
    //    Window A's stale submission is declined before mutating Window B's working account.
    const missingWorld = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
    await missingWorld.integrations.keepClient("google", DESKTOP_FILE);
    const missingClient = new GoogleClientStore(missingWorld.dir).read();
    if (!missingClient) throw new Error("expected unsigned-in client");
    mutateVaultEntry(missingWorld.keys.dir, missingClient.secret, "missing");
    await expect(missingWorld.integrations.signIn("google", NOTICE_ACCEPTED)).rejects.toThrow(
      m.integrationsGoogleSetUpFirst(),
    );
    const missingRecovery = missingWorld.integrations
      .view()
      .addable.find((entry) => entry.kind === "google")?.client?.recovery;
    if (!missingRecovery) throw new Error("expected recovery token after clearMissingClient");

    await missingWorld.integrations.keepClient("google", CLIENT_B_FILE, {
      recovery: missingRecovery,
    });
    await missingWorld.integrations.signIn("google", NOTICE_ACCEPTED);
    await probeArrived(missingWorld);
    const missingClientB = new GoogleClientStore(missingWorld.dir).read();
    const missingSignInB = new GoogleSignInStore(missingWorld.dir).read();
    await expect(
      missingWorld.integrations.keepClient("google", CLIENT_A_FILE, {
        recovery: missingRecovery,
      }),
    ).rejects.toThrow(m.integrationsMcpEditChanged());
    expect(new GoogleClientStore(missingWorld.dir).read()).toEqual(missingClientB);
    expect(new GoogleSignInStore(missingWorld.dir).read()).toEqual(missingSignInB);

    // 4. Connected-row recovery: Window A opens recovery on a connected client-unreadable row,
    //    Window B repairs with Client B and signs in, Window A's stale save is declined.
    const connectedWorld = await googleWorld(
      cleanup,
      undefined,
      false,
      undefined,
      undefined,
      false,
    );
    await connectedWorld.integrations.keepClient("google", DESKTOP_FILE);
    await connectedWorld.integrations.signIn("google", NOTICE_ACCEPTED);
    await probeArrived(connectedWorld);
    const connDamaged = new GoogleClientStore(connectedWorld.dir).read();
    if (!connDamaged) throw new Error("expected connected client");
    mutateVaultEntry(connectedWorld.keys.dir, connDamaged.secret, "corrupt-sealed");
    connectedWorld.clock.now += 4_000_000;
    await expect(connectedWorld.integrations.check("google")).rejects.toThrow(
      m.integrationsGoogleSetUpFirst(),
    );
    const connRecovery = connectedWorld.integrations.view().integrations[0]?.client?.recovery;
    if (!connRecovery) throw new Error("expected recovery token on connected damaged row");

    await connectedWorld.integrations.keepClient("google", CLIENT_B_FILE, {
      recovery: connRecovery,
    });
    await connectedWorld.integrations.signIn("google", NOTICE_ACCEPTED);
    await probeArrived(connectedWorld);
    const connClientB = new GoogleClientStore(connectedWorld.dir).read();
    const connSignInB = new GoogleSignInStore(connectedWorld.dir).read();
    await expect(
      connectedWorld.integrations.keepClient("google", CLIENT_A_FILE, {
        recovery: connRecovery,
      }),
    ).rejects.toThrow(m.integrationsMcpEditChanged());
    expect(new GoogleClientStore(connectedWorld.dir).read()).toEqual(connClientB);
    expect(new GoogleSignInStore(connectedWorld.dir).read()).toEqual(connSignInB);
  });

  it("held-write recovery overlap and account removal decline stale publication without overwriting connections or leaking hidden entries", async () => {
    const vaultFiles = (secretsDir: string) => readdirSync(join(secretsDir, "values")).sort();
    const CLIENT_B_FILE = JSON.stringify({
      installed: {
        client_id: SECOND_CLIENT_ID,
        client_secret: SECOND_CLIENT_SECRET,
        redirect_uris: ["http://localhost"],
      },
    });
    const CLIENT_A_ID = "841269553028-window-a-stale.apps.googleusercontent.com";
    const CLIENT_A_SECRET = "GOCSPX-window-a-stale-secret";
    const CLIENT_A_FILE = JSON.stringify({
      installed: {
        client_id: CLIENT_A_ID,
        client_secret: CLIENT_A_SECRET,
        redirect_uris: ["http://localhost"],
      },
    });

    // 1. Overlapping save while Window A is suspended inside keepHidden():
    //    - While reserved, listing the still-damaged slot mints NO new recovery token.
    //    - Even if another writer replaces the client (without recovery) and completes sign-in
    //      before Window A resumes, Window A declines publication, leaves Window B's client &
    //      healthy sign-in intact, and deletes its unused staged hidden entry (zero leaks).
    {
      const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
      world.google.knobs.clients.set(CLIENT_A_ID, CLIENT_A_SECRET);
      await world.integrations.keepClient("google", DESKTOP_FILE);
      const damaged = new GoogleClientStore(world.dir).read();
      if (!damaged) throw new Error("expected damaged unsigned-in client");
      mutateVaultEntry(world.keys.dir, damaged.secret, "corrupt-sealed");

      await expect(world.integrations.signIn("google", NOTICE_ACCEPTED)).rejects.toThrow(
        m.integrationsGoogleSetUpFirst(),
      );
      const recoveryA = world.integrations.view().addable.find((entry) => entry.kind === "google")
        ?.client?.recovery;
      if (!recoveryA) throw new Error("expected recovery token for Window A");

      const originalKeepHidden = world.keys.keys.keepHidden.bind(world.keys.keys);
      let arrived!: () => void;
      let release!: () => void;
      const pausedAtKeepHidden = new Promise<void>((resolve) => {
        arrived = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let heldOnce = false;
      world.keys.keys.keepHidden = async (input) => {
        const ref = await originalKeepHidden(input);
        if (!heldOnce && input.label === "Google client") {
          heldOnce = true;
          arrived();
          await gate;
        }
        return ref;
      };

      const windowASave = world.integrations
        .keepClient("google", CLIENT_A_FILE, { recovery: recoveryA })
        .catch((error: unknown) => error);
      await pausedAtKeepHidden;

      // Slot is reserved: listing the still-damaged account keeps recovery bound with a distinct
      // non-redeemable busy token (never suppressing recovery into an unbound ordinary write).
      const busyClient = world.integrations
        .view()
        .addable.find((entry) => entry.kind === "google")?.client;
      expect(busyClient).toEqual({
        kept: true,
        unreadable: true,
        recovery: expect.any(String),
      });
      const busyRecovery = busyClient?.recovery;
      if (!busyRecovery) throw new Error("expected busy recovery token while slot is reserved");
      expect(busyRecovery).not.toBe(recoveryA);
      // Submitting that busy token while A is staging declines immediately before touching Secrets.
      await expect(
        world.integrations.keepClient("google", CLIENT_B_FILE, { recovery: busyRecovery }),
      ).rejects.toThrow(m.integrationsMcpEditChanged());

      // Window B saves a different client and completes first sign-in while A is held.
      await world.integrations.keepClient("google", CLIENT_B_FILE);
      await world.integrations.signIn("google", NOTICE_ACCEPTED);
      await probeArrived(world);

      const clientAfterB = new GoogleClientStore(world.dir).read();
      const signInAfterB = new GoogleSignInStore(world.dir).read();
      if (!clientAfterB || !signInAfterB) throw new Error("expected Window B client and sign-in");
      const secretBytesAfterB = readFileSync(
        vaultValuePath(world.keys.dir, clientAfterB.secret),
        "utf8",
      );

      release();
      const err = await windowASave;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe(m.integrationsMcpEditChanged());

      // Window B's client, sealed secret, and healthy sign-in stay untouched.
      expect(new GoogleClientStore(world.dir).read()).toEqual(clientAfterB);
      expect(new GoogleSignInStore(world.dir).read()).toEqual(signInAfterB);
      expect(readFileSync(vaultValuePath(world.keys.dir, clientAfterB.secret), "utf8")).toBe(
        secretBytesAfterB,
      );
      expect(world.integrations.view().integrations[0]).toMatchObject({
        account: STAND_IN_ACCOUNT,
        health: "ok",
        client: { kept: true },
      });

      // Exactly 2 hidden entries remain (Window B's client + sign-in): zero leaked staged entry.
      expect(await world.keys.entries()).toHaveLength(2);
      expect(vaultFiles(world.keys.dir)).toHaveLength(2);

      // Renewing Window B's sign-in still succeeds cleanly.
      world.clock.now += 4_000_000;
      await expect(world.integrations.check("google")).resolves.toBeDefined();
      expect(world.integrations.view().integrations[0]).toMatchObject({
        account: STAND_IN_ACCOUNT,
        health: "ok",
        client: { kept: true },
      });
    }

    // 2. Same-client-id overlapping repair while Window A is suspended in keepHidden():
    //    staging a fresh secret ensures A never overwrites B's in-place repaired secret.
    {
      const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
      await world.integrations.keepClient("google", DESKTOP_FILE);
      const damaged = new GoogleClientStore(world.dir).read();
      if (!damaged) throw new Error("expected damaged unsigned-in client");
      mutateVaultEntry(world.keys.dir, damaged.secret, "corrupt-sealed");

      await expect(world.integrations.signIn("google", NOTICE_ACCEPTED)).rejects.toThrow(
        m.integrationsGoogleSetUpFirst(),
      );
      const recoveryA = world.integrations.view().addable.find((entry) => entry.kind === "google")
        ?.client?.recovery;
      if (!recoveryA) throw new Error("expected recovery token");

      const WRONG_SECRET_SAME_ID = JSON.stringify({
        installed: {
          client_id: OWN_CLIENT_ID,
          client_secret: "GOCSPX-wrong-stale-secret-same-id",
          redirect_uris: ["http://localhost"],
        },
      });
      const originalKeepHidden = world.keys.keys.keepHidden.bind(world.keys.keys);
      let arrived!: () => void;
      let release!: () => void;
      const pausedAtKeepHidden = new Promise<void>((resolve) => {
        arrived = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let heldOnce = false;
      world.keys.keys.keepHidden = async (input) => {
        const ref = await originalKeepHidden(input);
        if (!heldOnce && input.label === "Google client") {
          heldOnce = true;
          arrived();
          await gate;
        }
        return ref;
      };

      const windowASave = world.integrations
        .keepClient("google", WRONG_SECRET_SAME_ID, { recovery: recoveryA })
        .catch((error: unknown) => error);
      await pausedAtKeepHidden;

      // Window B repairs OWN_CLIENT_ID in place with the real secret and signs in.
      await world.integrations.keepClient("google", DESKTOP_FILE);
      await world.integrations.signIn("google", NOTICE_ACCEPTED);
      await probeArrived(world);
      const clientAfterB = new GoogleClientStore(world.dir).read();
      if (!clientAfterB) throw new Error("expected repaired client");
      const secretBytesAfterB = readFileSync(
        vaultValuePath(world.keys.dir, clientAfterB.secret),
        "utf8",
      );

      release();
      const err = await windowASave;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe(m.integrationsMcpEditChanged());
      expect(readFileSync(vaultValuePath(world.keys.dir, clientAfterB.secret), "utf8")).toBe(
        secretBytesAfterB,
      );
      expect(await world.keys.entries()).toHaveLength(2);
      expect(vaultFiles(world.keys.dir)).toHaveLength(2);

      // Renewing with Window B's real OWN_CLIENT_SECRET still succeeds.
      world.clock.now += 4_000_000;
      await expect(world.integrations.check("google")).resolves.toBeDefined();
      expect(world.integrations.view().integrations[0]?.health).toBe("ok");
    }

    // 3. Connected account removed (both primary `google` and further slot `google-<slot>`)
    //    while Window A is suspended in keepHidden(): resuming declines publication, does NOT
    //    recreate client metadata or the deleted slot folder, and deletes the staged hidden entry.
    {
      const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
      // Connect primary account + second account so we test removing a further slot folder too.
      await world.integrations.keepClient("google", DESKTOP_FILE);
      await world.integrations.signIn("google", NOTICE_ACCEPTED);
      await probeArrived(world);

      world.google.knobs.account = SECOND_ACCOUNT;
      await world.integrations.keepClient("google", CLIENT_B_FILE, { add: true });
      const second = await world.integrations.signIn("google", NOTICE_ACCEPTED, { add: true });
      const secondId = second.id;
      const secondSlot = secondId.slice("google-".length);
      const secondFolder = join(world.dir, GOOGLE_ACCOUNTS_FOLDER, secondSlot);
      const secondClient = new GoogleClientStore(secondFolder).read();
      if (!secondClient) throw new Error("expected second account client record");

      // Corrupt both accounts' client secrets and trigger client-unreadable on each.
      const primaryClient = new GoogleClientStore(world.dir).read();
      if (!primaryClient) throw new Error("expected primary client record");
      mutateVaultEntry(world.keys.dir, primaryClient.secret, "corrupt-sealed");
      mutateVaultEntry(world.keys.dir, secondClient.secret, "corrupt-sealed");
      world.clock.now += 4_000_000;
      await expect(world.integrations.check("google")).rejects.toThrow(
        m.integrationsGoogleSetUpFirst(),
      );
      await expect(world.integrations.check(secondId)).rejects.toThrow(
        m.integrationsGoogleSetUpFirst(),
      );

      const secondRecovery = world.integrations
        .view()
        .integrations.find((row) => row.id === secondId)?.client?.recovery;
      if (!secondRecovery) throw new Error("expected recovery token for second account");

      const originalKeepHidden = world.keys.keys.keepHidden.bind(world.keys.keys);
      const holdNextKeepHidden = () => {
        let arrived!: () => void;
        let release!: () => void;
        const paused = new Promise<void>((resolve) => {
          arrived = resolve;
        });
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let held = false;
        world.keys.keys.keepHidden = async (input) => {
          const ref = await originalKeepHidden(input);
          if (!held && input.label === "Google client") {
            held = true;
            arrived();
            await gate;
          }
          return ref;
        };
        return { paused, release };
      };

      // 3a. Remove further slot while its recovery save is suspended in keepHidden().
      const holdSecond = holdNextKeepHidden();
      const staleSecondSave = world.integrations
        .keepClient("google", CLIENT_A_FILE, { recovery: secondRecovery })
        .catch((error: unknown) => error);
      await holdSecond.paused;

      await world.integrations.remove(secondId);
      expect(existsSync(secondFolder)).toBe(false);
      holdSecond.release();

      const secondErr = await staleSecondSave;
      expect(secondErr).toBeInstanceOf(Error);
      expect((secondErr as Error).message).toBe(m.integrationsMcpEditChanged());
      expect(existsSync(secondFolder)).toBe(false);
      expect(new GoogleClientStore(secondFolder).read()).toBeUndefined();

      // 3b. Remove primary `google` account while its recovery save is suspended in keepHidden().
      const primaryRecovery = world.integrations
        .view()
        .integrations.find((row) => row.id === "google")?.client?.recovery;
      if (!primaryRecovery) throw new Error("expected recovery token for primary account");
      const holdPrimary = holdNextKeepHidden();
      const stalePrimarySave = world.integrations
        .keepClient("google", CLIENT_A_FILE, { recovery: primaryRecovery })
        .catch((error: unknown) => error);
      await holdPrimary.paused;

      await world.integrations.remove("google");
      expect(new GoogleClientStore(world.dir).read()).toBeUndefined();
      holdPrimary.release();

      const primaryErr = await stalePrimarySave;
      expect(primaryErr).toBeInstanceOf(Error);
      expect((primaryErr as Error).message).toBe(m.integrationsMcpEditChanged());
      expect(new GoogleClientStore(world.dir).read()).toBeUndefined();
      expect(new GoogleSignInStore(world.dir).read()).toBeUndefined();
      expect(world.integrations.view().integrations).toHaveLength(0);
      // Zero hidden entries and zero vault value files remain after both accounts removed.
      expect(await world.keys.entries()).toHaveLength(0);
      expect(vaultFiles(world.keys.dir)).toHaveLength(0);
    }

    // 4. Busy-slot Window B reopening Integrations while Window A is staging:
    //    Window B gets a bound busy recovery token; Window A finishes staging, publishes
    //    SECOND_CLIENT_ID, and completes first sign-in; Window B then submits its still-open
    //    form using that busy token and declines before touching Window A's newly connected client.
    {
      const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
      world.google.knobs.clients.set(CLIENT_A_ID, CLIENT_A_SECRET);
      await world.integrations.keepClient("google", DESKTOP_FILE);
      const damaged = new GoogleClientStore(world.dir).read();
      if (!damaged) throw new Error("expected damaged unsigned-in client");
      mutateVaultEntry(world.keys.dir, damaged.secret, "corrupt-sealed");

      await expect(world.integrations.signIn("google", NOTICE_ACCEPTED)).rejects.toThrow(
        m.integrationsGoogleSetUpFirst(),
      );
      const recoveryA = world.integrations.view().addable.find((entry) => entry.kind === "google")
        ?.client?.recovery;
      if (!recoveryA) throw new Error("expected recovery token for Window A");

      const originalKeepHidden = world.keys.keys.keepHidden.bind(world.keys.keys);
      let arrived!: () => void;
      let release!: () => void;
      const pausedAtKeepHidden = new Promise<void>((resolve) => {
        arrived = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let heldOnce = false;
      world.keys.keys.keepHidden = async (input) => {
        const ref = await originalKeepHidden(input);
        if (!heldOnce && input.label === "Google client") {
          heldOnce = true;
          arrived();
          await gate;
        }
        return ref;
      };

      const windowASave = world.integrations.keepClient("google", CLIENT_B_FILE, {
        recovery: recoveryA,
      });
      await pausedAtKeepHidden;

      // Window B reopens Integrations while A is staging: sees unreadable + bound busy token.
      const windowBClient = world.integrations
        .view()
        .addable.find((entry) => entry.kind === "google")?.client;
      expect(windowBClient).toEqual({
        kept: true,
        unreadable: true,
        recovery: expect.any(String),
      });
      const windowBToken = windowBClient?.recovery;
      if (!windowBToken) throw new Error("expected bound busy recovery token for Window B");
      expect(windowBToken).not.toBe(recoveryA);

      // Window A finishes staging, publishes SECOND_CLIENT_ID, and completes first sign-in.
      release();
      await expect(windowASave).resolves.toBeDefined();
      await expect(world.integrations.signIn("google", NOTICE_ACCEPTED)).resolves.toBeDefined();
      await probeArrived(world);

      const clientAfterA = new GoogleClientStore(world.dir).read();
      const signInAfterA = new GoogleSignInStore(world.dir).read();
      if (!clientAfterA || !signInAfterA) throw new Error("expected Window A records");
      expect(clientAfterA.id).toBe(SECOND_CLIENT_ID);
      expect(signInAfterA.health).toBe("ok");
      const secretBytesAfterA = readFileSync(
        vaultValuePath(world.keys.dir, clientAfterA.secret),
        "utf8",
      );

      // Window B submits its still-open form carrying the busy token: declines without touching A.
      await expect(
        world.integrations.keepClient("google", CLIENT_A_FILE, { recovery: windowBToken }),
      ).rejects.toThrow(m.integrationsMcpEditChanged());
      expect(new GoogleClientStore(world.dir).read()).toEqual(clientAfterA);
      expect(new GoogleSignInStore(world.dir).read()).toEqual(signInAfterA);
      expect(readFileSync(vaultValuePath(world.keys.dir, clientAfterA.secret), "utf8")).toBe(
        secretBytesAfterA,
      );
      expect(await world.keys.entries()).toHaveLength(2);
      expect(vaultFiles(world.keys.dir)).toHaveLength(2);
    }

    // 5. Staged keepHidden succeeds, B removes the account, and custody locks BEFORE A resumes:
    //    - forgetHidden(ref) returns false without bypassing custody.
    //    - ONLY the known rejected staged ref is tracked in GoogleStagedCleanupStore (unrelated
    //      hidden entries are never tracked or swept).
    //    - Once custody unlocks (in-process view/unlock), the tracked staged ref is deleted and
    //      the unrelated hidden entry stays intact.
    {
      const world = await googleWorld(cleanup, undefined, false, undefined, undefined, false);
      // Keep an unrelated hidden entry in Secrets to prove cleanup never sweeps other entries.
      const unrelatedRef = await world.keys.keys.keepHidden({
        label: "Other service token",
        value: Buffer.from("unrelated-secret-value", "utf8"),
      });
      if (!unrelatedRef) throw new Error("expected unrelated hidden entry");

      await world.integrations.keepClient("google", DESKTOP_FILE);
      await world.integrations.signIn("google", NOTICE_ACCEPTED);
      await probeArrived(world);
      const client = new GoogleClientStore(world.dir).read();
      if (!client) throw new Error("expected connected client");
      mutateVaultEntry(world.keys.dir, client.secret, "corrupt-sealed");
      world.clock.now += 4_000_000;
      await expect(world.integrations.check("google")).rejects.toThrow(
        m.integrationsGoogleSetUpFirst(),
      );
      const recovery = world.integrations.view().integrations[0]?.client?.recovery;
      if (!recovery) throw new Error("expected connected recovery token");

      const originalKeepHidden = world.keys.keys.keepHidden.bind(world.keys.keys);
      let arrived!: () => void;
      let release!: () => void;
      const pausedAtKeepHidden = new Promise<void>((resolve) => {
        arrived = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let stagedRef: string | undefined;
      let heldOnce = false;
      world.keys.keys.keepHidden = async (input) => {
        const ref = await originalKeepHidden(input);
        if (!heldOnce && input.label === "Google client") {
          heldOnce = true;
          stagedRef = ref;
          arrived();
          await gate;
        }
        return ref;
      };

      const windowASave = world.integrations
        .keepClient("google", CLIENT_A_FILE, { recovery })
        .catch((error: unknown) => error);
      await pausedAtKeepHidden;
      if (!stagedRef) throw new Error("expected staged hidden ref from keepHidden");

      // Window B removes the account, then custody locks BEFORE Window A resumes.
      await world.integrations.remove("google");
      world.keys.custody.state = "locked";
      release();

      const err = await windowASave;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe(m.integrationsMcpEditChanged());
      expect(new GoogleClientStore(world.dir).read()).toBeUndefined();
      expect(new GoogleSignInStore(world.dir).read()).toBeUndefined();

      // While custody stays locked: custody was NOT bypassed (staged entry still on disk) and
      // ONLY stagedRef is recorded in GoogleStagedCleanupStore.
      const cleanupStore = new GoogleStagedCleanupStore(world.dir);
      expect(await cleanupStore.read()).toEqual([stagedRef]);
      expect(existsSync(vaultValuePath(world.keys.dir, stagedRef))).toBe(true);
      expect(existsSync(vaultValuePath(world.keys.dir, unrelatedRef))).toBe(true);

      // Unlocking custody and reading Secrets view immediately deletes ONLY stagedRef while
      // keeping the unrelated hidden entry completely untouched.
      world.keys.custody.state = "open";
      const unlockedView = await world.keys.keys.view();
      expect(unlockedView.availability).toBe("available");
      expect(await cleanupStore.read()).toEqual([]);
      expect(existsSync(vaultValuePath(world.keys.dir, stagedRef))).toBe(false);
      expect(existsSync(vaultValuePath(world.keys.dir, unrelatedRef))).toBe(true);
      expect((await world.keys.entries()).map((entry) => entry.ref)).toEqual([unrelatedRef]);
      expect(vaultFiles(world.keys.dir)).toHaveLength(1);
    }
  }, 30_000);

  it("held-continuation: removing the Google account while renew() holds missing-client returns account-gone without stale Set up first", async () => {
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

    await world.integrations.remove("google");
    release();

    const err = await delayedCheck;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(m.integrationsGoogleAccountGone());
    expect(world.integrations.view().integrations).toHaveLength(0);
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
