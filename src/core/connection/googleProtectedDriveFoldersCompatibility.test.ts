import { ACTIONS } from "@shared/actions";
import {
  type IntegrationsView,
  type IntegrationView,
  integrationsViewSchema,
  integrationViewSchema,
} from "@shared/integrations";
import { PANEL_CHANGES } from "@shared/panelChanges";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { connectClient } from "../../../tests/helpers/connectionClient";
import { home } from "../../../tests/helpers/connectionHome";
import type { CoreDispatch } from "../dispatcher";

/**
 * Bounded compatibility verification for `google-protected-drive-folders`
 * (Track 1 story `t1-drive-disclosures-and-compatibility` and standing rule
 * preserving existing installed iOS/Android apps with no phone rebuild):
 *
 * Rule: For every integration list reply (`inf:integrations:list`) and push
 * (`inf:integrations`), across every combination of integration kind
 * (`google`, `github`, `mcp`) and Google protected Drive folder state
 * (empty, one folder, multiple folders, unreadable sidecar), a desktop view
 * or phone whose hello does not list `google-protected-drive-folders` never
 * receives `protectedDriveFolders` or `protectedDriveFoldersUnread` while
 * keeping every existing field intact, and a view listing
 * `google-protected-drive-folders` receives them unchanged.
 *
 * Bound: 4 protected-folder states x 3 kinds in each view x 2 channels
 * (list reply, push) x 4 clients (older desktop, installed iOS phone,
 * installed Android phone, current desktop) = 32 end-to-end wire exchanges
 * over 96 row instances.
 */

const BASE_CHANGES = [
  "mcp-command-edit",
  "integration-sign-in-attempts",
  "integration-runs-at",
  "integration-use-on",
  "mcp-own-app-token-host",
  "x-integration",
  "google-accounts",
  "integration-unavailable-cause",
] as const;

type ProtectedState = "empty" | "one" | "many" | "unread";
const PROTECTED_STATES: readonly ProtectedState[] = ["empty", "one", "many", "unread"];

function googleRowFor(state: ProtectedState): IntegrationView {
  const base: IntegrationView = {
    id: "google",
    kind: "google",
    name: "Google",
    account: "ada.park@gmail.com",
    health: "ok",
    paused: false,
    client: { kept: true },
    asker: "Google",
    takesUseOn: true,
    actions: [],
  };
  if (state === "unread") return { ...base, protectedDriveFoldersUnread: true };
  if (state === "one") return { ...base, protectedDriveFolders: ["1PrOtFoLdErA"] };
  if (state === "many") return { ...base, protectedDriveFolders: ["1PrOtFoLdErA", "1PrOtFoLdErB"] };
  return { ...base, protectedDriveFolders: [] };
}

function viewFor(state: ProtectedState): IntegrationsView {
  return {
    integrations: [
      googleRowFor(state),
      {
        id: "github",
        kind: "github",
        name: "GitHub",
        account: "adapark",
        health: "ok",
        paused: false,
        actions: [],
      },
      {
        id: "mcp-notes",
        kind: "mcp",
        name: "Notes",
        account: null,
        health: "ok",
        paused: false,
        runs: "npx notes-mcp",
        runsAt: { kind: "program" },
        takesUseOn: true,
        actions: [],
      },
    ],
    addable: [{ kind: "google", name: "Google", client: { kept: true } }],
  };
}

/** Strict schema an older desktop view uses before `google-protected-drive-folders`. */
const olderDesktopViewSchema = integrationsViewSchema.extend({
  integrations: z.array(
    integrationViewSchema
      .omit({ protectedDriveFolders: true, protectedDriveFoldersUnread: true })
      .strict(),
  ),
});

/**
 * Existing installed iOS (`PhoneGoogle.swift` `PhoneIntegrations.Row`) and
 * Android (`PhoneGoogle.kt` `PhoneIntegrations.read`) decoder shape: decodes
 * only `id`, `kind`, `account`, `health`, and optional `client`, ignoring any
 * unknown optional fields if ever present.
 */
const installedPhoneViewSchema = z.object({
  integrations: z.array(
    z.object({
      id: z.string(),
      kind: z.string(),
      account: z.string().nullable(),
      health: z.string(),
      client: z.object({ kept: z.boolean() }).passthrough().optional(),
    }),
  ),
  addable: z.array(
    z.object({
      kind: z.string(),
      name: z.string(),
    }),
  ),
});

function stripped(view: IntegrationsView): IntegrationsView {
  return {
    ...view,
    integrations: view.integrations.map(
      ({ protectedDriveFolders: _f, protectedDriveFoldersUnread: _u, ...row }) => row,
    ),
  };
}

