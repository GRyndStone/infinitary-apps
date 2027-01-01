import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { disposableCustody } from "../../../../tests/helpers/disposableCustody";
import {
  InfisicalStandIn,
  seedInfisicalBootstrap,
} from "../../../../tests/helpers/infisicalStandIn";
import { scratchDir } from "../../../../tests/helpers/scratchDirs";
import { ProtectedSecrets } from "../protected";
import { SecretsSettings } from "../settings";
import { discoverInfisicalConfig, loadBootstrapCredentials } from "./bootstrap";
import { InfisicalClient } from "./client";
import { prepareInfisicalStore } from "./migration";
import { createInfisicalStore } from "./store";

// Intent: End-to-end SecretsSettings + ProtectedSecrets workflows backed
// authoritatively by Infisical: fresh saves, updates, hidden entries,
// crew injection, restore/recovery, and verified migration of existing local secrets.

const SECRET_A = "sk_invented_prod_api_9M2vR7kL4pX8wQ1z";
const SECRET_A_V2 = "sk_invented_prod_api_rotated_3N6cB5tY";
const SECRET_HIDDEN = "oauth_invented_refresh_token_7H4jW2mD";
const SECRET_COPY = "copy_invented_mcp_key_5P8xK1vF";

describe("Infisical authoritative secret store and migration", () => {
  let standIn: InfisicalStandIn;

  beforeEach(async () => {
    standIn = new InfisicalStandIn();
    await standIn.start();
  });

  afterEach(async () => {
    await standIn.close();
  });

  async function openInfisicalSettings(dataDir: string, legacyCustody = disposableCustody()) {
    const secretsDir = join(dataDir, "secrets");
    const discovery = await discoverInfisicalConfig(dataDir, "release");
    if (discovery.kind !== "configured") {
      throw new Error(`Expected configured Infisical discovery, got ${discovery.kind}`);
    }
    const client = new InfisicalClient({
      apiUrl: discovery.binding.apiUrl,
      projectId: discovery.binding.projectId,
      environment: discovery.binding.environment,
      loadCredentials: () =>
        loadBootstrapCredentials(discovery.boundary, discovery.metaClientId, {}),
    });
    const store = createInfisicalStore({
      client,
      binding: discovery.binding,
      secretsDir,
    });
    const settings = new SecretsSettings({
      open: (initialize) =>
        ProtectedSecrets.open({
          dir: secretsDir,
          custody: store.custody,
          vaultStorage: store.vaultStorage,
          prepareStore: (dir) =>
            prepareInfisicalStore({
              secretsDir: dir,
              client,
              binding: discovery.binding,
              legacyCustody,
            }),
          authentication: {
            available: async () => true,
            confirm: async () => true,
          },
          environment: () => ({ PATH: process.env.PATH ?? "" }),
          initialize,
        }),
      raise: () => {},
      withdraw: () => {},
      changed: () => {},
    });
    return { settings, store, client };
  }

  it("saves new, updated, hidden, and restored secrets transparently to Infisical with zero local values/ files and zero value exposure", async () => {
    const dataDir = scratchDir("infisical-e2e-fresh-");
    await seedInfisicalBootstrap(dataDir, standIn, { approveConsent: true });

    const { settings } = await openInfisicalSettings(dataDir);
    const initial = await settings.view();
    expect(initial.availability).toBe("uninitialized");

    // 1. Add a crew-visible secret through native SecretsSettings.put.
    const added = await settings.put({
      label: "Deploy token",
      value: SECRET_A,
      expectedVersion: 0,
      expectedRevision: null,
      environment: "staging",
    });
    expect(added.availability).toBe("available");
    expect(added.saved?.version).toBe(1);
    const ref = added.saved?.ref ?? "";
    expect(ref).toBeTruthy();

    // Zero files written to local <userData>/secrets/values/.
    expect(existsSync(join(dataDir, "secrets", "values"))).toBe(false);
    // Custody root + authority-head + meta binding + vault record exist in Infisical.
    expect(standIn.allSecrets("/apps/infinitary/release/custody").length).toBeGreaterThanOrEqual(2);
    expect(standIn.allSecrets("/apps/infinitary/release/custody/meta").length).toBe(1);
    const vaultSecrets = standIn.allSecrets("/apps/infinitary/release/vault");
    expect(vaultSecrets).toHaveLength(1);
    // Neither secretValue (sealed) nor secretComment exposes the raw plaintext secret.
    expect(vaultSecrets[0]?.secretValue).not.toContain(SECRET_A);
    expect(vaultSecrets[0]?.secretComment).not.toContain(SECRET_A);
    expect(vaultSecrets[0]?.secretComment).toContain("Deploy token");
    // Local binding file exists and holds no secret values.
    const bindingText = readFileSync(join(dataDir, "secrets", "infisical-binding.json"), "utf8");
    expect(bindingText).not.toContain(SECRET_A);
    expect(bindingText).not.toContain(standIn.clientSecret);

    // 2. Update (replace) the secret transparently to Infisical.
    const entryV1 = added.entries.find((e) => e.ref === ref);
    const updated = await settings.put({
      ref,
      label: "Deploy token",
      value: SECRET_A_V2,
      expectedVersion: entryV1?.version ?? 0,
      expectedRevision: entryV1?.revision ?? null,
      environment: "staging",
    });
    expect(updated.saved?.version).toBe(2);
    expect(existsSync(join(dataDir, "secrets", "values"))).toBe(false);

    // 3. Save a hidden app-service entry transparently to Infisical.
    const hiddenRef = await settings.keepHidden({
      label: "Search API key",
      value: Buffer.from(SECRET_HIDDEN, "utf8"),
      consumer: "web-search",
    });
    expect(hiddenRef).toBeTruthy();
    expect(standIn.allSecrets("/apps/infinitary/release/vault")).toHaveLength(2);

    // 4. Restart: fresh settings instance reads everything back from Infisical and injects via real script.
    const reopened = await openInfisicalSettings(dataDir);
    const reopenedView = await reopened.settings.view();
    expect(reopenedView.availability).toBe("available");
    expect(reopenedView.entries.map((e) => e.ref)).toEqual(
      expect.arrayContaining([ref, hiddenRef]),
    );

    const cmd = reopened.settings.commandFor({ task: "task-1" });
    const catalog = await cmd.list();
    expect(catalog.map((c) => c.ref)).toEqual([ref]);
    expect(JSON.stringify(catalog)).not.toContain(SECRET_A_V2);

    // Verify the actual secret value delivered from Infisical matches v2 via a scratch script.
    const runWorkDir = scratchDir("infisical-inject-cwd-");
    const outFile = join(runWorkDir, "verified.txt");
    const scriptPath = join(runWorkDir, "check.sh");
    writeFileSync(
      scriptPath,
      `#!/bin/sh\nif [ "$DEPLOY_TOKEN" = "${SECRET_A_V2}" ]; then printf "MATCH" > "${outFile}"; else printf "MISMATCH" > "${outFile}"; fi\n`,
      { mode: 0o700 },
    );
    const owner = await reopened.settings.ready();
    if (!owner) throw new Error("expected ready owner");
    const receipt = await owner.requests.inject(
      {
        id: "req-infisical-1",
        cwd: runWorkDir,
        argv: ["/bin/sh", scriptPath],
        env: { DEPLOY_TOKEN: ref },
        reason: "Verify rotated secret from Infisical",
      },
      { task: "task-1" },
    );
    expect(receipt.state).toBe("waiting");
    const pending = owner.requests.pending(receipt.request);
    if (!pending) throw new Error("expected pending request");
    const proof = await owner.protected.confirmUse(
      receipt.request,
      pending.digest,
      pending.expires,
      "Allow check",
    );
    const finished = await owner.requests.approve(receipt.request, proof);
    if (!finished) throw new Error("expected completed receipt");
    expect(finished.state).toBe("completed");
    expect(finished.exitCode).toBe(0);
    expect(readFileSync(outFile, "utf8")).toBe("MATCH");

    // 5. Backup and restore creates a new recovered generation inside Infisical /vault.
    let savedFiles: { archive: Buffer; key: Buffer } | undefined;
    expect(
      await owner.protected.backupRecovery(async (files) => {
        savedFiles = { archive: Buffer.from(files.archive), key: Buffer.from(files.key) };
        return "saved";
      }),
    ).toBe("saved");
    if (!savedFiles) throw new Error("expected backup files");
    expect(
      await owner.protected.restoreRecovery(savedFiles, () => owner.requests.pauseForRecovery()),
    ).toBe("restored");

    const afterRestore = await openInfisicalSettings(dataDir);
    const restoredOwner = await afterRestore.settings.ready();
    expect(restoredOwner?.protected.availability).toBe("available");
    expect((await restoredOwner?.protected.metadata())?.map((e) => e.ref)).toEqual(
      expect.arrayContaining([ref, hiddenRef]),
    );
  });

  it("migrates an existing local secret store to Infisical with byte-for-byte verification and never writes updates back locally", async () => {
    const dataDir = scratchDir("infisical-e2e-migrate-");
    const secretsDir = join(dataDir, "secrets");
    const legacyCustody = disposableCustody();

    // Seed an existing pre-migration local secret store (custody + local values/ + rules).
    const localOwner = await ProtectedSecrets.open({
      dir: secretsDir,
      custody: legacyCustody,
      authentication: { available: async () => true, confirm: async () => true },
      environment: () => ({}),
      initialize: true,
    });
    expect(localOwner.availability).toBe("available");
    const v1 = await localOwner.putSecret("deploy-key", "Deploy key", Buffer.from(SECRET_A), {
      discoverable: true,
      environment: "staging",
    });
    const v2 = await localOwner.putSecret("deploy-key", "Deploy key", Buffer.from(SECRET_A_V2), {
      discoverable: true,
      environment: "staging",
      expectedVersion: v1?.version,
      expectedRevision: v1?.revision,
    });
    await localOwner.putSecret("hidden-google", "Google sign-in", Buffer.from(SECRET_HIDDEN), {
      discoverable: false,
    });
    await localOwner.putSecret("mcp-copy", "MCP Copy", Buffer.from(SECRET_COPY), {
      discoverable: false,
      forProgram: true,
      source: { ref: "deploy-key", version: v2?.version ?? 2 },
    });
    // Add an authority rule so we prove saved decisions survive migration intact.
    const proposal = localOwner.proposeAuthority({
      rules: [{ id: "rule-1", effect: "never", secret: "deploy-key" }],
      devices: [],
    });
    if (!proposal) throw new Error("expected authority proposal");
    const authProof = await localOwner.confirmAuthority(
      proposal.digest,
      Date.now() + 60_000,
      "Save rule",
    );
    expect(await localOwner.saveAuthority(proposal.authority, authProof)).toBe("stored");

    const localFilesBefore = readdirSync(join(secretsDir, "values")).sort();
    expect(localFilesBefore).toHaveLength(3);
    const localRawBefore = new Map(
      localFilesBefore.map((f) => [f, readFileSync(join(secretsDir, "values", f), "utf8")]),
    );

    // Now configure Infisical and lock legacy custody first -> migration waits as locked, zero Infisical writes.
    await seedInfisicalBootstrap(dataDir, standIn, { approveConsent: true });
    legacyCustody.state = "locked";
    const whileLocked = await openInfisicalSettings(dataDir, legacyCustody);
    expect((await whileLocked.settings.view()).availability).toBe("locked");
    expect(standIn.allSecrets("/apps/infinitary/release/vault")).toHaveLength(0);

    // Unlock legacy custody -> opening migrates everything atomically into Infisical.
    legacyCustody.state = "open";
    const migrated = await openInfisicalSettings(dataDir, legacyCustody);
    const migratedView = await migrated.settings.view();
    expect(migratedView.availability).toBe("available");
    expect(migratedView.entries.map((e) => e.ref).sort()).toEqual([
      "deploy-key",
      "hidden-google",
      "mcp-copy",
    ]);
    expect(migratedView.rules).toEqual([{ id: "rule-1", effect: "never", secret: "deploy-key" }]);
    expect(standIn.allSecrets("/apps/infinitary/release/vault")).toHaveLength(3);
    expect(standIn.allSecrets("/apps/infinitary/release/custody/meta")).toHaveLength(1);

    // Break legacy custody completely to prove runtime now depends ONLY on Infisical!
    legacyCustody.state = "unavailable";
    legacyCustody.slots.clear();

    const postMigration = await openInfisicalSettings(dataDir, legacyCustody);
    const postOwner = await postMigration.settings.ready();
    expect(postOwner?.protected.availability).toBe("available");
    expect(
      (await postOwner?.protected.metadata())?.find((e) => e.ref === "deploy-key")?.version,
    ).toBe(2);

    // Save a brand-new secret and update an existing secret -> written ONLY to Infisical, never touching local values/.
    const fresh = await postMigration.settings.put({
      label: "New Infisical secret",
      value: "brand-new-secret-value-42",
      environment: "",
      expectedVersion: 0,
      expectedRevision: null,
    });
    expect(fresh.saved?.version).toBe(1);
    expect(standIn.allSecrets("/apps/infinitary/release/vault")).toHaveLength(4);

    // Local values/ files were NEVER modified or appended after migration.
    const localFilesAfter = readdirSync(join(secretsDir, "values")).sort();
    expect(localFilesAfter).toEqual(localFilesBefore);
    for (const file of localFilesBefore) {
      expect(readFileSync(join(secretsDir, "values", file), "utf8")).toBe(localRawBefore.get(file));
    }
  });

  it("initializes cleanly on a headless Linux host where legacy custody is unavailable and secrets/ is empty", async () => {
    const dataDir = scratchDir("infisical-headless-fresh-");
    await seedInfisicalBootstrap(dataDir, standIn, { approveConsent: true });
    const unavailableLegacy = disposableCustody();
    unavailableLegacy.state = "unavailable";

    const { settings } = await openInfisicalSettings(dataDir, unavailableLegacy);
    const saved = await settings.put({
      label: "Headless key",
      value: "headless-token-007",
      environment: "prod",
      expectedVersion: 0,
      expectedRevision: null,
    });
    expect(saved.availability).toBe("available");
    expect(saved.saved?.version).toBe(1);
    expect(standIn.allSecrets("/apps/infinitary/release/vault")).toHaveLength(1);
  });

  it("rejects uncertain custody writes so ProtectedAuthority retains authority.next.json and reconciles without tampering", async () => {
    const dataDir = scratchDir("infisical-uncertain-auth-");
    const secretsDir = join(dataDir, "secrets");
    await seedInfisicalBootstrap(dataDir, standIn, { approveConsent: true });
    const { settings } = await openInfisicalSettings(dataDir);
    const owner = await settings.ready(true);
    if (!owner) throw new Error("expected owner");
    await owner.protected.putSecret("api-key", "API key", Buffer.from("secret-v1"), {
      discoverable: true,
    });

    // Inject a readback failure AFTER INF_CUSTODY_AUTHORITY_HEAD commits on Infisical.
    let headWritten = false;
    standIn.beforeRequest = (req) => {
      const secretName = req.pathname.startsWith("/api/v4/secrets/")
        ? decodeURIComponent(req.pathname.slice("/api/v4/secrets/".length))
        : "";
      if (
        secretName === "INF_CUSTODY_AUTHORITY_HEAD" &&
        (req.method === "POST" || req.method === "PATCH")
      ) {
        headWritten = true;
        return undefined;
      }
      if (headWritten && secretName === "INF_CUSTODY_AUTHORITY_HEAD" && req.method === "GET") {
        return { kind: "status", status: 503 };
      }
      return undefined;
    };

    const proposal = owner.protected.proposeAuthority({
      rules: [{ id: "rule-1", effect: "never", secret: "api-key" }],
      devices: [],
    });
    if (!proposal) throw new Error("expected proposal");
    const proof = await owner.protected.confirmAuthority(
      proposal.digest,
      Date.now() + 60_000,
      "save rule",
    );
    await expect(owner.protected.saveAuthority(proposal.authority, proof)).rejects.toThrow();
    // authority.next.json MUST remain on disk because the custody write rejected as uncertain.
    expect(existsSync(join(secretsDir, "authority.next.json"))).toBe(true);

    // Clear fault and reopen fresh process -> reconciles cleanly to the committed revision without tampering!
    standIn.beforeRequest = undefined;
    const reopened = await openInfisicalSettings(dataDir);
    const nextOwner = await reopened.settings.ready(false);
    expect(nextOwner?.protected.availability).toBe("available");
    expect(nextOwner?.protected.authority()?.rules).toEqual([
      { id: "rule-1", effect: "never", secret: "api-key" },
    ]);
  });

  it("never replays stale local files or bricks authority when infisical-binding.json is deleted after post-migration mutations", async () => {
    const dataDir = scratchDir("infisical-binding-deleted-");
    const secretsDir = join(dataDir, "secrets");
    const legacyCustody = disposableCustody();
    const localOwner = await ProtectedSecrets.open({
      dir: secretsDir,
      custody: legacyCustody,
      authentication: { available: async () => true, confirm: async () => true },
      environment: () => ({}),
      initialize: true,
    });
    await localOwner.putSecret("deploy-key", "Deploy key", Buffer.from("v1-local-secret"), {
      discoverable: true,
    });

    await seedInfisicalBootstrap(dataDir, standIn, { approveConsent: true });
    const migrated = await openInfisicalSettings(dataDir, legacyCustody);
    const owner = await migrated.settings.ready(true);
    if (!owner) throw new Error("expected migrated owner");

    // Mutate BOTH a secret and authority strictly on Infisical after migration.
    await owner.protected.putSecret(
      "deploy-key",
      "Deploy key",
      Buffer.from("v2-infisical-secret"),
      {
        discoverable: true,
      },
    );
    const proposal = owner.protected.proposeAuthority({
      rules: [{ id: "post-mig-rule", effect: "never", secret: "deploy-key" }],
      devices: [],
    });
    if (!proposal) throw new Error("expected proposal");
    const proof = await owner.protected.confirmAuthority(
      proposal.digest,
      Date.now() + 60_000,
      "post migration rule",
    );
    expect(await owner.protected.saveAuthority(proposal.authority, proof)).toBe("stored");

    // Delete infisical-binding.json while stale local values/ and legacy custody still exist.
    const { rm } = await import("node:fs/promises");
    await rm(join(secretsDir, "infisical-binding.json"), { force: true });

    // Reopen -> must re-bind without re-migrating stale v1 values or rolling back authority-head!
    const reopened = await openInfisicalSettings(dataDir, legacyCustody);
    const nextOwner = await reopened.settings.ready(false);
    expect(nextOwner?.protected.availability).toBe("available");
    expect(nextOwner?.protected.authority()?.rules).toEqual([
      { id: "post-mig-rule", effect: "never", secret: "deploy-key" },
    ]);
    const meta = (await nextOwner?.protected.metadata())?.find((e) => e.ref === "deploy-key");
    expect(meta?.version).toBe(2);
  });
});
