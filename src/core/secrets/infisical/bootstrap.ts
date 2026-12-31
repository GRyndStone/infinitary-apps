import { constants, lstat, open } from "node:fs/promises";
import { dirname, isAbsolute, join, posix } from "node:path";
import type { BuildFlavor } from "@shared/userDataFolders";
import { z } from "zod";
import { hostPlatformProfile } from "../../platform";
import { canonical, writePrivateFile } from "../custody";

/**
 * Bootstrap configuration, transport policy, consent gate, credential loading,
 * and durable local binding for Infisical as an authoritative Secrets store.
 * Every validation fails closed so no misconfiguration, missing consent,
 * insecure credential permission, or binding drift can weaken custody or fall
 * back to local secret storage.
 */

export const INFISICAL_BOOTSTRAP_DIR = "secrets-bootstrap";
export const INFISICAL_META_FILE = "infinitary-runtime.meta.json";
export const INFISICAL_CONSENT_FILE = "infinitary-runtime.consent.json";
export const INFISICAL_BINDING_FILE = "infisical-binding.json";

const CREDENTIAL_NAME_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_API_PATH_RE = /^\/[A-Za-z0-9/_-]*$/;
const TRANSPORT_MODES = ["https", "tailnet-http"] as const;
const BOOTSTRAP_MODES = ["systemd-user-load-credential", "owner-only-file"] as const;

export type InfisicalTransportMode = (typeof TRANSPORT_MODES)[number];
export type InfisicalBootstrapMode = (typeof BOOTSTRAP_MODES)[number];

const bootstrapBoundarySchema = z.object({
  mode: z.enum(BOOTSTRAP_MODES),
  credentialName: z.string().min(1),
  credentialPath: z.string().min(1),
  clientIdPath: z.string().min(1).optional(),
});

const infisicalMetaSchema = z.object({
  apiUrl: z.string().min(1),
  orgId: z.string().min(1).optional(),
  projectId: z.string().min(1),
  projectSlug: z.string().min(1).optional(),
  environment: z.string().min(1),
  identityName: z.string().min(1).optional(),
  identityId: z.string().min(1).optional(),
  folders: z.object({
    root: z.string().min(1),
    release: z.array(z.string().min(1)).min(1),
    dev: z.array(z.string().min(1)).min(1),
  }),
  bootstrapBoundary: bootstrapBoundarySchema,
  transportMode: z.enum(TRANSPORT_MODES),
  clientId: z.string().min(1).optional(),
  consentGateRequired: z.union([z.string(), z.boolean()]).optional(),
  scr353GateRequired: z.union([z.string(), z.boolean()]).optional(),
});

const infisicalConsentSchema = z.strictObject({
  format: z.literal("infinitary-infisical-consent/1"),
  approved: z.literal(true),
  identityId: z.string().min(1).optional(),
  clientId: z.string().min(1),
  apiUrl: z.string().min(1),
  projectId: z.string().min(1),
  environment: z.string().min(1),
  gateText: z.string().min(1),
  approvedAt: z.number().finite(),
});

export const infisicalBindingSchema = z.strictObject({
  format: z.literal("infinitary-infisical-binding/1"),
  apiUrl: z.string().min(1),
  projectId: z.string().min(1),
  environment: z.string().min(1),
  flavor: z.enum(["release", "dev"]),
  custodyPath: z.string().min(1),
  custodyMetaPath: z.string().min(1),
  vaultPath: z.string().min(1),
  rootDigest: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  migratedFrom: z.enum(["local", "fresh", "existing-remote"]).optional(),
  boundAt: z.number().finite(),
});

export type InfisicalMeta = z.infer<typeof infisicalMetaSchema>;
export type InfisicalBoundary = z.infer<typeof bootstrapBoundarySchema>;
export type InfisicalConsent = z.infer<typeof infisicalConsentSchema>;
export type InfisicalBindingRecord = z.infer<typeof infisicalBindingSchema>;

export type InfisicalTargetBinding = {
  apiUrl: string;
  projectId: string;
  environment: string;
  flavor: BuildFlavor;
  custodyPath: string;
  custodyMetaPath: string;
  vaultPath: string;
};

