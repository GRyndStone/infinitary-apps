import * as m from "@shared/i18n/messages.generated";
import type { IntegrationView } from "@shared/integrations";
import { describe, expect, it } from "vitest";
import { forgeRowProblem, forgeRowView } from "./ForgeSection";
import { googleClientState } from "./GoogleClientSetup";
import { googleRowNeedsSetup } from "./GoogleRowAsides";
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
    expect(forgeRowProblem({ state: "unavailable" })).toBeNull();
    expect(forgeRowProblem({ state: "ok" })).toBeNull();

    // Locked Secrets: never misreport as "Could not reach Google".
    const locked = integrationRowView(
      { ...GOOGLE_BASE, health: "unavailable" },
      undefined,
      "locked",
    );
    expect(locked.tone).toBe("warn");
    expect(locked.unavailable).toBe(true);
    expect(locked.reauth).toBe(false);
    expect(locked.problem).toEqual({ tone: "warn", text: m.integrationsMcpKeyLocked() });

    // Uninitialized / unavailable / unreadable Secrets: point to Secrets instead of network failure.
    for (const state of [
      "uninitialized",
      "unavailable",
      "lost",
      "tampered",
      "not-enabled",
      "unreadable",
    ] as const) {
      const view = integrationRowView({ ...GOOGLE_BASE, health: "unavailable" }, undefined, state);
      expect(view.problem).toEqual({ tone: "warn", text: m.integrationsMcpKeyUnreadable() });
    }

    // Secrets is confirmed open: Google itself was unreachable.
    const unreachable = integrationRowView(
      { ...GOOGLE_BASE, health: "unavailable" },
      undefined,
      "available",
    );
    expect(unreachable.problem).toEqual({
      tone: "warn",
      text: m.settingsForgeUnreachable({ host: "Google" }),
    });

    // Secrets state not yet read: neutral unavailable wording, never blames Google network reachability.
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

  it("identifies Google rows that need client setup", () => {
    expect(googleRowNeedsSetup({ kind: "google", client: { kept: false } })).toBe(true);
    expect(googleRowNeedsSetup({ kind: "google", client: { kept: false, runClient: true } })).toBe(
      false,
    );
    expect(
      googleRowNeedsSetup({ kind: "google", client: { kept: true, refused: "invalid_client" } }),
    ).toBe(true);
    expect(googleRowNeedsSetup({ kind: "google", client: { kept: true } })).toBe(false);
    expect(googleRowNeedsSetup({ kind: "github", client: { kept: false } })).toBe(false);
  });
});
