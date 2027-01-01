import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InfisicalStandIn } from "../../../../tests/helpers/infisicalStandIn";
import { InfisicalClient } from "./client";

// Intent: Infisical REST v4 client authenticates via Universal Auth,
// renews safely on concurrent 401s, disables secret reference expansion,
// tolerates null comments, distinguishes unavailable vs uncertain writes,
// refuses redirects and traversal keys, and never leaks credentials in errors.

describe("InfisicalClient", () => {
  let standIn: InfisicalStandIn;

  beforeEach(async () => {
    standIn = new InfisicalStandIn();
    await standIn.start();
  });

  afterEach(async () => {
    await standIn.close();
  });

  function makeClient() {
    return new InfisicalClient({
      apiUrl: standIn.apiUrl,
      projectId: standIn.projectId,
      environment: standIn.environment,
      loadCredentials: async () => ({
        clientId: standIn.clientId,
        clientSecret: Buffer.from(standIn.clientSecret, "utf8"),
      }),
    });
  }

  it("authenticates once, reuses bearer token, supports CRUD with expandSecretReferences=false and null comments, and handles concurrent 401 refresh safely", async () => {
    const client = makeClient();
    const path = "/apps/infinitary/release/vault";
    const rawValue = "  literal-${SHOULD_NOT_EXPAND}\nsecond-line  ";

    expect(await client.getSecret(path, "INF_V1_TEST")).toEqual({ kind: "absent" });
    expect(standIn.loginCount).toBe(1);

    // Create secret with no comment -> Infisical v4 returns secretComment: null.
    expect(await client.upsertSecret(path, "INF_V1_NOCOMMENT", rawValue)).toBe("stored");
    const noComment = await client.getSecret(path, "INF_V1_NOCOMMENT");
    expect(noComment).toEqual({
      kind: "value",
      secret: expect.objectContaining({
        secretKey: "INF_V1_NOCOMMENT",
        secretValue: rawValue,
        secretComment: null,
      }),
    });

    // Create secret with comment via upsertSecret (PATCH 404 -> POST).
    expect(
      await client.upsertSecret(path, "INF_V1_TEST", rawValue, { comment: "non-secret-meta" }),
    ).toBe("stored");
    expect(standIn.loginCount).toBe(1);

    const got = await client.getSecret(path, "INF_V1_TEST");
    expect(got).toEqual({
      kind: "value",
      secret: expect.objectContaining({
        secretKey: "INF_V1_TEST",
        secretValue: rawValue,
        secretComment: "non-secret-meta",
      }),
    });

    // Verify exact v4 OpenAPI query parameters on single-secret GET requests.
    const singleGetReqs = standIn.requests.filter(
      (r) => r.method === "GET" && r.pathname.startsWith("/api/v4/secrets/"),
    );
    expect(singleGetReqs.length).toBeGreaterThan(0);
    for (const req of singleGetReqs) {
      expect(req.query).toEqual({
        projectId: standIn.projectId,
        environment: standIn.environment,
        secretPath: path,
        type: "shared",
        includeImports: "false",
        viewSecretValue: "true",
        expandSecretReferences: "false",
      });
    }

    // Update existing secret via upsertSecret (PATCH 200).
    expect(await client.upsertSecret(path, "INF_V1_TEST", "updated-payload")).toBe("stored");
    const listed = await client.listSecrets(path);
    expect(listed.kind).toBe("ok");
    if (listed.kind === "ok") {
      expect(listed.secrets).toHaveLength(2);
      expect(listed.secrets.find((s) => s.secretKey === "INF_V1_TEST")?.secretValue).toBe(
        "updated-payload",
      );
      expect(listed.secrets.every((s) => s.secretValueHidden === false)).toBe(true);
    }

    // Verify exact v4 OpenAPI query parameters on listSecrets (no `type`, sends `includePersonalOverrides=false`).
    const listReqs = standIn.requests.filter(
      (r) => r.method === "GET" && r.pathname === "/api/v4/secrets",
    );
    expect(listReqs.length).toBeGreaterThan(0);
    for (const req of listReqs) {
      expect(req.query).toEqual({
        projectId: standIn.projectId,
        environment: standIn.environment,
        secretPath: path,
        includePersonalOverrides: "false",
        includeImports: "false",
        recursive: "false",
        viewSecretValue: "true",
        expandSecretReferences: "false",
      });
      expect(req.query.type).toBeUndefined();
    }

    // Expire token server-side and fire concurrent requests -> client re-authenticates once without wiping the fresh token.
    standIn.expireAllTokens();
    const [a, b, c] = await Promise.all([
      client.getSecret(path, "INF_V1_TEST"),
      client.getSecret(path, "INF_V1_NOCOMMENT"),
      client.listSecrets(path),
    ]);
    expect(a.kind).toBe("value");
    expect(b.kind).toBe("value");
    expect(c.kind).toBe("ok");
    expect(standIn.loginCount).toBe(2);

    // Delete returns removed, then absent on second delete.
    expect(await client.deleteSecret(path, "INF_V1_TEST")).toBe("removed");
    expect(await client.deleteSecret(path, "INF_V1_TEST")).toBe("absent");
  });

  it("distinguishes definite pre-mutation refusals from uncertain post-dispatch write failures and rejects traversal keys/paths", async () => {
    const client = makeClient();
    const path = "/apps/infinitary/release/custody";

    // Traversal names and paths refuse without hitting network.
    expect(await client.getSecret(path, "..")).toEqual({ kind: "unavailable" });
    expect(await client.getSecret(path, ".")).toEqual({ kind: "unavailable" });
    expect(await client.upsertSecret(path, "..", "val")).toBe("unavailable");
    expect(await client.listSecrets("/apps/../other")).toEqual({ kind: "unavailable" });
    expect(standIn.loginCount).toBe(0);

    // 403 refusal is definitely unavailable; 503 / drop / redirect / malformed JSON during upsert are uncertain.
    standIn.beforeRequest = (req) =>
      req.pathname.startsWith("/api/v4/secrets") ? { kind: "status", status: 403 } : undefined;
    expect(await client.upsertSecret(path, "INF_CUSTODY_ROOT", "val")).toBe("unavailable");

    standIn.beforeRequest = (req) =>
      req.pathname.startsWith("/api/v4/secrets")
        ? { kind: "redirect", location: "https://evil.example/steal" }
        : undefined;
    expect(await client.getSecret(path, "INF_CUSTODY_ROOT")).toEqual({ kind: "unavailable" });
    expect(await client.upsertSecret(path, "INF_CUSTODY_ROOT", "val")).toBe("uncertain");

    standIn.beforeRequest = (req) =>
      req.pathname.startsWith("/api/v4/secrets") ? { kind: "status", status: 503 } : undefined;
    expect(await client.getSecret(path, "INF_CUSTODY_ROOT")).toEqual({ kind: "unavailable" });
    expect(await client.listSecrets(path)).toEqual({ kind: "unavailable" });
    expect(await client.upsertSecret(path, "INF_CUSTODY_ROOT", "val")).toBe("uncertain");
    expect(await client.deleteSecret(path, "INF_CUSTODY_ROOT")).toBe("unavailable");

    standIn.beforeRequest = (req) =>
      req.pathname.startsWith("/api/v4/secrets") ? { kind: "malformed-json" } : undefined;
    expect(await client.getSecret(path, "INF_CUSTODY_ROOT")).toEqual({ kind: "unavailable" });
    expect(await client.upsertSecret(path, "INF_CUSTODY_ROOT", "val")).toBe("uncertain");

    standIn.beforeRequest = (req) =>
      req.pathname.startsWith("/api/v4/secrets") ? { kind: "drop" } : undefined;
    expect(await client.getSecret(path, "INF_CUSTODY_ROOT")).toEqual({ kind: "unavailable" });
    expect(await client.upsertSecret(path, "INF_CUSTODY_ROOT", "val")).toBe("uncertain");
  });

  it("refuses responses whose returned workspace or projectId does not match the bound projectId", async () => {
    const path = "/apps/infinitary/release/vault";
    const client = makeClient();
    expect(await client.upsertSecret(path, "INF_V1_SCOPE", "scoped-val")).toBe("stored");

    const makeScopedOverrideClient = (field: "workspace" | "projectId") =>
      new InfisicalClient({
        apiUrl: standIn.apiUrl,
        projectId: standIn.projectId,
        environment: standIn.environment,
        loadCredentials: async () => ({
          clientId: standIn.clientId,
          clientSecret: Buffer.from(standIn.clientSecret, "utf8"),
        }),
        fetch: async (input, init) => {
          const response = await fetch(input, init);
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (!url.includes("/v4/secrets") || !response.ok) return response;
          const body = (await response.json()) as {
            secret?: Record<string, unknown>;
            secrets?: Array<Record<string, unknown>>;
          };
          if (body.secret) body.secret[field] = "00000000-0000-4000-8000-999999999999";
          if (body.secrets) {
            for (const item of body.secrets) {
              item[field] = "00000000-0000-4000-8000-999999999999";
            }
          }
          return new Response(JSON.stringify(body), {
            status: response.status,
            headers: { "content-type": "application/json" },
          });
        },
      });

    for (const field of ["workspace", "projectId"] as const) {
      const badClient = makeScopedOverrideClient(field);
      expect(await badClient.getSecret(path, "INF_V1_SCOPE"), field).toEqual({
        kind: "unavailable",
      });
      expect(await badClient.listSecrets(path), field).toEqual({ kind: "unavailable" });
      expect(await badClient.deleteSecret(path, "INF_V1_SCOPE"), field).toBe("unavailable");
      // Stand-in deleted on the first call; re-seed so the second field checks a live 200 response too.
      standIn.putStored(path, "INF_V1_SCOPE", "scoped-val");
    }
  });

  it("refuses DELETE 200 approval/malformed/mismatched responses while accepting confirmed secret or 204", async () => {
    const path = "/apps/infinitary/release/vault";
    const client = makeClient();
    expect(await client.upsertSecret(path, "INF_V1_PROTECTED", "protected-val")).toBe("stored");

    // Protection policy returning HTTP 200 { approval } must fail closed as unavailable, not removed.
    standIn.beforeRequest = (req) =>
      req.method === "DELETE" ? { kind: "delete-approval", approvalId: "apr-42" } : undefined;
    expect(await client.deleteSecret(path, "INF_V1_PROTECTED")).toBe("unavailable");
    expect(standIn.getStored(path, "INF_V1_PROTECTED")?.secretValue).toBe("protected-val");

    // Malformed HTTP 200 body on DELETE fails closed as unavailable.
    standIn.beforeRequest = (req) =>
      req.method === "DELETE" ? { kind: "status", status: 200, body: { ok: true } } : undefined;
    expect(await client.deleteSecret(path, "INF_V1_PROTECTED")).toBe("unavailable");

    // HTTP 200 returning a different secretKey fails closed as unavailable.
    standIn.beforeRequest = (req) =>
      req.method === "DELETE"
        ? {
            kind: "status",
            status: 200,
            body: {
              secret: {
                secretKey: "OTHER_KEY",
                secretValue: "protected-val",
                secretValueHidden: false,
                workspace: standIn.projectId,
                environment: standIn.environment,
                secretPath: path,
              },
            },
          }
        : undefined;
    expect(await client.deleteSecret(path, "INF_V1_PROTECTED")).toBe("unavailable");

    // HTTP 204 (empty body) still counts as removed.
    const client204 = new InfisicalClient({
      apiUrl: standIn.apiUrl,
      projectId: standIn.projectId,
      environment: standIn.environment,
      loadCredentials: async () => ({
        clientId: standIn.clientId,
        clientSecret: Buffer.from(standIn.clientSecret, "utf8"),
      }),
      fetch: async (input, init) => {
        if (init?.method === "DELETE") return new Response(null, { status: 204 });
        return fetch(input, init);
      },
    });
    standIn.beforeRequest = undefined;
    expect(await client204.deleteSecret(path, "INF_V1_PROTECTED")).toBe("removed");

    // Confirmed HTTP 200 { secret } matching key and scope removes normally.
    expect(await client.deleteSecret(path, "INF_V1_PROTECTED")).toBe("removed");
    expect(standIn.getStored(path, "INF_V1_PROTECTED")).toBeUndefined();
  });

  it("fails closed on secretValueHidden=true across getSecret, listSecrets, upsertSecret, and deleteSecret", async () => {
    const path = "/apps/infinitary/release/vault";
    const client = makeClient();
    expect(await client.upsertSecret(path, "INF_V1_HIDDEN", "real-value")).toBe("stored");

    standIn.beforeRequest = (req) =>
      req.pathname.startsWith("/api/v4/secrets") ? { kind: "hide-secret-value" } : undefined;

    expect(await client.getSecret(path, "INF_V1_HIDDEN")).toEqual({ kind: "unavailable" });
    expect(await client.listSecrets(path)).toEqual({ kind: "unavailable" });
    expect(await client.upsertSecret(path, "INF_V1_HIDDEN", "updated")).toBe("uncertain");
    expect(await client.upsertSecret(path, "INF_V1_HIDDEN_NEW", "fresh")).toBe("uncertain");
    expect(await client.deleteSecret(path, "INF_V1_HIDDEN")).toBe("unavailable");
  });
});