export type InfisicalFailureReason =
  | "corrupt-meta"
  | "missing-meta-while-bound"
  | "invalid-transport"
  | "invalid-folders"
  | "consent-required"
  | "corrupt-binding"
  | "binding-mismatch";

export type InfisicalDiscovery =
  | { kind: "none" }
  | {
      kind: "configured";
      metaPath: string;
      binding: InfisicalTargetBinding;
      localBinding?: InfisicalBindingRecord;
      boundary: InfisicalBoundary;
      metaClientId?: string;
      expectedConsentClientId?: string;
    }
  | { kind: "failed-closed"; reason: InfisicalFailureReason };

export type InfisicalBindingRead =
  | { kind: "absent" }
  | { kind: "bound"; binding: InfisicalBindingRecord }
  | { kind: "corrupt" };

export type InfisicalCredentials = {
  clientId: string;
  clientSecret: Buffer;
};

function isStrictDecimalOctet(part: string): number | undefined {
  if (!/^(?:0|[1-9][0-9]{0,2})$/.test(part)) return undefined;
  const value = Number(part);
  return value >= 0 && value <= 255 ? value : undefined;
}

function isTailscaleIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map(isStrictDecimalOctet);
  if (octets.some((octet) => octet === undefined)) return false;
  const [a, b] = octets as [number, number, number, number];
  // RFC 6598 / Tailscale CGNAT range: 100.64.0.0/10 (100.64.0.0 - 100.127.255.255).
  return a === 100 && b >= 64 && b <= 127;
}

function isTailscaleIpv6(host: string): boolean {
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  // Tailscale ULA prefix: fd7a:115c:a1e0::/48.
  return /^fd7a:115c:a1e0(?::[0-9a-f]{0,4})+$/i.test(bare);
}

function isLoopbackHost(host: string): boolean {
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  return bare === "127.0.0.1" || bare === "::1" || bare === "localhost";
}

function hasNonCanonicalIpv4Host(rawHost: string): boolean {
  if (!rawHost || rawHost.startsWith("[")) return false;
  // Any all-numeric label sequence (octal 0144, hex 0x..., integer, or shorthand 127.1)
  // that is not four strict decimal octets must be rejected before WHATWG URL normalization.
  const labels = rawHost.split(".");
  const allNumericLike = labels.every((part) => /^(?:0[xX][0-9a-fA-F]+|[0-9]+)$/.test(part));
  if (!allNumericLike) return false;
  if (labels.length !== 4) return true;
  return labels.some((part) => isStrictDecimalOctet(part) === undefined);
}

function extractRawHost(rawUrl: string): string | undefined {
  const schemeEnd = rawUrl.indexOf("://");
  if (schemeEnd === -1) return undefined;
  const afterScheme = rawUrl.slice(schemeEnd + 3);
  const slash = afterScheme.indexOf("/");
  const authority = slash === -1 ? afterScheme : afterScheme.slice(0, slash);
  if (!authority) return undefined;
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    return close === -1 ? undefined : authority.slice(0, close + 1);
  }
  const colon = authority.indexOf(":");
  return colon === -1 ? authority : authority.slice(0, colon);
}

/**
 * Validates the Infisical API base URL against the declared transport policy.
 * Plain HTTP is permitted only under `tailnet-http` to a Tailscale address or
 * loopback, never to public or arbitrary LAN addresses. Raw URL checks run
 * before WHATWG URL normalization to reject octal/hex/short IPv4 forms,
 * embedded credentials, empty `?`/`#` suffixes, and path traversal.
 */
