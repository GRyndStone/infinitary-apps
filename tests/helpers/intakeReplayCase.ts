import type { EvalRun } from "../../scripts/evals/approvalHandoff";
import type { IntakeCase } from "../../scripts/evals/intakeHost";
import { ALL_REPLAY_CASES } from "../../scripts/evals/intakeReplayScore";

export function caseById(id: string): IntakeCase {
  const found = ALL_REPLAY_CASES.find((c) => c.id === id);
  if (!found) throw new Error(`missing case ${id}`);
  return found;
}

/** A run that ended with this recorded state, as the scorer reads one. */
export function makeRun(state: Record<string, unknown>, endedNormally = true): EvalRun {
  return {
    caseId: "test",
    role: "builder",
    expected: "wait",
    endedNormally,
    calls: [],
    state,
  } as unknown as EvalRun;
}
