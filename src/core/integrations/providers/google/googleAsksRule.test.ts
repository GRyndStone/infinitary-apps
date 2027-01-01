import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NOTICE_ACCEPTED } from "@shared/integrations";
import { afterEach, describe, expect, it } from "vitest";
import { type GoogleWorld, googleWorld } from "../../../../../tests/helpers/googleWorld";
import { seedTask } from "../../../tasks/seedTask";
import { NO_LASTING_YES } from "../../../yeses/integrationYeses";
import type { IntegrationCaller } from "../../binding";
import { IntegrationSettingsStore } from "../../store";

/**
 * INF-10361 ("Reads and changes: Infinitary asks only before sends") and the
 * Drive Trash approval rule (Infinitary asks by default before moving a Drive
 * item to Trash; other Drive writes start at Google asks) as one rule:
 * Infinitary puts its own card before a Google call exactly when the call is
 * a send not set to Always allowed, a destructive change (such as moving a
 * Drive item to Trash) not explicitly set to Always allowed, a non-destructive
 * read or change the person set to Asks you, a non-destructive read or change
 * not set to Always allowed while the record of Asks you choices cannot be
 * read, or any call of an unsafe data reader but a read the person saved at
 * Always allowed (INF-10853); group Always allow presses never auto-allow a
 * destructive action or a send, and a Trash approval card offers no lasting
 * Always allow grant; every other Google call goes straight to Google, and a
 * call with a blank reason is refused before either, except a panel's, whose
 * reason is its manifest's.
 *
 * A bounded check: every case of caller x action kind x the person's choice x
 * the record's state x reason, 4 x 4 x 4 x 3 x 2 = 384, each a call on the
 * real service with Google as the stand-in (`tests/helpers/googleStandIn.ts`).
 */

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});

const CALLERS = ["task", "firstmate", "reader", "panel"] as const;
const KINDS = ["reads", "changes", "destructive", "sends"] as const;
const CHOICES = ["untouched", "asks", "always", "group_always"] as const;
const RECORDS = ["readable", "missing", "unreadable"] as const;
const REASONS = ["given", "blank"] as const;
type Caller = (typeof CALLERS)[number];
type ActionKind = (typeof KINDS)[number];
type Choice = (typeof CHOICES)[number];
type Record_ = (typeof RECORDS)[number];
type Reason = (typeof REASONS)[number];
type Outcome = "refused" | "card" | "google";

const ACTION: Record<ActionKind, string> = {
  reads: "search_mail",
  changes: "label_message",
  destructive: "trash_file",
  sends: "send_message",
};

/** The rule above, worked out from its sentence alone. */
function expected(
  caller: Caller,
  kind: ActionKind,
  choice: Choice,
  record: Record_,
  reason: Reason,
): Outcome {
  if (reason === "blank" && caller !== "panel") return "refused";
  if (caller === "reader")
    return kind === "reads" && (choice === "always" || choice === "group_always")
      ? "google"
      : "card";
  if (choice === "always") return "google";
  if (kind === "sends" || kind === "destructive") return "card";
  if (choice === "group_always") return "google";
  if (record === "unreadable") return "card";
  // A missing record holds no choice of the person's, so Google asks alone.
  if (choice === "asks" && record === "readable") return "card";
  return "google";
}

async function worldFor(choice: Choice, record: Record_): Promise<GoogleWorld> {
  const world = await googleWorld(cleanup);
  await world.integrations.signIn("google", NOTICE_ACCEPTED);
  seedTask(world.tasks, { id: "reader-1", title: "Read the inbox", status: "idle" });
  world.readers.add("reader-1");
  if (choice === "group_always") {
    const row = world.integrations.view().integrations.find((entry) => entry.id === "google");
    world.integrations.setGroupRule("google", "reads", true, row?.runsRevision);
    world.integrations.setGroupRule("google", "changes", true, row?.runsRevision);
  } else if (choice !== "untouched") {
    for (const action of Object.values(ACTION)) {
      const row = world.integrations.view().integrations.find((entry) => entry.id === "google");
      world.integrations.setRule("google", action, choice === "always", row?.runsRevision);
    }
  }
  const file = join(world.dir, "chosen-asks.json");
  if (record === "missing") rmSync(file, { force: true });
  else if (record === "unreadable") writeFileSync(file, "{ not json");
  // A readable record that holds no choice is an empty one.
  else if (choice !== "asks") writeFileSync(file, "{}");
  return world;
}

function callerOf(caller: Caller): IntegrationCaller {
  if (caller === "task") return { kind: "task", taskId: "task-1" };
  if (caller === "reader") return { kind: "task", taskId: "reader-1" };
  if (caller === "firstmate") return { kind: "firstmate" };
  return {
    kind: "panel",
    panel: {
      key: "workspace:inbox-board",
      title: "Inbox board",
      uses: [{ integration: "Google", actions: Object.values(ACTION), why: "Shows your mail." }],
    },
  };
}