describe("google-protected-drive-folders wire and phone compatibility", () => {
  it("strips protectedDriveFolders fields for older desktop views and existing iOS/Android phones while preserving them for current views across all states and channels", async () => {
    let currentView = viewFor("empty");
    const at = await home({
      dispatch: (async (channel) => {
        if (channel === "inf:integrations:list") return currentView;
        throw new Error(`Unexpected request: ${channel}`);
      }) as CoreDispatch,
    });
    const grant = await at.join();

    const olderDesktop = await connectClient(grant, { changes: [...BASE_CHANGES] });
    const iosPhone = await connectClient(grant, {
      system: { system: "ios" },
      changes: [...BASE_CHANGES],
    });
    const androidPhone = await connectClient(grant, {
      system: { system: "android" },
      changes: [...BASE_CHANGES],
    });
    const currentDesktop = await connectClient(grant, {
      changes: [...BASE_CHANGES, "google-protected-drive-folders"],
    });

    try {
      for (const state of PROTECTED_STATES) {
        currentView = viewFor(state);
        const expectedStripped = stripped(currentView);

        // Request/reply channel (`inf:integrations:list`)
        const olderReply = await olderDesktop.invoke("inf:integrations:list", []);
        const iosReply = await iosPhone.invoke("inf:integrations:list", []);
        const androidReply = await androidPhone.invoke("inf:integrations:list", []);
        const currentReply = await currentDesktop.invoke("inf:integrations:list", []);

        expect(olderDesktopViewSchema.parse(olderReply)).toEqual(expectedStripped);
        expect(olderDesktopViewSchema.parse(iosReply)).toEqual(expectedStripped);
        expect(olderDesktopViewSchema.parse(androidReply)).toEqual(expectedStripped);
        expect(installedPhoneViewSchema.parse(iosReply).integrations[0]?.id).toBe("google");
        expect(installedPhoneViewSchema.parse(androidReply).integrations[0]?.id).toBe("google");
        // Even unstripped payloads remain safely decodable by existing phone JSON decoders.
        expect(installedPhoneViewSchema.parse(currentReply).integrations[0]?.id).toBe("google");
        expect(currentReply).toEqual(currentView);

        // Push channel (`inf:integrations`)
        const prevSeq = currentDesktop.pushes.at(-1)?.seq ?? 0;
        at.events.emit("inf:integrations", currentView);
        const isNext = (push: { channel: string; seq: number }) =>
          push.channel === "inf:integrations" && push.seq > prevSeq;
        const olderPush = await olderDesktop.push(isNext);
        const iosPush = await iosPhone.push(isNext);
        const androidPush = await androidPhone.push(isNext);
        const currentPush = await currentDesktop.push(isNext);

        expect(olderDesktopViewSchema.parse(olderPush.payload)).toEqual(expectedStripped);
        expect(olderDesktopViewSchema.parse(iosPush.payload)).toEqual(expectedStripped);
        expect(olderDesktopViewSchema.parse(androidPush.payload)).toEqual(expectedStripped);
        expect(installedPhoneViewSchema.parse(iosPush.payload).integrations[0]?.id).toBe("google");
        expect(installedPhoneViewSchema.parse(androidPush.payload).integrations[0]?.id).toBe(
          "google",
        );
        expect(currentPush.payload).toEqual(currentView);
      }
    } finally {
      await olderDesktop.close();
      await iosPhone.close();
      await androidPhone.close();
      await currentDesktop.close();
    }
  });

  it("keeps inf:integrations:protected-drive-folders captain-only in the action catalog and never leaks MCP commands in readValue", () => {
    const action = ACTIONS["integration-protected-drive-folders"];
    expect(action.tier).toBe("yours");
    expect(action.change).toBe("inf:integrations:protected-drive-folders");
    expect(PANEL_CHANGES["integration-protected-drive-folders"]).not.toBe(true);

    const before = viewFor("empty");
    const after = viewFor("many");
    const read = action.readValue(after);
    expect(read).toEqual({
      integrations: [
        {
          id: "google",
          name: "Google",
          protectedDriveFolders: ["1PrOtFoLdErA", "1PrOtFoLdErB"],
        },
      ],
    });
    expect(JSON.stringify(read)).not.toContain("npx notes-mcp");

    const trail = action.trailOf?.(["google", ["1PrOtFoLdErA", "1PrOtFoLdErB"]], after, before);
    expect(trail).toEqual({ id: "google", name: "Google", count: 2 });
    expect(action.done(trail ?? {})).toBe("Updated protected Drive folders for Google (2)");

    const clearedTrail = action.trailOf?.(["google", []], before, after);
    expect(clearedTrail).toEqual({ id: "google", name: "Google", count: 0 });
    expect(action.done(clearedTrail ?? {})).toBe("Cleared protected Drive folders for Google");
  });
});
