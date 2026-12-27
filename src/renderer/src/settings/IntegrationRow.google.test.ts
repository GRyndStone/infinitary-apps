import { FORGE_SECTION_WORDS } from "@shared/forges";
import * as m from "@shared/i18n/messages.generated";
import type { IntegrationView } from "@shared/integrations";
import { describe, expect, it } from "vitest";
import { forgeRowView } from "./ForgeSection";
import { googleClientState } from "./GoogleClientSetup";
import { googleRowNeedsSetup, needsSetup } from "./GoogleRowAsides";
import { integrationRowView } from "./IntegrationRow";

const GOOGLE_BASE: IntegrationView = {
  id: "google",
  kind: "google",
  name: "Google",
  account: "octo@example.com",
  health: "ok",
  paused: false,
  client: { kept: true },
  actions: [
    { name: "search_mail", label: "Search mail", effect: "reads", enabled: true, rule: "allow" },
  ],
};

const GITHUB_UNAVAILABLE: IntegrationView = {
  id: "github",
  kind: "github",
  name: "GitHub",
  account: "octo",
  health: "unavailable",
  paused: false,
  actions: [
    { name: "read_pr", label: "Read pull requests", effect: "reads", enabled: true, rule: "allow" },
  ],
};

const MCP_UNAVAILABLE: IntegrationView = {
  id: "mcp-linear",
  kind: "mcp",
  name: "Linear",
  account: null,
  health: "unavailable",
  paused: false,
  actions: [
    { name: "list_issues", label: "List issues", effect: "reads", enabled: true, rule: "allow" },
  ],
};

