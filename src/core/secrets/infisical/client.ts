import { z } from "zod";
import type { InfisicalCredentials } from "./bootstrap";

/**
 * Minimal, fail-closed Infisical REST v4 client using Node's native `fetch`.
 * Authenticates via Universal Auth (`POST /v1/auth/universal-auth/login`),
 * disables redirects and secret reference expansion (`expandSecretReferences=false`),
 * validates every key/path segment, distinguishes definite pre-mutation refusals
 * from uncertain post-dispatch writes, and never leaks credentials in errors.
 */

const REQUEST_TIMEOUT_MS = 15_000;
const TOKEN_REFRESH_MARGIN_MS = 30_000;
const SECRET_NAME_RE = /^[A-Za-z0-9_.-]+$/;

const loginResponseSchema = z.object({
  accessToken: z.string().min(1),
  expiresIn: z.number().positive(),
  tokenType: z.string().optional(),
});

const secretItemSchema = z.object({
  secretKey: z.string().min(1),
  secretValue: z.string(),
  secretValueHidden: z.boolean().optional(),
  version: z.number().int().nonnegative().optional(),
  secretComment: z.string().nullable().optional(),
  secretPath: z.string().optional(),
  environment: z.string().optional(),
  workspace: z.string().optional(),
  projectId: z.string().optional(),
});

const singleSecretResponseSchema = z.object({
  secret: secretItemSchema,
});

const listSecretsResponseSchema = z.object({
  secrets: z.array(secretItemSchema),
});

export type InfisicalSecretItem = z.infer<typeof secretItemSchema>;

export type InfisicalSecretRead =
  | { kind: "value"; secret: InfisicalSecretItem }
  | { kind: "absent" }
  | { kind: "unavailable" };

export type InfisicalSecretList =
  | { kind: "ok"; secrets: InfisicalSecretItem[] }
  | { kind: "unavailable" };

/**
 * `"unavailable"` means the request did not reach or mutate the remote store
 * (invalid input, missing/rejected credentials, or a 4xx refusal).
 * `"uncertain"` means a mutating request was dispatched and its outcome could
 * not be confirmed (network error, timeout, 5xx, 3xx, or malformed 2xx reply).
 */
export type InfisicalSecretWrite = "stored" | "unavailable" | "uncertain";
export type InfisicalSecretDelete = "removed" | "absent" | "unavailable";

export type InfisicalClientOptions = {
  apiUrl: string;
  projectId: string;
  environment: string;
  loadCredentials: () => Promise<InfisicalCredentials | undefined>;
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
};

type CachedToken = {
  accessToken: string;
  expiresAt: number;
};

type AuthorizedFetchOutcome =
  | { kind: "no-auth" }
  | { kind: "transport-error" }
  | { kind: "response"; status: number; json: unknown };

function isValidSecretName(name: string): boolean {
  return name.length > 0 && name !== "." && name !== ".." && SECRET_NAME_RE.test(name);
}

function isValidSecretPath(secretPath: string): boolean {
  if (!secretPath.startsWith("/") || secretPath.includes("\\") || secretPath.includes("\0")) {
    return false;
  }
  const segments = secretPath.split("/").filter((part) => part.length > 0);
  return !segments.some((part) => part === "." || part === "..");
}

function normalizePathForCompare(secretPath: string): string {
  return secretPath.length > 1 && secretPath.endsWith("/") ? secretPath.slice(0, -1) : secretPath;
}

export class InfisicalClient {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private token: CachedToken | undefined;
  private authenticating: Promise<CachedToken | undefined> | undefined;

