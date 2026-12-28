import * as m from "@shared/i18n/messages.generated";
import { SECRETS_WORDS } from "@shared/secrets";
import { messageOf } from "./automationParts";

const SCHEMA_ERROR =
  /ZodError|unrecognized_keys|Unrecognized key|invalid_union|invalid_value|invalid_type|invalid_enum_value|contract refuses/i;
const VERSION_REFUSAL = /only reads from a home on|takes no work from a home on/i;
const OUT_OF_REACH =
  /out of reach|not connected|connection closed|timed out|socket hang up|ECONNREFUSED|ECONNRESET/i;
const CHANNEL_REFUSAL = /is answered only on|could not be sent/i;

function isSchemaError(caught: unknown, text: string): boolean {
  if (caught instanceof Error && caught.name === "ZodError") return true;
  if (
    typeof caught === "object" &&
    caught !== null &&
    "issues" in caught &&
    Array.isArray((caught as { issues: unknown }).issues)
  )
    return true;
  return SCHEMA_ERROR.test(text);
}

/**
 * Turns a failed `secrets.view` / `secrets.action` IPC call into honest UI
 * copy instead of claiming protected storage failed to open when the real
 * failure was a schema/version mismatch, a disconnected home, or a channel
 * refusal. Generic storage errors keep `SECRETS_WORDS.unavailable`.
 */
export function secretsReadError(
  caught: unknown,
  options: { there: string | null; kind: "read" | "action" },
): string {
  const { there, kind } = options;
  const text = messageOf(caught).trim();
  const loadOrSave = () => (kind === "read" ? m.settingsSaveLoadFailed() : m.settingsSaveFailed());
  if (VERSION_REFUSAL.test(text))
    return there !== null ? m.viewPillNewer({ name: there }) : loadOrSave();
  if (isSchemaError(caught, text)) return loadOrSave();
  if (OUT_OF_REACH.test(text))
    return there !== null ? m.viewOwnListOutOfReach({ mac: there }) : loadOrSave();
  if (CHANNEL_REFUSAL.test(text)) return text;
  return SECRETS_WORDS.unavailable;
}
