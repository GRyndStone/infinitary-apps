import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { IntegrationAsk } from "@shared/writeAsk";
import { afterEach, describe, expect, it } from "vitest";
import { MY_DRIVE_ROOT_ID } from "../../../../../tests/helpers/driveMcpStandIn";
import { googleWorld, probeArrived } from "../../../../../tests/helpers/googleWorld";
import { ProtectedDriveFoldersConflictError } from "../../protectedDriveFolders";

/**
 * Bounded ordering checks (formal verification, method: bounded) on the real
 * Google Drive protected-folders guard, confirmation-retry continuation, and
 * optimistic-concurrency paired Settings saves.
 *
 * 1. Confirmation, move-while-waiting, and sheet-continuation ordering:
 *    Exhaustively runs all 16 combinations (2 x 2 x 2 x 2) of
 *    actionKind in { "update_file", "create_spreadsheet" }
 *    x elicitMeta in { false, true }
 *    x elicitWrite in { false, true }
 *    x moveUnderProtected in { false, true }.
 * 2. Two-window concurrent Settings saves & unread recovery:
 *    Exhaustively runs all 36 ordered pairs (3 initial states x 4 first ops x 3 distinct second ops)
 *    across initial states { [], ["protRootA"], "unread" } and two concurrent windows.
 */

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()?.();
});

const FOLDER_MIME = "application/vnd.google-apps.folder";

async function signedInWorld() {
  const world = await googleWorld(cleanup);
  await world.integrations.signIn("google", { noticeAccepted: true });
  await probeArrived(world);
  return world;
}