describe("Google row states in Settings -> Integrations", () => {
  it("reports Secrets causes or neutral unavailable copy on unavailable Google rows while leaving non-Google and MCP rows unchanged", () => {
    expect(forgeRowView({ name: "GitHub", state: "ok" })).toEqual({
      tone: "ok",
      label: m.settingsForgeSignedIn(),
      reauth: false,
    });
    expect(forgeRowView({ name: "GitHub", state: "unavailable" })).toEqual({
      tone: "ring",
      label: m.settingsForgeSignedInUnreachable({ host: "GitHub" }),
      reauth: false,
    });

    // Typed per-connection Secrets locked cause: never misreport as "Could not reach Google".
    const locked = integrationRowView({
      ...GOOGLE_BASE,
      health: "unavailable",
      unavailableCause: "secrets-locked",
    });
    expect(locked.tone).toBe("warn");
    expect(locked.unavailable).toBe(true);
    expect(locked.reauth).toBe(false);
    expect(locked.problem).toEqual({ tone: "warn", text: m.integrationsMcpKeyLocked() });

    // Typed per-connection Secrets custody unreadable cause (custody outage, not entry damage).
    const unreadable = integrationRowView({
      ...GOOGLE_BASE,
      health: "unavailable",
      unavailableCause: "secrets-unreadable",
    });
    expect(unreadable.tone).toBe("warn");
    expect(unreadable.unavailable).toBe(true);
    expect(unreadable.problem).toEqual({ tone: "warn", text: m.integrationsMcpKeyUnreadable() });

    // Confirmed open-vault unreadable sign-in entry: points to Sign in again, not Settings -> Secrets.
    const signInUnreadable = integrationRowView({
      ...GOOGLE_BASE,
      health: "unavailable",
      unavailableCause: "sign-in-unreadable",
    });
    expect(signInUnreadable.tone).toBe("warn");
    expect(signInUnreadable.unavailable).toBe(true);
    expect(signInUnreadable.reauth).toBe(false);
    expect(signInUnreadable.problem).toEqual({ tone: "warn", text: FORGE_SECTION_WORDS.reauth });

    // Confirmed open-vault unreadable client entry: points to Set up again without discarding client metadata.
    const clientUnreadable = integrationRowView({
      ...GOOGLE_BASE,
      health: "unavailable",
      unavailableCause: "client-unreadable",
    });
    expect(clientUnreadable.tone).toBe("warn");
    expect(clientUnreadable.unavailable).toBe(true);
    expect(clientUnreadable.reauth).toBe(false);
    expect(clientUnreadable.problem).toEqual({
      tone: "warn",
      text: m.integrationsGoogleSetUpAgain(),
    });

    // Typed per-connection unreachable cause: Google itself could not be reached.
    const unreachable = integrationRowView({
      ...GOOGLE_BASE,
      health: "unavailable",
      unavailableCause: "unreachable",
    });
    expect(unreachable.problem).toEqual({
      tone: "warn",
      text: m.settingsForgeUnreachable({ host: "Google" }),
    });

    // Absent cause (e.g. older home or pre-check startup): neutral unavailable wording, never guesses.
    const neutral = integrationRowView({ ...GOOGLE_BASE, health: "unavailable" });
    expect(neutral.problem).toEqual({ tone: "warn", text: m.settingsUsageNotAvailable() });

    // Non-Google sign-in and MCP rows preserve pre-existing behavior with no Google inline recovery flag.
    const github = integrationRowView(GITHUB_UNAVAILABLE);
    expect(github.tone).toBe("ring");
    expect(github.unavailable).toBe(false);
    expect(github.problem).toBeNull();

    const mcp = integrationRowView(MCP_UNAVAILABLE);
    expect(mcp.tone).toBe("danger");
    expect(mcp.unavailable).toBe(false);
    expect(mcp.problem).toEqual({ tone: "danger", text: m.settingsIntegrationsUnreachable() });

    const ok = integrationRowView(GOOGLE_BASE);
    expect(ok.tone).toBe("ok");
    expect(ok.unavailable).toBe(false);
    expect(ok.problem).toBeNull();
  });

  it("lets unavailable health win over quiet/expiring client states while keeping client.refused first", () => {
    const endsAt = Date.UTC(2026, 9, 29, 16);
    expect(googleClientState({ kept: true, withoutDrive: true }, "unavailable")).toBeUndefined();
    expect(googleClientState({ kept: true, endsAt }, "unavailable")).toBeUndefined();
    expect(
      googleClientState(
        {
          kept: true,
          mcp: { refused: "service", off: ["calendar"], link: "https://example.com" },
        },
        "unavailable",
      ),
    ).toBeUndefined();
    expect(
      googleClientState({ kept: true, refused: "deleted_client" }, "unavailable"),
    ).toMatchObject({
      tone: "danger",
      next: "set-up-again",
    });
  });

  it("identifies Google rows that need client setup and aligns row status and accessible label with Set up again", () => {
    expect(googleRowNeedsSetup({ kind: "google", client: { kept: false } })).toBe(true);
    expect(googleRowNeedsSetup({ kind: "google", client: { kept: false, runClient: true } })).toBe(
      false,
    );
    expect(
      googleRowNeedsSetup({ kind: "google", client: { kept: true, refused: "invalid_client" } }),
    ).toBe(true);
    expect(googleRowNeedsSetup({ kind: "google", client: { kept: true } })).toBe(false);
    expect(needsSetup({ kept: true, unreadable: true })).toBe(true);
    expect(googleRowNeedsSetup({ kind: "google", client: { kept: true, unreadable: true } })).toBe(
      true,
    );
    expect(
      googleRowNeedsSetup({
        kind: "google",
        client: { kept: true },
        unavailableCause: "client-unreadable",
      }),
    ).toBe(true);
    expect(
      googleRowNeedsSetup({
        kind: "google",
        client: { kept: true },
        unavailableCause: "sign-in-unreadable",
      }),
    ).toBe(false);
    expect(googleRowNeedsSetup({ kind: "github", client: { kept: false } })).toBe(false);

    const missingClient = integrationRowView({
      ...GOOGLE_BASE,
      health: "needs_reauth",
      client: { kept: false },
    });
    expect(missingClient).toMatchObject({
      tone: "danger",
      reauth: true,
      label: m.integrationsGoogleSetUpAgain(),
      problem: { tone: "danger", text: m.integrationsGoogleSetUpAgain() },
    });

    const keptClientReauth = integrationRowView({
      ...GOOGLE_BASE,
      health: "needs_reauth",
      client: { kept: true },
    });
    expect(keptClientReauth).toMatchObject({
      tone: "danger",
      reauth: true,
      problem: { tone: "danger", text: FORGE_SECTION_WORDS.reauth },
    });
  });
});
