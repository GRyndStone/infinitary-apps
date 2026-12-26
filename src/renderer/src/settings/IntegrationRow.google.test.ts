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

describe("Google row states in Settings -> Integrations", () => {
  it("surfaces unavailable as a warning problem instead of a green signed-in badge while preserving forgeRowView", () => {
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
    expect(forgeRowProblem({ name: "Google", state: "unavailable" })).toEqual({
      tone: "warn",
      text: m.settingsForgeUnreachable({ host: "Google" }),
    });
    expect(forgeRowProblem({ name: "Google", state: "ok" })).toBeNull();

    const unavailable = integrationRowView({ ...GOOGLE_BASE, health: "unavailable" });
    expect(unavailable.tone).toBe("warn");
    expect(unavailable.unavailable).toBe(true);
    expect(unavailable.reauth).toBe(false);
    expect(unavailable.problem).toEqual({
      tone: "warn",
      text: m.settingsForgeUnreachable({ host: "Google" }),
    });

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
