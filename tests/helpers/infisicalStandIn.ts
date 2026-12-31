import { chmod, mkdir, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

export type StandInSecret = {
  id: string;
  workspace: string;
  environment: string;
  version: number;
  type: "shared" | "personal";
  secretKey: string;
  secretValue: string;
  secretValueHidden: boolean;
  secretComment: string | null;
  secretPath: string;
  secretMetadata: Array<{ key: string; value: string; isEncrypted?: boolean }>;
  createdAt: string;
  updatedAt: string;
};

export type StandInRequest = {
  method: string;
  pathname: string;
  query: Record<string, string>;
  body: Record<string, unknown> | undefined;
  authorization: string | undefined;
};

export type StandInFault =
  | { kind: "status"; status: number; body?: unknown }
  | { kind: "redirect"; location: string }
  | { kind: "drop" }
  | { kind: "malformed-json" }
  | { kind: "override-value"; secretValue: string }
  | { kind: "delete-approval"; approvalId?: string }
  | { kind: "hide-secret-value" };

export type InfisicalStandInOptions = {
  projectId?: string;
  environment?: string;
  clientId?: string;
  clientSecret?: string;
  tokenTtlSeconds?: number;
};

/**
 * Real local HTTP server implementing Infisical v0.159.25's Universal Auth
 * (`/api/v1/auth/universal-auth/login`) and v4 Secrets REST API (`/api/v4/secrets`)
 * for deterministic integration tests and formal verification checks.
 */
export class InfisicalStandIn {
  readonly projectId: string;
  readonly environment: string;
  readonly clientId: string;
  readonly clientSecret: string;
  tokenTtlSeconds: number;

  private server: Server | undefined;
  private port = 0;
  private nextId = 1;
  private tokenSeq = 0;
  private activeTokens = new Set<string>();
  private readonly secrets = new Map<string, StandInSecret>();

  readonly requests: StandInRequest[] = [];
  loginCount = 0;
  beforeRequest?: (request: StandInRequest) => StandInFault | undefined;

  constructor(options: InfisicalStandInOptions = {}) {
    this.projectId = options.projectId ?? "00000000-0000-4000-8000-000000000002";
    this.environment = options.environment ?? "prod";
    this.clientId = options.clientId ?? "00000000-0000-4000-8000-000000000004";
    this.clientSecret = options.clientSecret ?? "invented-infisical-client-secret-for-tests-only";
    this.tokenTtlSeconds = options.tokenTtlSeconds ?? 3600;
  }

  get apiUrl(): string {
    if (!this.port) throw new Error("Stand-in server has not started.");
    return `http://127.0.0.1:${this.port}/api`;
  }

  async start(): Promise<void> {
    if (this.server) return;
    this.server = createServer((req, res) => {
      void this.handle(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      this.server?.once("error", reject);
      this.server?.listen(0, "127.0.0.1", () => {
        const address = this.server?.address() as AddressInfo | null;
        this.port = address?.port ?? 0;
        resolve();
      });
    });
  }

  async close(): Promise<void> {
    if (!this.server) return;
    const server = this.server;
    this.server = undefined;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  expireAllTokens(): void {
    this.activeTokens.clear();
  }

  allSecrets(secretPath?: string): StandInSecret[] {
    const all = [...this.secrets.values()];
    return secretPath === undefined ? all : all.filter((item) => item.secretPath === secretPath);
  }

  getStored(secretPath: string, secretKey: string): StandInSecret | undefined {
    return this.secrets.get(this.mapKey(this.projectId, this.environment, secretPath, secretKey));
  }

  putStored(
    secretPath: string,
    secretKey: string,
    secretValue: string,
    comment = "",
  ): StandInSecret {
    const now = new Date().toISOString();
    const key = this.mapKey(this.projectId, this.environment, secretPath, secretKey);
    const existing = this.secrets.get(key);
    const record: StandInSecret = {
      id: existing?.id ?? `sec-${this.nextId++}`,
      workspace: this.projectId,
      environment: this.environment,
      version: (existing?.version ?? 0) + 1,
      type: "shared",
      secretKey,
      secretValue,
      secretValueHidden: false,
      secretComment: comment,
      secretPath,
      secretMetadata: [],
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.secrets.set(key, record);
    return record;
  }

  clearAllSecrets(): void {
    this.secrets.clear();
  }

  private mapKey(projectId: string, environment: string, secretPath: string, secretKey: string) {
    return `${projectId}\0${environment}\0${secretPath}\0${secretKey}`;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = parsedUrl.pathname;
    const query = Object.fromEntries(parsedUrl.searchParams.entries());
    const rawBody = await readBody(req);
    let body: Record<string, unknown> | undefined;
    if (rawBody.length > 0) {
      try {
        body = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        sendJson(res, 400, { statusCode: 400, message: "Invalid JSON body" });
        return;
      }
    }
    const record: StandInRequest = {
      method,
      pathname,
      query,
      body,
      authorization: req.headers.authorization,
    };
    this.requests.push(record);

    const fault = this.beforeRequest?.(record);
    if (fault) {
      if (fault.kind === "drop") {
        req.socket.destroy();
        return;
      }
      if (fault.kind === "redirect") {
        res.statusCode = 302;
        res.setHeader("Location", fault.location);
        res.end();
        return;
      }
      if (fault.kind === "malformed-json") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end("{not valid json");
        return;
      }
      if (fault.kind === "status") {
        sendJson(res, fault.status, fault.body ?? { statusCode: fault.status, message: "Fault" });
        return;
      }
    }

    if (method === "GET" && pathname === "/api/status") {
      sendJson(res, 200, { date: new Date().toISOString(), message: "Ok" });
      return;
    }

    if (method === "POST" && pathname === "/api/v1/auth/universal-auth/login") {
      this.loginCount += 1;
      if (body?.clientId !== this.clientId || body?.clientSecret !== this.clientSecret) {
        sendJson(res, 401, { statusCode: 401, message: "Invalid credentials" });
        return;
      }
      const token = `standin-token-${++this.tokenSeq}`;
      this.activeTokens.add(token);
      sendJson(res, 200, {
        accessToken: token,
        expiresIn: this.tokenTtlSeconds,
        accessTokenMaxTTL: this.tokenTtlSeconds,
        tokenType: "Bearer",
      });
      return;
    }

    // All /api/v4/secrets routes require a valid bearer token.
    const authHeader = req.headers.authorization ?? "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : "";
    if (!bearer || !this.activeTokens.has(bearer)) {
      sendJson(res, 401, { statusCode: 401, message: "Unauthorized" });
      return;
    }

    if (method === "GET" && pathname === "/api/v4/secrets") {
      if (query.type !== undefined) {
        sendJson(res, 400, { statusCode: 400, message: "Unrecognized query parameter: type" });
        return;
      }
      const projectId = query.projectId;
      const environment = query.environment;
      const secretPath = query.secretPath ?? "/";
      if (projectId !== this.projectId || environment !== this.environment) {
        sendJson(res, 403, { statusCode: 403, message: "Forbidden project or environment" });
        return;
      }
      const includePersonal = query.includePersonalOverrides !== "false";
      const matched = [...this.secrets.values()]
        .filter(
          (item) =>
            item.workspace === projectId &&
            item.environment === environment &&
            item.secretPath === secretPath &&
            (includePersonal || item.type === "shared"),
        )
        .map((item) => {
          if (fault?.kind === "hide-secret-value" || query.viewSecretValue !== "true") {
            return { ...item, secretValue: "", secretValueHidden: true };
          }
          const secretValue =
            query.expandSecretReferences === "false"
              ? item.secretValue
              : item.secretValue.replace(/\$\{[^}]+\}/g, "[EXPANDED]");
          return { ...item, secretValue, secretValueHidden: false };
        });
      sendJson(res, 200, { secrets: matched, imports: [] });
      return;
    }

    const prefix = "/api/v4/secrets/";
    if (pathname.startsWith(prefix)) {
      const secretName = decodeURIComponent(pathname.slice(prefix.length));
      if (!secretName || secretName.includes("/")) {
        sendJson(res, 400, { statusCode: 400, message: "Invalid secretName" });
        return;
      }
      if (method === "GET") {
        const projectId = query.projectId;
        const environment = query.environment;
        const secretPath = query.secretPath ?? "/";
        if (projectId !== this.projectId || environment !== this.environment) {
          sendJson(res, 403, { statusCode: 403, message: "Forbidden project or environment" });
          return;
        }
        const found = this.secrets.get(this.mapKey(projectId, environment, secretPath, secretName));
        if (!found) {
          sendJson(res, 404, { statusCode: 404, message: "Secret not found" });
          return;
        }
        const secret =
          fault?.kind === "hide-secret-value"
            ? { ...found, secretValue: "", secretValueHidden: true }
            : fault?.kind === "override-value"
              ? { ...found, secretValue: fault.secretValue, secretValueHidden: false }
              : query.viewSecretValue === "true"
                ? {
                    ...found,
                    secretValue:
                      query.expandSecretReferences === "false"
                        ? found.secretValue
                        : found.secretValue.replace(/\$\{[^}]+\}/g, "[EXPANDED]"),
                    secretValueHidden: false,
                  }
                : { ...found, secretValue: "", secretValueHidden: true };
        sendJson(res, 200, { secret });
        return;
      }
      if (method === "POST" || method === "PATCH" || method === "DELETE") {
        const projectId = typeof body?.projectId === "string" ? body.projectId : "";
        const environment = typeof body?.environment === "string" ? body.environment : "";
        const secretPath = typeof body?.secretPath === "string" ? body.secretPath : "/";
        if (projectId !== this.projectId || environment !== this.environment) {
          sendJson(res, 403, { statusCode: 403, message: "Forbidden project or environment" });
          return;
        }
        const key = this.mapKey(projectId, environment, secretPath, secretName);
        const existing = this.secrets.get(key);
        if (method === "POST") {
          if (existing) {
            sendJson(res, 400, { statusCode: 400, message: "Secret already exists" });
            return;
          }
          if (typeof body?.secretValue !== "string") {
            sendJson(res, 400, { statusCode: 400, message: "secretValue is required" });
            return;
          }
          const now = new Date().toISOString();
          const created: StandInSecret = {
            id: `sec-${this.nextId++}`,
            workspace: projectId,
            environment,
            version: 1,
            type: body?.type === "personal" ? "personal" : "shared",
            secretKey: secretName,
            secretValue: body.secretValue,
            secretValueHidden: false,
            secretComment: typeof body?.secretComment === "string" ? body.secretComment : null,
            secretPath,
            secretMetadata: Array.isArray(body?.secretMetadata)
              ? (body.secretMetadata as StandInSecret["secretMetadata"])
              : [],
            createdAt: now,
            updatedAt: now,
          };
          this.secrets.set(key, created);
          const reply =
            fault?.kind === "hide-secret-value"
              ? { ...created, secretValue: "", secretValueHidden: true }
              : created;
          sendJson(res, 200, { secret: reply });
          return;
        }
        if (method === "PATCH") {
          if (!existing) {
            sendJson(res, 404, { statusCode: 404, message: "Secret not found" });
            return;
          }
          if (typeof body?.secretValue !== "string") {
            sendJson(res, 400, { statusCode: 400, message: "secretValue is required" });
            return;
          }
          const updated: StandInSecret = {
            ...existing,
            version: existing.version + 1,
            secretValue: body.secretValue,
            secretValueHidden: false,
            ...(typeof body?.secretComment === "string"
              ? { secretComment: body.secretComment }
              : {}),
            ...(Array.isArray(body?.secretMetadata)
              ? { secretMetadata: body.secretMetadata as StandInSecret["secretMetadata"] }
              : {}),
            updatedAt: new Date().toISOString(),
          };
          this.secrets.set(key, updated);
          const reply =
            fault?.kind === "hide-secret-value"
              ? { ...updated, secretValue: "", secretValueHidden: true }
              : updated;
          sendJson(res, 200, { secret: reply });
          return;
        }
        if (!existing) {
          sendJson(res, 404, { statusCode: 404, message: "Secret not found" });
          return;
        }
        if (fault?.kind === "delete-approval") {
          sendJson(res, 200, {
            approval: {
              id: fault.approvalId ?? "apr-1",
              status: "open",
            },
          });
          return;
        }
        this.secrets.delete(key);
        const reply =
          fault?.kind === "hide-secret-value"
            ? { ...existing, secretValue: "", secretValueHidden: true }
            : existing;
        sendJson(res, 200, { secret: reply });
        return;
      }
    }

    sendJson(res, 404, { statusCode: 404, message: "Route not found" });
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(payload));
}

export async function seedInfisicalBootstrap(
  dataDir: string,
  standIn: Pick<
    InfisicalStandIn,
    "apiUrl" | "projectId" | "environment" | "clientId" | "clientSecret"
  >,
  overrides: {
    apiUrl?: string;
    transportMode?: string;
    consentGateRequired?: string | false;
    scr353GateRequired?: string | false;
    approveConsent?: boolean;
    consentOverrides?: Record<string, unknown>;
    secretFileMode?: number;
    omitSecretFile?: boolean;
    clientIdFileValue?: string;
    metaOverrides?: Record<string, unknown>;
  } = {},
): Promise<{
  bootstrapDir: string;
  metaPath: string;
  consentPath: string;
  credentialPath: string;
  clientIdPath: string;
}> {
  const bootstrapDir = join(dataDir, "secrets-bootstrap");
  await mkdir(bootstrapDir, { recursive: true, mode: 0o700 });
  await chmod(bootstrapDir, 0o700);

  const metaPath = join(bootstrapDir, "infinitary-runtime.meta.json");
  const consentPath = join(bootstrapDir, "infinitary-runtime.consent.json");
  const credentialPath = join(bootstrapDir, "infisical-client-secret");
  const clientIdPath = join(bootstrapDir, "infisical-client-id");

  const apiUrl = overrides.apiUrl ?? standIn.apiUrl;
  const defaultGateText =
    "Explicit disclosure of 0.0.0.0, :: unfiltered Universal Auth and operator consent are required before enabling runtime cutover.";
  const useLegacyGateField = overrides.scr353GateRequired !== undefined;
  const genericGateText =
    overrides.consentGateRequired !== undefined
      ? overrides.consentGateRequired === false
        ? undefined
        : overrides.consentGateRequired
      : useLegacyGateField
        ? undefined
        : defaultGateText;
  const legacyGateText =
    overrides.scr353GateRequired === false ? undefined : overrides.scr353GateRequired;
  const gateText = genericGateText ?? legacyGateText;

  const meta: Record<string, unknown> = {
    apiUrl,
    orgId: "00000000-0000-4000-8000-000000000001",
    projectId: standIn.projectId,
    projectSlug: "example-secrets",
    environment: standIn.environment,
    identityName: "infinitary-runtime",
    identityId: "00000000-0000-4000-8000-000000000003",
    orgRole: "no-access",
    projectRole: "member",
    deleteProtection: true,
    folders: {
      root: "/apps/infinitary",
      release: [
        "/apps/infinitary/release",
        "/apps/infinitary/release/custody",
        "/apps/infinitary/release/custody/meta",
        "/apps/infinitary/release/vault",
      ],
      dev: [
        "/apps/infinitary/dev",
        "/apps/infinitary/dev/custody",
        "/apps/infinitary/dev/custody/meta",
        "/apps/infinitary/dev/vault",
      ],
    },
    bootstrapBoundary: {
      mode: "systemd-user-load-credential",
      credentialName: "infisical-client-secret",
      credentialPath,
      clientIdPath,
    },
    transportMode: overrides.transportMode ?? "tailnet-http",
    clientId: standIn.clientId,
    ...(genericGateText !== undefined ? { consentGateRequired: genericGateText } : {}),
    ...(legacyGateText !== undefined ? { scr353GateRequired: legacyGateText } : {}),
    ...overrides.metaOverrides,
  };

  await writeFile(metaPath, JSON.stringify(meta, null, 2), { mode: 0o600 });
  await chmod(metaPath, 0o600);
  await writeFile(clientIdPath, overrides.clientIdFileValue ?? standIn.clientId, { mode: 0o600 });
  await chmod(clientIdPath, 0o600);

  if (!overrides.omitSecretFile) {
    await writeFile(credentialPath, standIn.clientSecret, {
      mode: overrides.secretFileMode ?? 0o600,
    });
    await chmod(credentialPath, overrides.secretFileMode ?? 0o600);
  }

  if (overrides.approveConsent && gateText !== undefined) {
    const consent = {
      format: "infinitary-infisical-consent/1",
      approved: true,
      identityId: "00000000-0000-4000-8000-000000000003",
      clientId: standIn.clientId,
      apiUrl,
      projectId: standIn.projectId,
      environment: standIn.environment,
      gateText,
      approvedAt: 1_700_000_000_000,
      ...overrides.consentOverrides,
    };
    await writeFile(consentPath, JSON.stringify(consent, null, 2), { mode: 0o600 });
    await chmod(consentPath, 0o600);
  }

  return { bootstrapDir, metaPath, consentPath, credentialPath, clientIdPath };
}