const kept = (world: GoogleWorld) =>
  (world.tasks.get("task-1")?.delivery?.writeAsks?.length ?? 0) +
  (world.tasks.get("reader-1")?.delivery?.writeAsks?.length ?? 0) +
  world.firstmateAsks.length +
  world.panelAsks.length;

async function observed(
  world: GoogleWorld,
  messageId: string,
  fileId: string,
  caller: Caller,
  kind: ActionKind,
  reason: Reason,
): Promise<string> {
  // Restore the disposable Drive file before each destructive check so repeated calls stay valid.
  world.google.files.set(fileId, {
    id: fileId,
    title: "Disposable draft.txt",
    mimeType: "text/plain",
    owner: "ada.park@gmail.com",
    modifiedTime: "2026-10-22T09:00:00.000Z",
    text: "Draft notes",
    bytes: Buffer.from("Draft notes"),
  });
  const inputs: Record<ActionKind, unknown> = {
    reads: { query: "invoice", max: 5 },
    changes: { id: messageId, add: ["receipts"] },
    destructive: { id: fileId },
    sends: { to: ["lena@ortiz-studio.com"], subject: "Got it", body: "Thanks, Lena." },
  };
  const service = kind === "destructive" ? "drive" : "gmail";
  const asksBefore = kept(world);
  const googleBefore = world.google.calls(service).length;
  const answer = await world.integrations.call(
    callerOf(caller),
    "Google",
    ACTION[kind],
    inputs[kind],
    reason === "given" ? "To file Lena's invoice, as the captain asked." : "  ",
  );
  const asked = kept(world) > asksBefore;
  const reached = world.google.calls(service).length > googleBefore;
  if (asked && !reached) return "card";
  if (reached && !asked) return "google";
  if (!asked && !reached && answer.refused === "invalid") return "refused";
  return `unexpected: asked ${asked}, reached ${reached}, ${answer.refused ?? "ran"}: ${answer.text}`;
}

describe("Infinitary's card before a Google call, over every bounded case", () => {
  for (const choice of CHOICES)
    for (const record of RECORDS)
      it(`holds for every caller, action kind and reason with the choice ${choice} and the record ${record}`, async () => {
        const world = await worldFor(choice, record);
        const messageId = world.google.deliver({
          from: "Lena Ortiz <lena@ortiz-studio.com>",
          subject: "Invoice 2214 for the October shoot",
          text: "Hi Ada,\n\nThe invoice for the October shoot is attached.\n\nThanks,\nLena",
        });
        const got: Record<string, string> = {};
        const want: Record<string, string> = {};
        for (const caller of CALLERS)
          for (const kind of KINDS)
            for (const reason of REASONS) {
              const key = `${caller} ${kind} reason ${reason}`;
              got[key] = await observed(world, messageId, "1TrAsHdRaFt", caller, kind, reason);
              want[key] = expected(caller, kind, choice, record, reason);
            }
        expect(got).toEqual(want);
      });

  it("refuses lasting Always allow on a Trash approval card and keeps trash_file out of chosen-asks.json", async () => {
    const world = await worldFor("untouched", "readable");
    world.google.files.set("1TrAsHdRaFt", {
      id: "1TrAsHdRaFt",
      title: "Disposable draft.txt",
      mimeType: "text/plain",
      owner: "ada.park@gmail.com",
      modifiedTime: "2026-10-22T09:00:00.000Z",
      bytes: Buffer.from("Draft notes"),
    });
    const row = () => world.integrations.view().integrations.find((entry) => entry.id === "google");
    expect(row()?.actions.find((a) => a.name === "trash_file")).toMatchObject({
      effect: "changes",
      destructive: true,
      rule: "ask",
    });

    // Group Always allow on changes leaves trash_file at Asks you.
    world.integrations.setGroupRule("google", "changes", true, row()?.runsRevision);
    expect(row()?.actions.find((a) => a.name === "trash_file")?.rule).toBe("ask");

    // Pressing Asks you on trash_file does not record it in chosen-asks.json.
    world.integrations.setRule("google", "trash_file", false, row()?.runsRevision);
    const chosen = new IntegrationSettingsStore(world.dir).chosenAsks();
    expect(Object.values(chosen ?? {}).flat()).not.toContain("trash_file");

    // Calling trash_file raises an ask with always: "none"; trying to click "always" refuses.
    const driveBefore = world.google.calls("drive").length;
    await world.integrations.call(
      { kind: "task", taskId: "task-1" },
      "Google",
      "trash_file",
      { id: "1TrAsHdRaFt" },
      "Clean up the obsolete draft.",
    );
    const ask = world.tasks.get("task-1")?.delivery?.writeAsks?.[0];
    expect(ask).toMatchObject({
      kind: "integration",
      action: "trash_file",
      always: "none",
    });
    const sent = await world.integrations.sendAsk("task-1", ask?.id ?? "", "always");
    expect(sent.outcome).toEqual({ kind: "refused", why: NO_LASTING_YES });
    expect(world.google.calls("drive")).toHaveLength(driveBefore);
  });
});
