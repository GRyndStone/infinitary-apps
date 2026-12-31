import { join } from "node:path";
import { ACTIONS } from "@shared/actions";
import type { DeviceGrant } from "@shared/devices";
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
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import type { CaptainTool } from "../axi/channel";
import { COMMAND_CHANNELS, CommandDoor, commandReaches } from "../axi/commandDoor";
import type { CoreDispatch } from "../dispatcher";
import { dialLocalDoor } from "./localDoor";

const LOCAL_GRANT = {} as DeviceGrant;

/**
 * Bounded compatibility & IPC door authority verification for
 * `google-protected-drive-folders` (`src/shared/contract-changes/google-protected-drive-folders.md`):
 *
 * Rule 1 (Wire & phone compatibility): For every integration list reply
 * (`inf:integrations:list`), wrapped `{ id, view }` reply (`inf:integrations:sign-in`,
 * `inf:integrations:add`), and push (`inf:integrations`), across every combination
 * of integration kind (`google`, `github`, `mcp`) and Google protected Drive folder
 * state (empty, one folder, multiple folders, unreadable sidecar), a desktop view
 * or phone whose hello does not list `google-protected-drive-folders` never
 * receives `protectedDriveFolders` or `protectedDriveFoldersUnread` while keeping
 * every existing field intact, and a view listing `google-protected-drive-folders`
 * receives them unchanged.
 *
 * Bound: 4 protected-folder states x 3 kinds in each view x 4 channels
 * (`inf:integrations:list`, `inf:integrations:sign-in`, `inf:integrations:add`,
 * `inf:integrations` push) x 4 clients (older desktop, installed iOS phone,
 * installed Android phone, current desktop) = 64 end-to-end wire exchanges
 * over 192 row instances.
 *
 * Rule 2 (Settings-window-only door authority): `inf:integrations:protected-drive-folders`
 * is accepted only from the user's own local desktop window or a paired desktop
 * view listing `google-protected-drive-folders`; it is refused from `infinitary-axi`
 * (`commandReaches`), from crew-started or unreadable local-door callers (`crewAtDoor`),
 * and from paired phones or browsers.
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
  it("strips protectedDriveFolders fields across list, wrapped { id, view } replies, and pushes for older desktop and installed phones", async () => {
    let currentView = viewFor("empty");
    const at = await home({
      dispatch: (async (channel) => {
        if (channel === "inf:integrations:list") return currentView;
        if (channel === "inf:integrations:sign-in" || channel === "inf:integrations:add") {
          return { id: "google", view: currentView };
        }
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

        // 1) Request/reply channel (`inf:integrations:list`)
        const olderReply = await olderDesktop.invoke("inf:integrations:list", []);
        const iosReply = await iosPhone.invoke("inf:integrations:list", []);
        const androidReply = await androidPhone.invoke("inf:integrations:list", []);
        const currentReply = await currentDesktop.invoke("inf:integrations:list", []);

        expect(olderDesktopViewSchema.parse(olderReply)).toEqual(expectedStripped);
        expect(olderDesktopViewSchema.parse(iosReply)).toEqual(expectedStripped);
        expect(olderDesktopViewSchema.parse(androidReply)).toEqual(expectedStripped);
        expect(installedPhoneViewSchema.parse(iosReply).integrations[0]?.id).toBe("google");
        expect(installedPhoneViewSchema.parse(androidReply).integrations[0]?.id).toBe("google");
        expect(installedPhoneViewSchema.parse(currentReply).integrations[0]?.id).toBe("google");
        expect(currentReply).toEqual(currentView);

        // 2) Wrapped `{ id, view }` reply channels (`inf:integrations:sign-in`, `inf:integrations:add`)
        for (const [channel, args] of [
          ["inf:integrations:sign-in", ["google", { noticeAccepted: true }]],
          ["inf:integrations:add", [{ name: "Notes", runs: "npx notes-mcp" }]],
        ] as const) {
          const olderWrapped = (await olderDesktop.invoke(channel, args as never)) as {
            id: string;
            view: unknown;
          };
          const iosWrapped = (await iosPhone.invoke(channel, args as never)) as {
            id: string;
            view: unknown;
          };
          const androidWrapped = (await androidPhone.invoke(channel, args as never)) as {
            id: string;
            view: unknown;
          };
          const currentWrapped = (await currentDesktop.invoke(channel, args as never)) as {
            id: string;
            view: unknown;
          };

          expect(olderWrapped.id).toBe("google");
          expect(olderDesktopViewSchema.parse(olderWrapped.view)).toEqual(expectedStripped);
          expect(olderDesktopViewSchema.parse(iosWrapped.view)).toEqual(expectedStripped);
          expect(olderDesktopViewSchema.parse(androidWrapped.view)).toEqual(expectedStripped);
          expect(installedPhoneViewSchema.parse(iosWrapped.view).integrations[0]?.id).toBe(
            "google",
          );
          expect(installedPhoneViewSchema.parse(androidWrapped.view).integrations[0]?.id).toBe(
            "google",
          );
          expect(currentWrapped).toEqual({ id: "google", view: currentView });
        }

        // 3) Push channel (`inf:integrations`)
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

  it("enforces local-door crewAtDoor, paired-desktop-only view reach, and command-door exclusion on inf:integrations:protected-drive-folders", async () => {
    // 1) Command door (`infinitary-axi`) never reaches inf:integrations:protected-drive-folders.
    expect(commandReaches("inf:integrations:protected-drive-folders")).toBe(false);
    expect(COMMAND_CHANNELS).not.toContain("inf:integrations:protected-drive-folders");
    const commandDispatched: string[] = [];
    let capturedCaptainTool: CaptainTool | undefined;
    const commandDoor = new CommandDoor({
      channel: {
        person: async (_req, _res, body) => {
          if ("captain" in body) capturedCaptainTool = body.captain;
        },
      },
      dispatch: (async (channel) => {
        commandDispatched.push(channel);
        return viewFor("one");
      }) as CoreDispatch,
      events: { subscribe: () => () => undefined },
      inbox: { on: true, kept: false, door: {} as never },
    });
    // Exercise the live CaptainTool exposed by CommandDoor (`captain.request` & `captain.channels`).
    const tool = (commandDoor as unknown as { tool: CaptainTool }).tool;
    expect(capturedCaptainTool).toBeUndefined();
    await expect(
      tool["captain.request"]({
        channel: "inf:integrations:protected-drive-folders",
        args: ["google", ["1PrOtFoLdErA"], []],
      }),
    ).rejects.toThrow("inf:integrations:protected-drive-folders is answered only in the window.");
    await expect(
      tool["captain.channels"]({ channel: "inf:integrations:protected-drive-folders" }),
    ).rejects.toThrow("is not a request");
    expect(commandDispatched).toEqual([]);
    commandDoor.close();

    // 2) Local WebSocket door enforces crewAtDoor: refuses crew-started and unreadable callers, allows user's window.
    const makeLocal = async (crewAnswer: string | undefined) => {
      const door = join(scratchDir("infinitary-protected-door-"), "local-door");
      const seen: { clientPort: number; serverPort: number }[] = [];
      const dispatched: string[] = [];
      const at = await home({
        localDoor: door,
        crewAtDoor: async (ends) => {
          seen.push(ends);
          return crewAnswer;
        },
        dispatch: (async (channel) => {
          dispatched.push(channel);
          if (channel === "inf:integrations:protected-drive-folders") return viewFor("one");
          throw new Error(`Unexpected request: ${channel}`);
        }) as CoreDispatch,
      });
      await at.connection.settled();
      const local = await connectClient(LOCAL_GRANT, {
        open: () => dialLocalDoor(door),
        as: "view",
        changes: [...BASE_CHANGES, "google-protected-drive-folders"],
      });
      return { at, local, seen, dispatched };
    };

    const crewLocal = await makeLocal("A program Infinitary started asked.");
    try {
      await expect(
        crewLocal.local.invoke("inf:integrations:protected-drive-folders", [
          "google",
          ["1PrOtFoLdErA"],
          [],
        ]),
      ).rejects.toThrow("A program Infinitary started asked.");
      expect(crewLocal.seen).toHaveLength(1);
      expect(crewLocal.dispatched).toEqual([]);
    } finally {
      await crewLocal.local.close();
    }

    const unreadLocal = await makeLocal(
      "Infinitary could not tell which program asked, so nothing changed.",
    );
    try {
      await expect(
        unreadLocal.local.invoke("inf:integrations:protected-drive-folders", [
          "google",
          ["1PrOtFoLdErA"],
          [],
        ]),
      ).rejects.toThrow("could not tell which program asked");
      expect(unreadLocal.seen).toHaveLength(1);
      expect(unreadLocal.dispatched).toEqual([]);
    } finally {
      await unreadLocal.local.close();
    }

    const windowLocal = await makeLocal(undefined);
    try {
      const allowed = await windowLocal.local.invoke("inf:integrations:protected-drive-folders", [
        "google",
        ["1PrOtFoLdErA"],
        [],
      ]);
      expect(allowed).toEqual(viewFor("one"));
      expect(windowLocal.seen).toHaveLength(1);
      expect(windowLocal.dispatched).toEqual(["inf:integrations:protected-drive-folders"]);
    } finally {
      await windowLocal.local.close();
    }

    // 3) Paired remote clients: desktop view listing the change is allowed; iOS/Android phones are refused.
    const remoteDispatched: string[] = [];
    const remoteAt = await home({
      dispatch: (async (channel) => {
        remoteDispatched.push(channel);
        if (channel === "inf:integrations:protected-drive-folders") return viewFor("one");
        throw new Error(`Unexpected request: ${channel}`);
      }) as CoreDispatch,
    });
    const remoteGrant = await remoteAt.join("view");
    const pairedDesktop = await connectClient(remoteGrant, {
      changes: [...BASE_CHANGES, "google-protected-drive-folders"],
    });
    const iosPhone = await connectClient(remoteGrant, {
      system: { system: "ios" },
      changes: [...BASE_CHANGES, "google-protected-drive-folders"],
    });
    const androidPhone = await connectClient(remoteGrant, {
      system: { system: "android" },
      changes: [...BASE_CHANGES, "google-protected-drive-folders"],
    });
    try {
      await expect(
        iosPhone.invoke("inf:integrations:protected-drive-folders", [
          "google",
          ["1PrOtFoLdErA"],
          [],
        ]),
      ).rejects.toThrow("answered only on");
      await expect(
        androidPhone.invoke("inf:integrations:protected-drive-folders", [
          "google",
          ["1PrOtFoLdErA"],
          [],
        ]),
      ).rejects.toThrow("answered only on");
      expect(remoteDispatched).toEqual([]);

      const savedFromDesktop = await pairedDesktop.invoke(
        "inf:integrations:protected-drive-folders",
        ["google", ["1PrOtFoLdErA"], []],
      );
      expect(savedFromDesktop).toEqual(viewFor("one"));
      expect(remoteDispatched).toEqual(["inf:integrations:protected-drive-folders"]);
    } finally {
      await pairedDesktop.close();
      await iosPhone.close();
      await androidPhone.close();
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

    const trail = action.trailOf?.(["google", ["1PrOtFoLdErA", "1PrOtFoLdErB"], []], after, before);
    expect(trail).toEqual({ id: "google", name: "Google", count: 2 });
    expect(action.done(trail ?? {})).toBe("Updated protected Drive folders for Google (2)");

    const clearedTrail = action.trailOf?.(
      ["google", [], ["1PrOtFoLdErA", "1PrOtFoLdErB"]],
      before,
      after,
    );
    expect(clearedTrail).toEqual({ id: "google", name: "Google", count: 0 });
    expect(action.done(clearedTrail ?? {})).toBe("Cleared protected Drive folders for Google");
  });
});