describe("protected Drive folders bounded ordering checks", () => {
  it("satisfies bounded confirmation, move-while-waiting, and sheet-continuation ordering across all 16 interleavings", async () => {
    const world = await signedInWorld();
    const now = new Date(world.clock.now).toISOString();
    world.google.files.set("protRootA", {
      id: "protRootA",
      title: "Protected A",
      mimeType: FOLDER_MIME,
      owner: "ada.park@gmail.com",
      modifiedTime: now,
      parentId: MY_DRIVE_ROOT_ID,
    });
    world.google.files.set("openRoot", {
      id: "openRoot",
      title: "Open Root",
      mimeType: FOLDER_MIME,
      owner: "ada.park@gmail.com",
      modifiedTime: now,
      parentId: MY_DRIVE_ROOT_ID,
    });
    world.integrations.setProtectedDriveFolders("google", ["protRootA"], []);
    const task = world.integrations.forTask("task-1");

    const actions = ["update_file", "create_spreadsheet"] as const;
    let casesRun = 0;

    for (const actionKind of actions) {
      for (const elicitMeta of [false, true]) {
        for (const elicitWrite of [false, true]) {
          for (const moveUnderProtected of [false, true]) {
            casesRun += 1;
            const tag = `${actionKind}/meta=${elicitMeta}/write=${elicitWrite}/move=${moveUnderProtected}`;
            world.google.knobs.confirm.clear();
            if (elicitMeta) world.google.knobs.confirm.add("get_file_metadata");
            const writeTool = actionKind === "update_file" ? "update_file" : "update_spreadsheet";
            if (elicitWrite) world.google.knobs.confirm.add(writeTool);

            const targetId = `ordFile_${casesRun}`;
            const sheetTitle = `OrdSheet_${casesRun}`;
            world.google.files.set(targetId, {
              id: targetId,
              title: `initial_${casesRun}.txt`,
              mimeType: "text/plain",
              owner: "ada.park@gmail.com",
              modifiedTime: now,
              parentId: "openRoot",
            });

            const createsBefore = world.google
              .calls("drive")
              .filter((c) => c.tool === "create_file").length;

            if (moveUnderProtected && !elicitMeta && !elicitWrite && actionKind === "update_file") {
              const f = world.google.files.get(targetId);
              if (f) f.parentId = "protRootA";
            }

            const first =
              actionKind === "update_file"
                ? await task.call(
                    "Google",
                    "update_file",
                    { id: targetId, title: `renamed_${casesRun}.txt` },
                    undefined,
                    `Bounded ordering check ${tag}`,
                  )
                : await task.call(
                    "Google",
                    "create_spreadsheet",
                    {
                      title: sheetTitle,
                      folder: moveUnderProtected && !elicitWrite ? "protRootA" : "openRoot",
                      tabs: ["T1"],
                      rows: [["k", casesRun]],
                    },
                    undefined,
                    `Bounded ordering check ${tag}`,
                  );

            const waitingAsk = () =>
              (world.tasks.get("task-1")?.delivery?.writeAsks ?? []).find(
                (a) => a.sentAt === undefined,
              ) as IntegrationAsk | undefined;

            let moved = false;
            let finalState: "ran" | "refused" = first.refused ? "refused" : "ran";
            if (first.refused && waitingAsk()) {
              for (let step = 0; step < 24; step += 1) {
                const nextAsk = waitingAsk();
                if (!nextAsk) break;
                const toolAsked = nextAsk.confirm?.tool;
                if (moveUnderProtected && !moved) {
                  if (
                    actionKind === "update_file" &&
                    (toolAsked === "update_file" || !elicitWrite)
                  ) {
                    const f = world.google.files.get(targetId);
                    if (f) f.parentId = "protRootA";
                    moved = true;
                  } else if (
                    actionKind === "create_spreadsheet" &&
                    toolAsked === "update_spreadsheet"
                  ) {
                    const sheet = [...world.google.files.values()].find(
                      (f) => f.title === sheetTitle,
                    );
                    if (sheet) sheet.parentId = "protRootA";
                    moved = true;
                  }
                }
                const res = await world.integrations.sendAsk(
                  "task-1",
                  nextAsk.id,
                  "once",
                  "ALLOW_ONCE",
                );
                if (res.outcome.kind === "ran") {
                  finalState = "ran";
                  break;
                }
                if (res.outcome.kind === "refused" && !waitingAsk()) {
                  finalState = "refused";
                  break;
                }
              }
            }

            if (moveUnderProtected) {
              expect(finalState, tag).toBe("refused");
              if (actionKind === "update_file") {
                expect(world.google.files.get(targetId)?.title, tag).toBe(
                  `initial_${casesRun}.txt`,
                );
              } else {
                const sheet = [...world.google.files.values()].find((f) => f.title === sheetTitle);
                if (sheet) {
                  expect(
                    sheet.tabs?.map((t) => t.title),
                    tag,
                  ).toEqual(["Sheet1"]);
                  expect(sheet.tabs?.[0]?.rows, tag).toEqual([]);
                }
                expect(
                  world.google.calls("drive").filter((c) => c.tool === "create_file").length -
                    createsBefore,
                  tag,
                ).toBeLessThanOrEqual(1);
              }
            } else {
              expect(finalState, tag).toBe("ran");
              if (actionKind === "update_file") {
                expect(world.google.files.get(targetId)?.title, tag).toBe(
                  `renamed_${casesRun}.txt`,
                );
              } else {
                const sheet = [...world.google.files.values()].find((f) => f.title === sheetTitle);
                expect(
                  sheet?.tabs?.map((t) => t.title),
                  tag,
                ).toEqual(["T1"]);
                expect(sheet?.tabs?.[0]?.rows, tag).toEqual([["k", casesRun]]);
                expect(
                  world.google.calls("drive").filter((c) => c.tool === "create_file").length -
                    createsBefore,
                  tag,
                ).toBe(1);
              }
            }
          }
        }
      }
    }
    expect(casesRun).toBe(16);
  });

  it("preserves optimistic concurrency across all 36 bounded two-window Settings save interleavings", async () => {
    const world = await signedInWorld();
    const sidecarPath = join(world.dir, "protected-drive-folders.json");

    type Snapshot = readonly string[] | "unread";
    type Op = { name: string; next: (snap: Snapshot) => readonly string[] };
    const OPS: readonly Op[] = [
      {
        name: "addA",
        next: (s) => (s === "unread" ? ["protRootA"] : [...new Set([...s, "protRootA"])]),
      },
      {
        name: "addB",
        next: (s) => (s === "unread" ? ["protRootB"] : [...new Set([...s, "protRootB"])]),
      },
      {
        name: "removeA",
        next: (s) => (s === "unread" ? [] : s.filter((id) => id !== "protRootA")),
      },
      {
        name: "clearAll",
        next: () => [],
      },
    ];
    const INITIALS: readonly Snapshot[] = [[], ["protRootA"], "unread"];

    let checked = 0;
    for (const initial of INITIALS) {
      for (const firstOp of OPS) {
        for (const secondOp of OPS) {
          if (firstOp.name === secondOp.name) continue;
          checked += 1;
          const tag = `init=${JSON.stringify(initial)}/${firstOp.name}->${secondOp.name}`;
          if (initial === "unread") {
            writeFileSync(sidecarPath, "{corrupt", { mode: 0o600 });
          } else {
            const cur = world.integrations.protectedDriveFolders("google");
            world.integrations.setProtectedDriveFolders("google", initial, cur);
          }

          const snap1 = world.integrations.protectedDriveFolders("google");
          const snap2 = world.integrations.protectedDriveFolders("google");
          expect(snap1, tag).toEqual(initial);
          expect(snap2, tag).toEqual(initial);

          const next1 = firstOp.next(snap1);
          const next2 = secondOp.next(snap2);

          world.integrations.setProtectedDriveFolders("google", next1, snap1);
          const after1 = world.integrations.protectedDriveFolders("google");
          expect(after1, tag).toEqual(next1);

          const stateChanged =
            snap2 === "unread" ||
            after1 === "unread" ||
            after1.length !== snap2.length ||
            after1.some((id, idx) => id !== snap2[idx]);

          const pushesBefore = world.pushed.length;
          if (stateChanged) {
            expect(
              () => world.integrations.setProtectedDriveFolders("google", next2, snap2),
              tag,
            ).toThrow(ProtectedDriveFoldersConflictError);
            expect(world.integrations.protectedDriveFolders("google"), tag).toEqual(after1);
            expect(world.pushed.length, tag).toBeGreaterThan(pushesBefore);
          } else {
            world.integrations.setProtectedDriveFolders("google", next2, snap2);
            expect(world.integrations.protectedDriveFolders("google"), tag).toEqual(next2);
          }
        }
      }
    }
    expect(checked).toBe(36);
  });
});
