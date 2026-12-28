import type { SecretsView } from "@shared/secrets";
import { describe, expect, it } from "vitest";
import { openForApprovals } from "./PhoneApprovals";

const BASE: SecretsView = {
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

describe("openForApprovals", () => {
  it("shows approver controls when storage is available", () => {
    const view: SecretsView = { ...BASE, availability: "available", home: "h1" };
    expect(openForApprovals(view)).toBe(view);
  });

  it("shows approver controls for a controlling computer on an uninitialized headless home with an unlocked keyring", () => {
    const view: SecretsView = {
      ...BASE,
      availability: "uninitialized",
      allows: "nowhere",
      setUpHere: true,
    };
    expect(openForApprovals(view)).toBe(view);
  });

  it("hides approver controls while a keyring is missing, storage is locked, or this computer cannot set up", () => {
    expect(
      openForApprovals({
        ...BASE,
        availability: "uninitialized",
        setup: "no-keyring",
        setUpHere: true,
      }),
    ).toBeNull();
    expect(openForApprovals({ ...BASE, availability: "uninitialized" })).toBeNull();
    expect(openForApprovals({ ...BASE, availability: "locked", setUpHere: true })).toBeNull();
    expect(openForApprovals(null)).toBeNull();
  });
});
