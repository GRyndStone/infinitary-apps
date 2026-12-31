import type {
  GoogleProtectedDriveFoldersExpected,
  IntegrationsView,
  IntegrationView,
} from "@shared/integrations";
import { expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { type FakeBridge, fakeBridge } from "./bridge";
import { freshHome } from "./freshHome";
import { openSize, openWindow } from "./window";

/**
 * Settings UI verification for Google Drive protected folders and Trash rules
 * (`docs/integrations.md`, "Protected Drive folders" and "Group rules"):
 *
 * - Keyboard-only management of per-account protected Google Drive folder IDs
 *   (add multiple, reject invalid/duplicate IDs inline, Escape returns focus to
 *   trigger chip, remove by keyboard with deterministic focus restoration to the
 *   next surviving Remove button, previous row, or trigger chip).
 * - Optimistic concurrency conflict handling across paired windows: refuses stale
 *   save with localized conflict message and refreshes the displayed list.
 * - Fail-closed `protectedDriveFoldersUnread` recovery banner when collapsed
 *   and inline warning + recovery controls (`Save with no protected folders` or
 *   adding a folder ID) when open, restoring focus to `+ Folder ID`.
 * - Older home compatibility: omitting both fields hides the section and sends
 *   no request.
 * - Destructive `trash_file` presentation: `Destructive` badge, starts at
 *   `Asks you`, excluded from `Changes` group switch (`1 destructive keeps its
 *   own rule`), and individually toggleable via keyboard.
 */

function googleRow(overrides: Partial<IntegrationView> = {}): IntegrationView {
  return {
    id: "google",
    kind: "google",
    name: "Google",
    account: "ada.park@gmail.com",
    health: "ok",
    paused: false,
    client: { kept: true },
    asker: "Google",
    groupRules: [],
    takesUseOn: true,
    protectedDriveFolders: [],
    actions: [
      {
        name: "search_files",
        label: "Search Drive files",
        effect: "reads",
        enabled: true,
        rule: "allow",
      },
      {
        name: "create_folder",
        label: "Create a Drive folder",
        effect: "changes",
        enabled: true,
        rule: "allow",
      },
      {
        name: "upload_file",
        label: "Upload a file to Drive",
        effect: "changes",
        enabled: true,
        rule: "allow",
      },
      {
        name: "trash_file",
        label: "Move a Drive file to Trash",
        effect: "changes",
        destructive: true,
        enabled: true,
        rule: "ask",
      },
      {
        name: "send_message",
        label: "Send a message",
        effect: "sends",
        enabled: true,
        rule: "ask",
      },
    ],
    ...overrides,
  };
}

let shared:
  | {
      bridge: FakeBridge;
      show: (row: IntegrationView | null) => void;
      mutateServerRow: (updater: (row: IntegrationView) => IntegrationView) => void;
    }
  | undefined;

function sameExpected(
  row: IntegrationView,
  expected: GoogleProtectedDriveFoldersExpected,
): boolean {
  const current: GoogleProtectedDriveFoldersExpected =
    row.protectedDriveFoldersUnread === true ? "unread" : (row.protectedDriveFolders ?? []);
  if (current === "unread" || expected === "unread") return current === expected;
  return (
    current.length === expected.length &&
    current.every((folderId, index) => folderId === expected[index])
  );
}

async function settingsOn(row: IntegrationView, { expand = true } = {}) {
  if (!shared) {
    await openSize();
    const bridge = fakeBridge(freshHome());
    let view: IntegrationsView = {
      integrations: [row],
      addable: [{ kind: "google", name: "Google", client: { kept: true } }],
    };
    bridge.answer("inf:integrations:list", () => view);
    bridge.answer("inf:integrations:protected-drive-folders", (id, folders, expected) => {
      const target = view.integrations.find((entry) => entry.id === id);
      if (target && !sameExpected(target, expected)) {
        throw new Error(
          "Protected Drive folders changed in another window. The list was refreshed; check it and try again.",
        );
      }
      view = {
        ...view,
        integrations: view.integrations.map((entry) => {
          if (entry.id !== id) return entry;
          const { protectedDriveFoldersUnread: _u, ...rest } = entry;
          return { ...rest, protectedDriveFolders: [...folders] };
        }),
      };
      return view;
    });
    bridge.answer("inf:integrations:rule", (id, action, allowed) => {
      view = {
        ...view,
        integrations: view.integrations.map((entry) =>
          entry.id !== id
            ? entry
            : {
                ...entry,
                actions: entry.actions.map((item) =>
                  item.name === action ? { ...item, rule: allowed ? "allow" : "ask" } : item,
                ),
              },
        ),
      };
      return view;
    });
    bridge.answer("inf:integrations:group-rule", (id, effect, allowed) => {
      view = {
        ...view,
        integrations: view.integrations.map((entry) =>
          entry.id !== id
            ? entry
            : {
                ...entry,
                actions: entry.actions.map((item) =>
                  item.effect === effect && !item.destructive
                    ? { ...item, rule: allowed ? "allow" : "ask" }
                    : item,
                ),
              },
        ),
      };
      return view;
    });
    await openWindow(bridge);
    await userEvent.click(page.getByRole("button", { name: "Settings", exact: true }));
    await userEvent.click(page.getByRole("tab", { name: "Integrations", exact: true }));
    shared = {
      bridge,
      show: (next) => {
        view = { ...view, integrations: next ? [next] : [] };
        bridge.push("inf:integrations", view);
      },
      mutateServerRow: (updater) => {
        view = {
          ...view,
          integrations: view.integrations.map((entry) =>
            entry.id === "google" ? updater(entry) : entry,
          ),
        };
      },
    };
  }

  shared.show(null);
  await expect.poll(() => document.querySelector('[data-integration-toggle="google"]')).toBeNull();
  shared.show(row);
  const sentProtected = shared.bridge.requests("inf:integrations:protected-drive-folders").length;
  const sentRule = shared.bridge.requests("inf:integrations:rule").length;
  const sentGroup = shared.bridge.requests("inf:integrations:group-rule").length;
  await expect
    .poll(() => document.querySelector('[data-integration-toggle="google"]'))
    .not.toBeNull();
  const toggle = document.querySelector('[data-integration-toggle="google"]') as HTMLElement;
  if (expand && toggle.getAttribute("aria-expanded") !== "true") {
    await userEvent.click(page.elementLocator(toggle));
  } else if (!expand && toggle.getAttribute("aria-expanded") === "true") {
    await userEvent.click(page.elementLocator(toggle));
  }
  const bridge = shared.bridge;
  const mutateServerRow = shared.mutateServerRow;
  return {
    protectedRequests: () =>
      bridge.requests("inf:integrations:protected-drive-folders").slice(sentProtected),
    ruleRequests: () => bridge.requests("inf:integrations:rule").slice(sentRule),
    groupRequests: () => bridge.requests("inf:integrations:group-rule").slice(sentGroup),
    mutateServerRow,
  };
}

test("adds, validates, cancels with Escape, removes multiple protected folders with deterministic keyboard focus, and handles stale-window conflicts", async () => {
  const f = await settingsOn(googleRow());
  const openChip = page.getByRole("button", { name: "Add a protected Drive folder ID" });
  await expect.element(openChip).toBeVisible();

  // Open form with Enter
  (openChip.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  const input = page.getByRole("textbox", { name: "Folder ID" });
  await expect.element(input).toBeVisible();
  expect(document.activeElement).toBe(input.element());

  // Invalid folder ID is rejected inline without sending IPC
  await userEvent.fill(input, "../bad folder");
  await userEvent.keyboard("{Enter}");
  await expect.element(input).toHaveAttribute("aria-invalid", "true");
  expect(f.protectedRequests()).toEqual([]);

  // Valid folder ID saves with optimistic concurrency expected=[] and returns focus to trigger chip
  await userEvent.fill(input, "  1PrOtFoLdErA  ");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => f.protectedRequests()).toEqual([["google", ["1PrOtFoLdErA"], []]]);
  await expect.element(page.getByText("1PrOtFoLdErA", { exact: true })).toBeVisible();
  await expect
    .poll(
      () =>
        document.activeElement === document.querySelector('[data-protected-drive-open="google"]'),
    )
    .toBe(true);

  // Add second and third folder IDs; reject duplicate first
  await userEvent.keyboard("{Enter}");
  const input2 = page.getByRole("textbox", { name: "Folder ID" });
  await userEvent.fill(input2, "1PrOtFoLdErA");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText('"1PrOtFoLdErA" is already protected.')).toBeVisible();
  expect(f.protectedRequests()).toHaveLength(1);

  await userEvent.fill(input2, "1PrOtFoLdErB");
  await userEvent.keyboard("{Enter}");
  await expect
    .poll(() => f.protectedRequests().at(-1))
    .toEqual(["google", ["1PrOtFoLdErA", "1PrOtFoLdErB"], ["1PrOtFoLdErA"]]);

  await userEvent.keyboard("{Enter}");
  await userEvent.fill(page.getByRole("textbox", { name: "Folder ID" }), "1PrOtFoLdErC");
  await userEvent.keyboard("{Enter}");
  await expect
    .poll(() => f.protectedRequests().at(-1))
    .toEqual([
      "google",
      ["1PrOtFoLdErA", "1PrOtFoLdErB", "1PrOtFoLdErC"],
      ["1PrOtFoLdErA", "1PrOtFoLdErB"],
    ]);

  // Escape closes form without closing Settings and restores focus to trigger chip
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByRole("textbox", { name: "Folder ID" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect
    .poll(() => document.querySelector('[data-protected-drive-form="google"]'))
    .toBeNull();
  await expect
    .poll(
      () =>
        document.activeElement === document.querySelector('[data-protected-drive-open="google"]'),
    )
    .toBe(true);

  // Remove middle row (B of [A, B, C]) -> focus moves to next surviving Remove button (C)
  const removeB = page.getByRole("button", { name: "Remove protected folder 1PrOtFoLdErB" });
  (removeB.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect
    .poll(() => f.protectedRequests().at(-1))
    .toEqual([
      "google",
      ["1PrOtFoLdErA", "1PrOtFoLdErC"],
      ["1PrOtFoLdErA", "1PrOtFoLdErB", "1PrOtFoLdErC"],
    ]);
  expect(document.querySelector('[data-protected-drive-folder="1PrOtFoLdErB"]')).toBeNull();
  await expect
    .poll(
      () =>
        document.activeElement ===
        document.querySelector('button[aria-label="Remove protected folder 1PrOtFoLdErC"]'),
    )
    .toBe(true);

  // Remove last row (C of [A, C]) -> focus moves to previous surviving Remove button (A)
  await userEvent.keyboard("{Enter}");
  await expect
    .poll(() => f.protectedRequests().at(-1))
    .toEqual(["google", ["1PrOtFoLdErA"], ["1PrOtFoLdErA", "1PrOtFoLdErC"]]);
  await expect
    .poll(
      () =>
        document.activeElement ===
        document.querySelector('button[aria-label="Remove protected folder 1PrOtFoLdErA"]'),
    )
    .toBe(true);

  // Concurrent paired-window save race: another window adds 1OtHeRWiNdOw before this window removes A
  f.mutateServerRow((entry) => ({
    ...entry,
    protectedDriveFolders: ["1PrOtFoLdErA", "1OtHeRWiNdOw"],
  }));
  await userEvent.keyboard("{Enter}");
  // Stale save is refused with localized conflict message AND refreshes the list to show 1OtHeRWiNdOw
  await expect
    .element(
      page.getByText(
        "Protected Drive folders changed in another window. The list was refreshed; check it and try again.",
      ),
    )
    .toBeVisible();
  await expect.element(page.getByText("1OtHeRWiNdOw", { exact: true })).toBeVisible();

  // Remove final rows down to empty -> focus moves to + Folder ID trigger chip
  const removeOther = page.getByRole("button", { name: "Remove protected folder 1OtHeRWiNdOw" });
  (removeOther.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect
    .poll(
      () =>
        document.activeElement ===
        document.querySelector('button[aria-label="Remove protected folder 1PrOtFoLdErA"]'),
    )
    .toBe(true);
  await userEvent.keyboard("{Enter}");
  await expect
    .poll(
      () =>
        document.activeElement === document.querySelector('[data-protected-drive-open="google"]'),
    )
    .toBe(true);
});

test("shows fail-closed unread warning when collapsed and restores focus to + Folder ID after recovery", async () => {
  const { protectedDriveFolders: _omit, ...base } = googleRow();
  const f = await settingsOn({ ...base, protectedDriveFoldersUnread: true }, { expand: false });

  // Collapsed row shows warning banner and keyboard-accessible Open button
  await expect
    .poll(() => document.querySelector('[data-integration-protected-drive-banner="google"]'))
    .not.toBeNull();
  const banner = page.elementLocator(
    document.querySelector('[data-integration-protected-drive-banner="google"]') as HTMLElement,
  );
  await expect.element(banner).toBeVisible();
  const openBtn = banner.getByRole("button", { name: "Open", exact: true });
  (openBtn.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");

  // Inside open row, unread warning and Save with no protected folders button appear
  await expect
    .poll(() => document.querySelector('[data-integration-protected-drive-unread="google"]'))
    .not.toBeNull();
  const clearBtn = page.getByRole("button", {
    name: "Save with no protected folders",
    exact: true,
  });
  (clearBtn.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => f.protectedRequests()).toEqual([["google", [], "unread"]]);
  await expect
    .poll(() => document.querySelector('[data-integration-protected-drive-unread="google"]'))
    .toBeNull();
  await expect
    .poll(
      () =>
        document.activeElement === document.querySelector('[data-protected-drive-open="google"]'),
    )
    .toBe(true);

  // Recovery path 2: from unread state, adding a folder ID also saves and clears unread
  const f2 = await settingsOn({ ...base, protectedDriveFoldersUnread: true });
  await expect
    .poll(() => document.querySelector('[data-integration-protected-drive-unread="google"]'))
    .not.toBeNull();
  const addChip = page.getByRole("button", { name: "Add a protected Drive folder ID" });
  (addChip.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await userEvent.fill(page.getByRole("textbox", { name: "Folder ID" }), "1ReCoVeReD1");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => f2.protectedRequests()).toEqual([["google", ["1ReCoVeReD1"], "unread"]]);
  await expect
    .poll(() => document.querySelector('[data-integration-protected-drive-unread="google"]'))
    .toBeNull();
  await expect.element(page.getByText("1ReCoVeReD1", { exact: true })).toBeVisible();
  await expect
    .poll(
      () =>
        document.activeElement === document.querySelector('[data-protected-drive-open="google"]'),
    )
    .toBe(true);
});

test("hides protected Drive folders controls when talking to an older home without the contract change", async () => {
  const { protectedDriveFolders: _omit, ...olderHomeRow } = googleRow();
  await settingsOn(olderHomeRow);
  expect(document.querySelector('[data-integration-protected-drive="google"]')).toBeNull();
  expect(document.querySelector('[data-integration-protected-drive-banner="google"]')).toBeNull();
});

test("renders trash_file as Destructive at Asks you, excluded from Changes group switch, and toggleable by keyboard", async () => {
  const f = await settingsOn(googleRow());

  // Destructive badge and Asks you rule on trash_file
  const trashRow = page.elementLocator(
    document.querySelector('[data-integration-action="trash_file"]') as HTMLElement,
  );
  await expect.element(trashRow).toBeVisible();
  await expect.element(trashRow.getByText("Destructive", { exact: true })).toBeVisible();
  const trashRule = trashRow.getByRole("button", { name: "Move a Drive file to Trash: Asks you" });
  await expect.element(trashRule).toBeVisible();

  // Changes group notes 1 destructive keeps its own rule and pressing Changes leaves trash_file at Asks you
  await expect.element(page.getByText("1 destructive keeps its own rule")).toBeVisible();
  const changesGroupBtn = page.getByRole("button", { name: "Changes: Google asks" });
  (changesGroupBtn.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => f.groupRequests()).toEqual([["google", "changes", false]]);
  // trash_file remains at Asks you
  await expect.element(trashRule).toBeVisible();

  // Toggling trash_file individually by keyboard sends inf:integrations:rule
  (trashRule.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => f.ruleRequests()).toEqual([["google", "trash_file", true]]);
  await expect
    .element(page.getByRole("button", { name: "Move a Drive file to Trash: Google asks" }))
    .toBeVisible();
});
