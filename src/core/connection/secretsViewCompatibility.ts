import type { SecretsView } from "@shared/secrets";
import { SIGNED_SECRET_REMOVALS } from "../secrets/fromAWindow";
import { contractChange, listsChange } from "./contractChanges";

/** Top-level and nested SecretsView fields added by later contract changes. */
export const SECRET_ALWAYS_ALLOWED = contractChange("secret-always-allowed");
export const SECRETS_VIEW_NO_PASSWORD = contractChange("secrets-view-no-password");
export const SECRETS_VIEW_RESTART = contractChange("secrets-view-restart");
export const SECRET_USE_FAILURE = contractChange("secret-use-failure");
export const SECRETS_VIEW_SETUP = contractChange("secrets-view-setup");
export const SECRETS_KEYRING_PASSWORD = contractChange("secrets-keyring-password");
export const SECRETS_VIEW_ALLOWS = contractChange("secrets-view-allows");
export const SECRETS_VIEW_DESKTOP = contractChange("secrets-view-desktop");
export const SECRETS_TASK_ALLOWANCE = contractChange("secrets-task-allowance");
export const SECRETS_COPY_VALUE = contractChange("secrets-copy-value");
export const SECRETS_PROGRAM_KEYS = contractChange("secrets-program-keys");
export const SECRET_HISTORY_COUNTED = contractChange("secret-history-counted");
export const SECRET_USES_ELSEWHERE = contractChange("secret-uses-elsewhere");
export const SECRETS_BRING = contractChange("secrets-bring");
export const SECRET_TASK_YES_ELSEWHERE = contractChange("secret-task-yes-elsewhere");
export const SECRET_APPROVER_WINDOWS_HELLO = contractChange("secret-approver-windows-hello");
export const LINUX_SEALED_SECRETS = contractChange("linux-sealed-secrets");
export const SIGNED_SECRET_UPKEEP = contractChange("signed-secret-upkeep");
export const SECRETS_HEADLESS_REMOTE_INIT = contractChange("secrets-headless-remote-init");

const SECRETS_VIEWS = new Set(["inf:secrets:view", "inf:secrets:entry", "inf:secrets:action"]);

function omitKeys<T extends Record<string, unknown>>(
  record: T,
  keys: readonly string[],
): Record<string, unknown> {
  if (keys.length === 0) return record;
  let changed = false;
  for (const key of keys) {
    if (Object.hasOwn(record, key)) {
      changed = true;
      break;
    }
  }
  if (!changed) return record;
  const copy: Record<string, unknown> = { ...record };
  for (const key of keys) delete copy[key];
  return copy;
}

/**
 * A Secrets view (`inf:secrets:view`, `inf:secrets:entry`, `inf:secrets:action`)
 * shaped for the requesting view's contract changes. Because `secretsViewSchema`
 * and its nested schemas are `z.strictObject`, any optional field whose contract
 * change an older paired desktop client does not list would fail validation and
 * render its entire Secrets tab unreadable.
 */