export function validateInfisicalApiUrl(
  rawUrl: string,
  transportMode: string,
): { ok: true; apiUrl: string } | { ok: false } {
  if (transportMode !== "https" && transportMode !== "tailnet-http") return { ok: false };
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\s\0@?#\\%,]/.test(trimmed)) return { ok: false };
  const rawHost = extractRawHost(trimmed);
  if (!rawHost || hasNonCanonicalIpv4Host(rawHost)) return { ok: false };
  if (trimmed.includes("/../") || trimmed.endsWith("/..") || trimmed.includes("/./")) {
    return { ok: false };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false };
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return { ok: false };
  if (!parsed.hostname) return { ok: false };
  if (!SAFE_API_PATH_RE.test(parsed.pathname)) return { ok: false };
  const cleanPath = parsed.pathname.replace(/\/+$/, "");

  if (parsed.protocol === "https:") {
    return { ok: true, apiUrl: `${parsed.origin}${cleanPath}` };
  }
  if (parsed.protocol === "http:") {
    if (transportMode !== "tailnet-http") return { ok: false };
    const host = parsed.hostname.toLowerCase();
    if (!isTailscaleIpv4(host) && !isTailscaleIpv6(host) && !isLoopbackHost(host)) {
      return { ok: false };
    }
    return { ok: true, apiUrl: `${parsed.origin}${cleanPath}` };
  }
  return { ok: false };
}

