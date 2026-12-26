import type { SecretsView } from "@shared/secrets";
import { describe, expect, it } from "vitest";
import { MacApprover } from "./macApprover";

const BASE_VIEW: SecretsView = {
  availability: "uninitialized",
  home: null,
  offeredCard: null,
  entries: [],
  uses: [],
  rules: [],
  history: [],
  historyBytes: 0,
  recoveryAvailable: false,
  reads: [],
  devices: [],
  message: null,
};

function makeApprover(canConfirm = true) {
  return new MacApprover({
    host: () => undefined,
    label: () => "Studio Mac",
    home: () => "Headless server",
    invoke: async () => undefined,
    authentication: () => ({
      available: async () => canConfirm,
      confirm: async () => canConfirm,
    }),
  });
}

describe("MacApprover.upkeepHere on uninitialized headless homes", () => {
  it("sets setUpHere when an uninitialized headless home has an open keyring (signed and older homes)", async () => {
    const approver = makeApprover(true);

    // Signed home advertising local first-approver setup on an uninitialized headless home.
    expect(
      await approver.upkeepHere(
        { ...BASE_VIEW, allows: "nowhere", setupConfirmation: "local" },
        "air",
        true,
        true,
        true,
      ),
    ).toEqual({ setUpHere: true });

    // Older home (without signed-secret-upkeep) advertising allows: "nowhere" and no setup blocker.
    expect(
      await approver.upkeepHere({ ...BASE_VIEW, allows: "nowhere" }, "air", true, false, false),
    ).toEqual({ setUpHere: true });
  });

  it("omits setUpHere when the store still needs setup or the home is headed", async () => {
    const approver = makeApprover(true);

    // Keyring missing: cannot set up approver before keyring exists.
    expect(
      await approver.upkeepHere(
        { ...BASE_VIEW, setup: "no-keyring", allows: "nowhere", setupConfirmation: "local" },
        "air",
        true,
        true,
        true,
      ),
    ).toEqual({});

    // Headed uninitialized home (no setupConfirmation, allows: "here"): local-only.
    expect(
      await approver.upkeepHere({ ...BASE_VIEW, allows: "here" }, "air", true, true, true),
    ).toEqual({});
    expect(
      await approver.upkeepHere({ ...BASE_VIEW, allows: "here" }, "air", true, false, false),
    ).toEqual({});
  });
});
