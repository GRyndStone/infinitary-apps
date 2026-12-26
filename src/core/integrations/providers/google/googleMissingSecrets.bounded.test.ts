import { rmSync, writeFileSync } from "node:fs";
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

type CustodyMode = "open" | "locked" | "uninitialized" | "unavailable";
type FileMode = "present" | "missing" | "corrupt";

function vaultValuePath(secretsDir: string, ref: string): string {
  return join(secretsDir, "values", `${sha256(ref).slice(0, 32)}.json`);
}

function mutateVaultEntry(secretsDir: string, ref: string, mode: FileMode): void {
  const path = vaultValuePath(secretsDir, ref);
  if (mode === "missing") rmSync(path, { force: true });
  else if (mode === "corrupt") writeFileSync(path, "{corrupt-vault-entry", { mode: 0o600 });
}

describe("Google missing hidden vault entries vs locked/uninitialized Secrets (bounded check)", () => {
  // Formal rule: For every combination of Secrets custody state (open, locked, uninitialized,
  // unavailable), google-client vault state (present, missing, corrupt), and google-sign-in
  // vault state (present, missing, corrupt), renew() clears orphaned google-client.json and
  // transitions to needs_reauth if and only if custody is open and the referenced vault entry
  // is truly absent (ENOENT) with no referenced entry corrupt; locked/uninitialized/unavailable
  // custody or any corrupt entry preserves google-client.json and reports SECRETS_LOCKED.
  it("bounded check: renew() across all 36 (4 custody x 3 client x 3 sign-in) states", async () => {
    const custodyModes: readonly CustodyMode[] = ["open", "locked", "uninitialized", "unavailable"];
    const fileModes: readonly FileMode[] = ["present", "missing", "corrupt"];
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
              mutateVaultEntry(world.keys.dir, clientRecord.secret, clientMode);
              mutateVaultEntry(world.keys.dir, signInRecord.key, signInMode);

              if (custodyMode === "locked") world.keys.custody.state = "locked";
              else if (custodyMode === "unavailable") world.keys.custody.state = "unavailable";

              // Expire the in-memory access token so the next action must call renew().
              world.clock.now += 4_000_000;
            }

            const call = await world.integrations
              .forTask("task-1")
              .call("Google", "search_mail", { max: 1 }, undefined, "Check mail");

            const remainingClient = new GoogleClientStore(world.dir).read();
            const health = world.integrations.view().integrations[0]?.health;
            const label = `${custodyMode}/${clientMode}/${signInMode}`;
            // CWE-200 & strict schema regression: missing refs must never leak onto SecretsView.uses.
            const parsedView = secretsViewSchema.safeParse(await world.keys.keys.view());
            if (!parsedView.success) {
              failures.push(
                `${label}: SecretsView failed strict parse: ${parsedView.error.message}`,
              );
            }

            const custodyOpen = custodyMode === "open";
            const anyCorrupt = clientMode === "corrupt" || signInMode === "corrupt";
            const clientMissing = custodyOpen && !anyCorrupt && clientMode === "missing";
            const signInOnlyMissing =
              custodyOpen && !anyCorrupt && clientMode === "present" && signInMode === "missing";
            const allGood = custodyOpen && clientMode === "present" && signInMode === "present";

            if (allGood) {
              if (call.refused !== undefined || health !== "ok" || !remainingClient) {
                failures.push(
                  `${label}: expected ok, got refused=${call.refused} health=${health} client=${!!remainingClient}`,
                );
              }
            } else if (clientMissing) {
              if (
                call.refused !== "refused" ||
                !call.text.includes(m.integrationsGoogleSetUpFirst()) ||
                health !== "needs_reauth" ||
                remainingClient !== undefined
              ) {
                failures.push(
                  `${label}: expected orphaned client removed + needs_reauth + setup-first, got health=${health} client=${!!remainingClient} text=${call.text}`,
                );
              }
            } else if (signInOnlyMissing) {
              if (
                call.refused !== "refused" ||
                !call.text.includes(SIGN_IN_AGAIN) ||
                health !== "needs_reauth" ||
                remainingClient?.id !== OWN_CLIENT_ID
              ) {
                failures.push(
                  `${label}: expected client kept + needs_reauth + SIGN_IN_AGAIN, got health=${health} client=${remainingClient?.id} text=${call.text}`,
                );
              }
            } else {
              // Locked, uninitialized, unavailable, or corrupt vault entry: never delete google-client.json!
              if (
                call.refused !== "refused" ||
                !call.text.includes(SECRETS_LOCKED) ||
                health !== "unavailable" ||
                remainingClient?.id !== OWN_CLIENT_ID
              ) {
                failures.push(
                  `${label}: expected SECRETS_LOCKED + unavailable + client preserved, got health=${health} client=${remainingClient?.id} text=${call.text}`,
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
  }, 60_000);

  // Bounded check over all 12 (4 custody x 3 client file) states on exchangeAs() during sign-in.
  it("bounded check: exchangeAs() across all 12 (4 custody x 3 client) states", async () => {
    const custodyModes: readonly CustodyMode[] = ["open", "locked", "uninitialized", "unavailable"];
    const fileModes: readonly FileMode[] = ["present", "missing", "corrupt"];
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
          if (!uninitialized) {
            await world.integrations.keepClient("google", DESKTOP_FILE);
            const clientRecord = new GoogleClientStore(world.dir).read();
            if (!clientRecord) {
              failures.push(`setup missing client for ${custodyMode}/${clientMode}`);
              continue;
            }
            mutateVaultEntry(world.keys.dir, clientRecord.secret, clientMode);
            if (custodyMode === "locked") world.keys.custody.state = "locked";
            else if (custodyMode === "unavailable") world.keys.custody.state = "unavailable";
          }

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