  constructor(private readonly options: InfisicalClientOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  private itemMatchesScope(item: InfisicalSecretItem, secretPath: string): boolean {
    if (item.secretValueHidden === true) return false;
    if (item.workspace !== undefined && item.workspace !== this.options.projectId) return false;
    if (item.projectId !== undefined && item.projectId !== this.options.projectId) return false;
    if (item.environment !== undefined && item.environment !== this.options.environment) {
      return false;
    }
    if (
      item.secretPath !== undefined &&
      normalizePathForCompare(item.secretPath) !== normalizePathForCompare(secretPath)
    ) {
      return false;
    }
    return true;
  }

  private parseScopedSecret(
    json: unknown,
    secretPath: string,
    secretName: string,
  ): InfisicalSecretItem | undefined {
    const parsed = singleSecretResponseSchema.safeParse(json);
    if (!parsed.success) return undefined;
    if (parsed.data.secret.secretKey !== secretName) return undefined;
    if (!this.itemMatchesScope(parsed.data.secret, secretPath)) return undefined;
    return parsed.data.secret;
  }

  async listSecrets(secretPath: string): Promise<InfisicalSecretList> {
    if (!isValidSecretPath(secretPath)) return { kind: "unavailable" };
    const query = new URLSearchParams({
      projectId: this.options.projectId,
      environment: this.options.environment,
      secretPath,
      includePersonalOverrides: "false",
      includeImports: "false",
      recursive: "false",
      viewSecretValue: "true",
      expandSecretReferences: "false",
    });
    const outcome = await this.authorizedFetch(`${this.options.apiUrl}/v4/secrets?${query}`, {
      method: "GET",
    });
    if (outcome.kind !== "response" || outcome.status !== 200) return { kind: "unavailable" };
    const parsed = listSecretsResponseSchema.safeParse(outcome.json);
    if (!parsed.success) return { kind: "unavailable" };
    if (parsed.data.secrets.some((item) => !this.itemMatchesScope(item, secretPath))) {
      return { kind: "unavailable" };
    }
    return { kind: "ok", secrets: parsed.data.secrets };
  }

  async getSecret(secretPath: string, secretName: string): Promise<InfisicalSecretRead> {
    if (!isValidSecretPath(secretPath) || !isValidSecretName(secretName)) {
      return { kind: "unavailable" };
    }
    const query = new URLSearchParams({
      projectId: this.options.projectId,
      environment: this.options.environment,
      secretPath,
      type: "shared",
      includeImports: "false",
      viewSecretValue: "true",
      expandSecretReferences: "false",
    });
    const url = `${this.options.apiUrl}/v4/secrets/${encodeURIComponent(secretName)}?${query}`;
    const outcome = await this.authorizedFetch(url, { method: "GET" });
    if (outcome.kind !== "response") return { kind: "unavailable" };
    if (outcome.status === 404) return { kind: "absent" };
    if (outcome.status !== 200) return { kind: "unavailable" };
    const secret = this.parseScopedSecret(outcome.json, secretPath, secretName);
    if (!secret) return { kind: "unavailable" };
    return { kind: "value", secret };
  }

  async upsertSecret(
    secretPath: string,
    secretName: string,
    secretValue: string,
    options: { comment?: string } = {},
  ): Promise<InfisicalSecretWrite> {
    if (!isValidSecretPath(secretPath) || !isValidSecretName(secretName)) return "unavailable";
    const url = `${this.options.apiUrl}/v4/secrets/${encodeURIComponent(secretName)}`;
    const payload: Record<string, unknown> = {
      projectId: this.options.projectId,
      environment: this.options.environment,
      secretPath,
      secretValue,
      type: "shared",
      ...(options.comment !== undefined ? { secretComment: options.comment } : {}),
    };
    const body = JSON.stringify(payload);
    const patched = await this.authorizedFetch(url, { method: "PATCH", body });
    if (patched.kind === "no-auth") return "unavailable";
    if (patched.kind === "transport-error") return "uncertain";
    if (patched.status === 200) {
      return this.parseScopedSecret(patched.json, secretPath, secretName) ? "stored" : "uncertain";
    }
    if (patched.status >= 500) return "uncertain";
    if (patched.status !== 404) return "unavailable";

    const created = await this.authorizedFetch(url, { method: "POST", body });
    if (created.kind === "no-auth") return "unavailable";
    if (created.kind === "transport-error") return "uncertain";
    if (created.status === 200 || created.status === 201) {
      return this.parseScopedSecret(created.json, secretPath, secretName) ? "stored" : "uncertain";
    }
    // Handle a concurrent creator racing between PATCH 404 and POST.
    if (created.status === 400 || created.status === 409) {
      const retried = await this.authorizedFetch(url, { method: "PATCH", body });
      if (retried.kind === "no-auth") return "unavailable";
      if (retried.kind === "transport-error") return "uncertain";
      if (retried.status === 200) {
        return this.parseScopedSecret(retried.json, secretPath, secretName)
          ? "stored"
          : "uncertain";
      }
      return retried.status >= 500 ? "uncertain" : "unavailable";
    }
    return created.status >= 500 ? "uncertain" : "unavailable";
  }

  async deleteSecret(secretPath: string, secretName: string): Promise<InfisicalSecretDelete> {
    if (!isValidSecretPath(secretPath) || !isValidSecretName(secretName)) return "unavailable";
    const url = `${this.options.apiUrl}/v4/secrets/${encodeURIComponent(secretName)}`;
    const body = JSON.stringify({
      projectId: this.options.projectId,
      environment: this.options.environment,
      secretPath,
      type: "shared",
    });
    const outcome = await this.authorizedFetch(url, { method: "DELETE", body });
    if (outcome.kind !== "response") return "unavailable";
    if (outcome.status === 404) return "absent";
    if (outcome.status === 204) return "removed";
    if (outcome.status === 200) {
      // HTTP 200 returns `{ approval }` when a protection policy intercepts deletion;
      // treat only a confirmed `{ secret }` matching this key and scope as removed.
      return this.parseScopedSecret(outcome.json, secretPath, secretName)
        ? "removed"
        : "unavailable";
    }
    return "unavailable";
  }

  private async ensureToken(failedToken?: string): Promise<CachedToken | undefined> {
    const now = this.now();
    // Only invalidate the cached token if it is still the exact token rejected by a 401;
    // a concurrent caller may already have refreshed a newer token.
    if (failedToken !== undefined && this.token?.accessToken === failedToken) {
      this.token = undefined;
    }
    if (this.token && this.token.expiresAt - now > TOKEN_REFRESH_MARGIN_MS) {
      return this.token;
    }
    if (this.authenticating) return this.authenticating;
    const run = this.login();
    this.authenticating = run;
    try {
      const fresh = await run;
      if (fresh) this.token = fresh;
      return fresh;
    } finally {
      if (this.authenticating === run) this.authenticating = undefined;
    }
  }

  private async login(): Promise<CachedToken | undefined> {
    const creds = await this.options.loadCredentials().catch(() => undefined);
    if (!creds) return undefined;
    let body = "";
    try {
      body = JSON.stringify({
        clientId: creds.clientId,
        clientSecret: creds.clientSecret.toString("utf8"),
      });
    } finally {
      creds.clientSecret.fill(0);
    }
    const response = await this.rawFetch(`${this.options.apiUrl}/v1/auth/universal-auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    if (!response || response.status !== 200) return undefined;
    const parsed = loginResponseSchema.safeParse(response.json);
    if (!parsed.success) return undefined;
    return {
      accessToken: parsed.data.accessToken,
      expiresAt: this.now() + parsed.data.expiresIn * 1000,
    };
  }

  private sendWithToken(
    url: string,
    init: { method: string; body?: string },
    accessToken: string,
  ): Promise<{ status: number; json: unknown } | undefined> {
    return this.rawFetch(url, {
      method: init.method,
      headers: {
        // i18n-exempt: HTTP Authorization header scheme.
        Authorization: `Bearer ${accessToken}`,
        ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(init.body !== undefined ? { body: init.body } : {}),
    });
  }

  private async authorizedFetch(
    url: string,
    init: { method: string; body?: string },
  ): Promise<AuthorizedFetchOutcome> {
    const firstToken = await this.ensureToken();
    if (!firstToken) return { kind: "no-auth" };
    const first = await this.sendWithToken(url, init, firstToken.accessToken);
    if (!first) return { kind: "transport-error" };
    if (first.status !== 401) return { kind: "response", ...first };

    // Token may have expired or been rotated: re-authenticate once and retry.
    const nextToken = await this.ensureToken(firstToken.accessToken);
    if (!nextToken) return { kind: "no-auth" };
    const retry = await this.sendWithToken(url, init, nextToken.accessToken);
    if (!retry) return { kind: "transport-error" };
    return { kind: "response", ...retry };
  }

  private async rawFetch(
    url: string,
    init: { method: string; headers: Record<string, string>; body?: string },
  ): Promise<{ status: number; json: unknown } | undefined> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();
    try {
      const res = await this.fetchImpl(url, {
        method: init.method,
        headers: init.headers,
        ...(init.body !== undefined ? { body: init.body } : {}),
        redirect: "manual",
        signal: controller.signal,
      });
      // Refuse every redirect so bearer tokens and payloads never cross hosts.
      if (res.status >= 300 && res.status < 400) return undefined;
      if (res.status === 204) return { status: 204, json: undefined };
      const text = await res.text();
      if (text.length === 0) return { status: res.status, json: undefined };
      try {
        return { status: res.status, json: JSON.parse(text) as unknown };
      } catch {
        // A 2xx with malformed JSON fails closed as an unconfirmed transport error.
        return res.status >= 200 && res.status < 300
          ? undefined
          : { status: res.status, json: undefined };
      }
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }
}