export function secretsViewFor(
  channel: string,
  value: unknown,
  changes: readonly string[] | null | undefined,
): unknown {
  if (!SECRETS_VIEWS.has(channel) || !value || typeof value !== "object") return value;
  const view = value as SecretsView;
  const hasAlwaysAllowed = listsChange(changes, SECRET_ALWAYS_ALLOWED);
  const hasNoPassword = listsChange(changes, SECRETS_VIEW_NO_PASSWORD);
  const hasRestart = listsChange(changes, SECRETS_VIEW_RESTART);
  const hasUseFailure = listsChange(changes, SECRET_USE_FAILURE);
  const hasSetup = listsChange(changes, SECRETS_VIEW_SETUP);
  const hasKeyringPassword = listsChange(changes, SECRETS_KEYRING_PASSWORD);
  const hasAllows = listsChange(changes, SECRETS_VIEW_ALLOWS);
  const hasDesktop = listsChange(changes, SECRETS_VIEW_DESKTOP);
  const hasTaskAllowance = listsChange(changes, SECRETS_TASK_ALLOWANCE);
  const hasCopyValue = listsChange(changes, SECRETS_COPY_VALUE);
  const hasSignedRemovals = listsChange(changes, SIGNED_SECRET_REMOVALS);
  const hasProgramKeys = listsChange(changes, SECRETS_PROGRAM_KEYS);
  const hasHistoryCounted = listsChange(changes, SECRET_HISTORY_COUNTED);
  const hasUsesElsewhere = listsChange(changes, SECRET_USES_ELSEWHERE);
  const hasBring = listsChange(changes, SECRETS_BRING);
  const hasTaskYesElsewhere = listsChange(changes, SECRET_TASK_YES_ELSEWHERE);
  const hasWindowsHello = listsChange(changes, SECRET_APPROVER_WINDOWS_HELLO);
  const hasLinuxSealed = listsChange(changes, LINUX_SEALED_SECRETS);
  const hasSignedUpkeep = listsChange(changes, SIGNED_SECRET_UPKEEP);
  const hasHeadlessRemoteInit = listsChange(changes, SECRETS_HEADLESS_REMOTE_INIT);

  const dropTop: string[] = [];
  if (!hasAlwaysAllowed) dropTop.push("alwaysAllowed", "alwaysOff");
  if (!hasNoPassword) dropTop.push("noPassword");
  if (!hasRestart) dropTop.push("restart");
  if (!hasSetup) dropTop.push("setup");
  if (!hasKeyringPassword) dropTop.push("keyringPassword");
  if (!hasAllows) dropTop.push("allows", "install");
  if (!hasDesktop) dropTop.push("desktop");
  if (!hasTaskAllowance) dropTop.push("allowances");
  if (!hasCopyValue) dropTop.push("copy", "copied");
  if (!hasSignedRemovals) dropTop.push("removalMac");
  if (!hasLinuxSealed) dropTop.push("seal", "copyLocked");
  if (!hasSignedUpkeep) dropTop.push("setupConfirmation");
  if (!hasHeadlessRemoteInit) dropTop.push("remoteInitHere");

  const dropEntry: string[] = [];
  if (!hasCopyValue) dropEntry.push("lastCopied");
  if (!hasProgramKeys) dropEntry.push("forProgram");

  const dropHistory: string[] = [];
  if (!hasAlwaysAllowed) dropHistory.push("bySetting");
  if (!hasUseFailure) dropHistory.push("failure");
  if (!hasTaskAllowance) dropHistory.push("forTask");
  if (!hasCopyValue) dropHistory.push("copied");
  if (!hasProgramKeys) dropHistory.push("given");
  if (!hasHistoryCounted) dropHistory.push("counted");
  if (!hasUsesElsewhere) dropHistory.push("computer");
  if (!hasBring) dropHistory.push("brought");

  const dropQuestion: string[] = [];
  if (!hasSignedRemovals) dropQuestion.push("removal", "handedOff");

  const next = omitKeys(view as unknown as Record<string, unknown>, dropTop);
  let mutated = next !== (view as unknown as Record<string, unknown>);
  const out: Record<string, unknown> = mutated ? next : { ...next };

  if (dropEntry.length > 0 && Array.isArray(view.entries)) {
    const entries = view.entries.map((entry) =>
      omitKeys(entry as unknown as Record<string, unknown>, dropEntry),
    );
    if (entries.some((entry, i) => entry !== (view.entries[i] as unknown))) {
      out.entries = entries;
      mutated = true;
    }
  }

  if (!hasUseFailure && Array.isArray(view.uses)) {
    const uses = view.uses.map((use) =>
      omitKeys(use as unknown as Record<string, unknown>, ["failure"]),
    );
    if (uses.some((use, i) => use !== (view.uses[i] as unknown))) {
      out.uses = uses;
      mutated = true;
    }
  }

  if (dropHistory.length > 0 && Array.isArray(view.history)) {
    const history = view.history.map((item) =>
      omitKeys(item as unknown as Record<string, unknown>, dropHistory),
    );
    if (history.some((item, i) => item !== (view.history[i] as unknown))) {
      out.history = history;
      mutated = true;
    }
  }

  if (hasTaskAllowance && !hasTaskYesElsewhere && Array.isArray(view.allowances)) {
    const allowances = view.allowances.map((item) =>
      omitKeys(item as unknown as Record<string, unknown>, ["computer"]),
    );
    if (allowances.some((item, i) => item !== (view.allowances?.[i] as unknown))) {
      out.allowances = allowances;
      mutated = true;
    }
  }

  if (!hasWindowsHello && Array.isArray(view.phones)) {
    const phones = view.phones.map((phone) =>
      omitKeys(phone as unknown as Record<string, unknown>, ["needs"]),
    );
    if (phones.some((phone, i) => phone !== (view.phones?.[i] as unknown))) {
      out.phones = phones;
      mutated = true;
    }
  }

  if (view.question) {
    if (!hasAlwaysAllowed && view.question.about.kind === "always") {
      out.question = null;
      mutated = true;
    } else if (dropQuestion.length > 0) {
      const question = omitKeys(view.question as unknown as Record<string, unknown>, dropQuestion);
      if (question !== (view.question as unknown)) {
        out.question = question;
        mutated = true;
      }
    }
  }

  return mutated ? out : value;
}