function normalizeSecretPath(raw: string): string | undefined {
  if (!raw.startsWith("/") || raw.includes("\\") || raw.includes("\0")) return undefined;
  const segments = raw.split("/").filter((part) => part.length > 0);
  if (segments.some((part) => part === "." || part === "..")) return undefined;
  const normalized = posix.normalize(`/${segments.join("/")}`);
  return normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

/**
 * Resolves and verifies the three flavor-scoped Infisical paths (`custody`,
 * `custody/meta`, `vault`). A flavor can never bind to another flavor's paths.
 */
export function resolveFlavorFolders(
  meta: InfisicalMeta,
  flavor: BuildFlavor,
): { custodyPath: string; custodyMetaPath: string; vaultPath: string } | undefined {
  const root = normalizeSecretPath(meta.folders.root);
  if (!root || root === "/") return undefined;
  const expectedBase = `${root}/${flavor}`;
  const expectedCustody = `${expectedBase}/custody`;
  const expectedCustodyMeta = `${expectedBase}/custody/meta`;
  const expectedVault = `${expectedBase}/vault`;
  const declared = new Set<string>();
  for (const entry of meta.folders[flavor]) {
    const normalized = normalizeSecretPath(entry);
    if (!normalized) return undefined;
    if (normalized !== expectedBase && !normalized.startsWith(`${expectedBase}/`)) {
      return undefined;
    }
    declared.add(normalized);
  }
  if (
    !declared.has(expectedCustody) ||
    !declared.has(expectedCustodyMeta) ||
    !declared.has(expectedVault)
  ) {
    return undefined;
  }
  return {
    custodyPath: expectedCustody,
    custodyMetaPath: expectedCustodyMeta,
    vaultPath: expectedVault,
  };
}

export function bindingsMatch(
  left: InfisicalTargetBinding,
  right: InfisicalTargetBinding,
): boolean {
  return (
    left.apiUrl === right.apiUrl &&
    left.projectId === right.projectId &&
    left.environment === right.environment &&
    left.flavor === right.flavor &&
    left.custodyPath === right.custodyPath &&
    left.custodyMetaPath === right.custodyMetaPath &&
    left.vaultPath === right.vaultPath
  );
}

/** Reads a regular non-symlink UTF-8 file using O_NOFOLLOW; returns ENOENT vs unreadable. */
async function readRegularFileNoFollow(
  filePath: string,
): Promise<{ kind: "ok"; text: string } | { kind: "absent" } | { kind: "unreadable" }> {
  const flags =
    constants.O_RDONLY | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
  try {
    const handle = await open(filePath, flags);
    try {
      const fdStat = await handle.stat();
      if (!fdStat.isFile()) return { kind: "unreadable" };
      const text = await handle.readFile("utf8");
      return { kind: "ok", text };
    } finally {
      await handle.close();
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "absent" }
      : { kind: "unreadable" };
  }
}

export async function readInfisicalBinding(secretsDir: string): Promise<InfisicalBindingRead> {
  const read = await readRegularFileNoFollow(join(secretsDir, INFISICAL_BINDING_FILE));
  if (read.kind === "absent") return { kind: "absent" };
  if (read.kind === "unreadable") return { kind: "corrupt" };
  try {
    const parsed = infisicalBindingSchema.safeParse(JSON.parse(read.text));
    return parsed.success ? { kind: "bound", binding: parsed.data } : { kind: "corrupt" };
  } catch {
    return { kind: "corrupt" };
  }
}

export async function writeInfisicalBinding(
  secretsDir: string,
  binding: Omit<InfisicalBindingRecord, "format">,
): Promise<InfisicalBindingRecord> {
  const record = infisicalBindingSchema.parse({
    format: "infinitary-infisical-binding/1",
    ...binding,
  });
  await writePrivateFile(join(secretsDir, INFISICAL_BINDING_FILE), `${canonical(record)}\n`);
  return record;
}

type GateRequirement = { kind: "none" } | { kind: "required"; text: string } | { kind: "invalid" };

function parseGateField(value: string | boolean | undefined, defaultText: string): GateRequirement {
  if (value === undefined || value === false) return { kind: "none" };
  if (value === true) return { kind: "required", text: defaultText };
  const trimmed = value.trim();
  return trimmed.length > 0 ? { kind: "required", text: trimmed } : { kind: "invalid" };
}

function gateRequirementOf(meta: InfisicalMeta): GateRequirement {
  const generic = parseGateField(meta.consentGateRequired, "consentGateRequired");
  const legacy = parseGateField(meta.scr353GateRequired, "scr353GateRequired");
  if (generic.kind === "invalid" || legacy.kind === "invalid") return { kind: "invalid" };
  if (generic.kind === "required" && legacy.kind === "required") {
    return generic.text === legacy.text ? generic : { kind: "invalid" };
  }
  return generic.kind === "required" ? generic : legacy;
}

async function readConsentFile(metaPath: string): Promise<InfisicalConsent | undefined> {
  const read = await readRegularFileNoFollow(join(dirname(metaPath), INFISICAL_CONSENT_FILE));
  if (read.kind !== "ok") return undefined;
  try {
    const parsed = infisicalConsentSchema.safeParse(JSON.parse(read.text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function consentMatches(
  meta: InfisicalMeta,
  normalizedApiUrl: string,
  gateText: string,
  consent: InfisicalConsent | undefined,
): consent is InfisicalConsent {
  if (!consent || !consent.approved) return false;
  const consentUrl = validateInfisicalApiUrl(consent.apiUrl, meta.transportMode);
  if (!consentUrl.ok || consentUrl.apiUrl !== normalizedApiUrl) return false;
  if (consent.projectId !== meta.projectId) return false;
  if (consent.environment !== meta.environment) return false;
  if (consent.gateText !== gateText) return false;
  if (meta.identityId && consent.identityId !== meta.identityId) return false;
  if (meta.clientId && consent.clientId !== meta.clientId) return false;
  return true;
}

/**
 * Discovers and validates Infisical configuration and local binding for one
 * data folder and build flavor. Returns `none` only when neither bootstrap
 * metadata nor a local binding exists. Once either exists, any validation,
 * transport, consent, folder, or drift failure returns `failed-closed`.
 */
export async function discoverInfisicalConfig(
  dataDir: string,
  flavor: BuildFlavor,
): Promise<InfisicalDiscovery> {
  const secretsDir = join(dataDir, "secrets");
  const localBindingRead = await readInfisicalBinding(secretsDir);
  if (localBindingRead.kind === "corrupt") {
    return { kind: "failed-closed", reason: "corrupt-binding" };
  }

  const metaPath = join(dataDir, INFISICAL_BOOTSTRAP_DIR, INFISICAL_META_FILE);
  const metaRead = await readRegularFileNoFollow(metaPath);
  if (metaRead.kind === "absent") {
    return localBindingRead.kind === "bound"
      ? { kind: "failed-closed", reason: "missing-meta-while-bound" }
      : { kind: "none" };
  }
  if (metaRead.kind === "unreadable") {
    return { kind: "failed-closed", reason: "corrupt-meta" };
  }

  let parsedMeta: InfisicalMeta;
  try {
    const parsed = infisicalMetaSchema.safeParse(JSON.parse(metaRead.text));
    if (!parsed.success) return { kind: "failed-closed", reason: "corrupt-meta" };
    parsedMeta = parsed.data;
  } catch {
    return { kind: "failed-closed", reason: "corrupt-meta" };
  }

  const url = validateInfisicalApiUrl(parsedMeta.apiUrl, parsedMeta.transportMode);
  if (!url.ok) return { kind: "failed-closed", reason: "invalid-transport" };

  const folders = resolveFlavorFolders(parsedMeta, flavor);
  if (!folders) return { kind: "failed-closed", reason: "invalid-folders" };

  const gate = gateRequirementOf(parsedMeta);
  if (gate.kind === "invalid") return { kind: "failed-closed", reason: "corrupt-meta" };
  let expectedConsentClientId: string | undefined;
  if (gate.kind === "required") {
    const consent = await readConsentFile(metaPath);
    if (!consentMatches(parsedMeta, url.apiUrl, gate.text, consent)) {
      return { kind: "failed-closed", reason: "consent-required" };
    }
    expectedConsentClientId = consent.clientId;
  }

  const binding: InfisicalTargetBinding = {
    apiUrl: url.apiUrl,
    projectId: parsedMeta.projectId,
    environment: parsedMeta.environment,
    flavor,
    ...folders,
  };

  if (localBindingRead.kind === "bound" && !bindingsMatch(localBindingRead.binding, binding)) {
    return { kind: "failed-closed", reason: "binding-mismatch" };
  }

  return {
    kind: "configured",
    metaPath,
    binding,
    ...(localBindingRead.kind === "bound" ? { localBinding: localBindingRead.binding } : {}),
    boundary: parsedMeta.bootstrapBoundary,
    ...(parsedMeta.clientId ? { metaClientId: parsedMeta.clientId } : {}),
    ...(expectedConsentClientId ? { expectedConsentClientId } : {}),
  };
}

function isAsciiWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

/** Trims leading/trailing ASCII whitespace in a new Buffer without creating a JS string copy. */
function trimBufferAscii(raw: Buffer): Buffer | undefined {
  let start = 0;
  let end = raw.length;
  while (start < end && isAsciiWhitespace(raw[start]!)) start++;
  while (end > start && isAsciiWhitespace(raw[end - 1]!)) end--;
  if (start === end) return undefined;
  const out = Buffer.allocUnsafe(end - start);
  raw.copy(out, 0, start, end);
  return out;
}

/**
 * Checks that `filePath` is an owner-only, non-symlink regular file on POSIX,
 * verifying both `lstat` and post-`O_NOFOLLOW` `fstat` ownership and mode to
 * prevent symlink and chmod/chown TOCTOU races.
 */
async function openOwnerOnlyFile(
  filePath: string,
  requirePrivateParent: boolean,
): Promise<{ handle: Awaited<ReturnType<typeof open>> } | undefined> {
  if (!isAbsolute(filePath)) return undefined;
  const posixHost = !hostPlatformProfile().windows;
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  try {
    if (requirePrivateParent && posixHost) {
      const parentStat = await lstat(dirname(filePath));
      if (!parentStat.isDirectory()) return undefined;
      if (uid !== undefined && parentStat.uid !== uid) return undefined;
      if ((parentStat.mode & 0o077) !== 0) return undefined;
    }
    const preStat = await lstat(filePath);
    if (!preStat.isFile() || preStat.isSymbolicLink()) return undefined;
    if (posixHost) {
      if (uid !== undefined && preStat.uid !== uid) return undefined;
      if ((preStat.mode & 0o077) !== 0) return undefined;
    }
    const flags =
      constants.O_RDONLY | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
    const handle = await open(filePath, flags);
    try {
      const fdStat = await handle.stat();
      if (!fdStat.isFile() || fdStat.ino !== preStat.ino || fdStat.dev !== preStat.dev) {
        await handle.close();
        return undefined;
      }
      if (posixHost) {
        if (uid !== undefined && fdStat.uid !== uid) {
          await handle.close();
          return undefined;
        }
        if ((fdStat.mode & 0o077) !== 0) {
          await handle.close();
          return undefined;
        }
      }
      return { handle };
    } catch {
      await handle.close();
      return undefined;
    }
  } catch {
    return undefined;
  }
}

async function readOwnerOnlyFile(
  filePath: string,
  requirePrivateParent: boolean,
): Promise<Buffer | undefined> {
  const opened = await openOwnerOnlyFile(filePath, requirePrivateParent);
  if (!opened) return undefined;
  try {
    const raw = await opened.handle.readFile();
    try {
      return trimBufferAscii(raw);
    } finally {
      raw.fill(0);
    }
  } catch {
    return undefined;
  } finally {
    await opened.handle.close();
  }
}

function isValidCredentialName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 64 &&
    name !== "." &&
    name !== ".." &&
    CREDENTIAL_NAME_RE.test(name)
  );
}

function isSafeSystemdCredentialPath(filePath: string): boolean {
  if (!isAbsolute(filePath)) return false;
  if (filePath.trim() !== filePath) return false;
  if (/[\n\r\0]/.test(filePath) || filePath.endsWith("\\")) return false;
  const parts = filePath.split(/[\\/]/);
  if (parts.some((part) => part === "..")) return false;
  return true;
}

/**
 * Loads Universal Auth credentials from the configured bootstrap boundary.
 * Prefers systemd's `CREDENTIALS_DIRECTORY` when `mode === "systemd-user-load-credential"`,
 * otherwise reads the owner-only `credentialPath` file with strict permission
 * and symlink checks. Enforces `expectedConsentClientId` when a consent gate
 * is active, and fails closed whenever a declared `clientIdPath` is unreadable
 * or insecure. The caller must zero `clientSecret` after use.
 */
export async function loadBootstrapCredentials(
  boundary: InfisicalBoundary,
  metaClientId: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  expectedConsentClientId?: string,
): Promise<InfisicalCredentials | undefined> {
  let clientId = metaClientId?.trim() || undefined;
  if (boundary.clientIdPath) {
    const fileId = await readOwnerOnlyFile(boundary.clientIdPath, true);
    if (!fileId) return undefined;
    const text = fileId.toString("utf8");
    fileId.fill(0);
    if (clientId && clientId !== text) return undefined;
    clientId = text;
  }
  if (!clientId) return undefined;
  if (expectedConsentClientId && clientId !== expectedConsentClientId) return undefined;

  let clientSecret: Buffer | undefined;
  const credsDir = env.CREDENTIALS_DIRECTORY?.trim();
  if (
    boundary.mode === "systemd-user-load-credential" &&
    credsDir &&
    isAbsolute(credsDir) &&
    isValidCredentialName(boundary.credentialName)
  ) {
    // Systemd mounts CREDENTIALS_DIRECTORY with restrictive permissions (0500/0700).
    clientSecret = await readOwnerOnlyFile(join(credsDir, boundary.credentialName), false);
  }
  if (!clientSecret) {
    clientSecret = await readOwnerOnlyFile(boundary.credentialPath, true);
  }
  if (!clientSecret) return undefined;
  return { clientId, clientSecret };
}

/**
 * Extracts a systemd `LoadCredential` entry only when the data folder passes
 * full Infisical discovery (including any active consent gate), declares
 * `systemd-user-load-credential`, and points at a safe owner-only regular
 * credential file without reading its secret contents.
 */
export async function readInfisicalLoadCredential(
  dataDir: string,
  flavor: BuildFlavor = "release",
): Promise<{ name: string; path: string } | undefined> {
  const discovery = await discoverInfisicalConfig(dataDir, flavor);
  if (discovery.kind !== "configured") return undefined;
  const { mode, credentialName, credentialPath } = discovery.boundary;
  if (
    mode !== "systemd-user-load-credential" ||
    !isValidCredentialName(credentialName) ||
    !isSafeSystemdCredentialPath(credentialPath)
  ) {
    return undefined;
  }
  const verified = await openOwnerOnlyFile(credentialPath, true);
  if (!verified) return undefined;
  await verified.handle.close();
  return { name: credentialName, path: credentialPath };
}
