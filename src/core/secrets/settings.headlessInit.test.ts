import { generateKeyPairSync } from "node:crypto";
import * as m from "@shared/i18n/messages.generated";
import { SECRETS_CREW_OFF_WORDS, type SecretEntryInput } from "@shared/secrets";
import { describe, expect, it, vi } from "vitest";
import { disposableCustody, standInKeyring } from "../../../tests/helpers/disposableCustody";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { asAView } from "../askedFromAView";
import { SECRET_APPROVER_FROM_CONTROLLER, SIGNED_SECRET_UPKEEP } from "./fromAWindow";
import { ProtectedSecrets } from "./protected";
import { SecretsSettings } from "./settings";

const HOME_NAME = "Headless server";
const AIR = "paired-macbook-air";
const PASSWORD = "invented-keyring-password";
const INPUT: SecretEntryInput = {
  label: "Staging deploy token",
  value: "invented-staging-value",
  expectedVersion: 0,
  expectedRevision: null,
  environment: "staging",
};

function approvalKey(): string {
  return generateKeyPairSync("ec", { namedCurve: "prime256v1" })
    .publicKey.export({ format: "der", type: "spki" })
    .toString("base64");
}

function fixture(options: { screen?: boolean; canConfirm?: boolean } = {}) {
  const dir = scratchDir("secrets-headless-init-");
  const custody = disposableCustody();
  const keyring = standInKeyring(custody, PASSWORD);
  const canConfirm = options.canConfirm ?? false;
  const prompt = vi.fn(async () => {
    custody.state = "open";
    return true;
  });
  const settings = new SecretsSettings({
    open: (initialize) =>
      ProtectedSecrets.open({
        dir,
        custody,
        initialize,
        environment: () => ({}),
        authentication: {
          available: async () => canConfirm,
          confirm: async () => canConfirm,
        },
      }),
    unlock: prompt,
    keyringPassword: keyring,
    ...(options.screen === undefined ? {} : { screen: async () => options.screen === true }),
    raise: () => {},
    withdraw: () => {},
    changed: () => {},
    homeName: () => HOME_NAME,
    computerName: (device) => (device === AIR ? "MacBook Air" : undefined),
    controller: (device) => device === AIR,
  });
  const fromAir = <T>(work: () => T): T =>
    asAView(work, { view: AIR, changes: [SECRET_APPROVER_FROM_CONTROLLER] });
  return { custody, keyring, prompt, settings, fromAir };
}

describe("Headless Linux remote Secrets initialization", () => {
  it("initializes Secrets to available immediately after a paired window creates the login keyring", async () => {
    const f = fixture({ screen: false, canConfirm: false });
    f.custody.lacks = "no-keyring";

    const before = await f.fromAir(() => f.settings.view());
    expect(before.availability).toBe("uninitialized");
    expect(before.setup).toBe("no-keyring");
    expect(before.keyringPassword).toBe(true);

    const after = await f.fromAir(() =>
      f.settings.action({ kind: "unlock", password: { value: "chosen-password", create: true } }),
    );
    expect(after.message).toBeNull();
    expect(after.setup).toBeUndefined();
    expect(after.availability).toBe("available");
    expect(after.home).toBeTruthy();
    expect(after.keyringPassword).toBeUndefined();
    expect(f.prompt).not.toHaveBeenCalled();

    // Follow-up read stays available, ready for approver enrollment and hidden integration keys.
    expect((await f.fromAir(() => f.settings.view())).availability).toBe("available");
  });

  it("initializes Secrets to available when a paired window unlocks an empty existing keyring", async () => {
    const f = fixture({ screen: false, canConfirm: false });
    f.custody.state = "locked";

    const after = await f.fromAir(() =>
      f.settings.action({ kind: "unlock", password: { value: PASSWORD, create: false } }),
    );
    expect(after.message).toBeNull();
    expect(after.availability).toBe("available");
    expect(after.home).toBeTruthy();
    expect(f.prompt).not.toHaveBeenCalled();
  });

  it("initializes an uninitialized headless home when a controlling computer turns on approver setup", async () => {
    const f = fixture({ screen: false, canConfirm: false });
    expect((await f.fromAir(() => f.settings.view())).availability).toBe("uninitialized");

    const asked = await f.fromAir(() => f.settings.action({ kind: "ask-phone", paired: AIR }));
    expect(asked.message).toBeNull();
    expect(asked.availability).toBe("available");
    expect(asked.phones).toEqual([{ paired: AIR, state: "waiting" }]);

    // Enrollment + controller confirmation succeed on the newly initialized protected authority.
    const key = approvalKey();
    await f.fromAir(() => f.settings.enroll({ device: "air-key", label: "MacBook Air", key }));
    const offered = (await f.fromAir(() => f.settings.approvals("air-key"))).confirmHere;
    const pass = offered?.[0]?.pass ?? "";
    expect(pass).toBeTruthy();
    expect(await f.fromAir(() => f.settings.confirmEnrollment({ pass }))).toEqual({ saved: true });
    expect((await f.fromAir(() => f.settings.view())).devices).toEqual([
      expect.objectContaining({ device: "air-key", label: "MacBook Air", paired: AIR }),
    ]);
  });

  it("does not initialize when no keyring exists yet during ask-phone", async () => {
    const f = fixture({ screen: false, canConfirm: false });
    f.custody.lacks = "no-keyring";

    const asked = await f.fromAir(() => f.settings.action({ kind: "ask-phone", paired: AIR }));
    expect(asked.availability).toBe("uninitialized");
    expect(asked.setup).toBe("no-keyring");
  });

  it("advertises setupConfirmation only for uninitialized headless homes with an open keyring and refuses remote ask-phone on headed homes", async () => {
    const headless = fixture({ screen: false, canConfirm: false });
    const headlessView = await asAView(() => headless.settings.view(), {
      view: AIR,
      changes: [SECRET_APPROVER_FROM_CONTROLLER, SIGNED_SECRET_UPKEEP],
    });
    expect(headlessView.availability).toBe("uninitialized");
    expect(headlessView.setupConfirmation).toBe("local");

    headless.custody.lacks = "no-keyring";
    const missingKeyringView = await asAView(() => headless.settings.view(), {
      view: AIR,
      changes: [SECRET_APPROVER_FROM_CONTROLLER, SIGNED_SECRET_UPKEEP],
    });
    expect(missingKeyringView.setupConfirmation).toBeUndefined();

    for (const screen of [true, undefined] as const) {
      const headed = fixture({ screen, canConfirm: true });
      const headedView = await asAView(() => headed.settings.view(), {
        view: AIR,
        changes: [SECRET_APPROVER_FROM_CONTROLLER, SIGNED_SECRET_UPKEEP],
      });
      expect(headedView.setupConfirmation).toBeUndefined();
      const refused = await headed.fromAir(() =>
        headed.settings.action({ kind: "ask-phone", paired: AIR }),
      );
      expect(refused.availability).toBe("uninitialized");
      expect(refused.phones).toEqual([]);
    }
  });

  it("never remotely initializes a headed home through unlock with password (including already-unlocked empty keyrings)", async () => {
    for (const screen of [true, undefined] as const) {
      // Missing keyring created via password on a headed home still leaves Secrets uninitialized until local init.
      const noKeyring = fixture({ screen, canConfirm: true });
      noKeyring.custody.lacks = "no-keyring";
      const created = await noKeyring.fromAir(() =>
        noKeyring.settings.action({
          kind: "unlock",
          password: { value: "chosen-password", create: true },
        }),
      );
      expect(created.message).toBeNull();
      expect(created.availability).toBe("uninitialized");

      // Already-unlocked empty keyring on a headed home cannot be initialized remotely with any dummy password.
      const alreadyUnlocked = fixture({ screen, canConfirm: true });
      const tried = await alreadyUnlocked.fromAir(() =>
        alreadyUnlocked.settings.action({
          kind: "unlock",
          password: { value: "dummy-password", create: false },
        }),
      );
      expect(tried.availability).toBe("uninitialized");
    }

    // Even on a headless home, a dummy password unlock on an already-unlocked empty keyring does not initialize custody.
    const headlessUnlocked = fixture({ screen: false, canConfirm: false });
    const headlessTried = await headlessUnlocked.fromAir(() =>
      headlessUnlocked.settings.action({
        kind: "unlock",
        password: { value: "dummy-password", create: false },
      }),
    );
    expect(headlessTried.availability).toBe("uninitialized");
  });

  it("allows remote put initialization only on headless homes when allowed (never mutating custody on crew-off refusal) and keeps headed homes local-only", async () => {
    // Headless home with no approver yet: refuses crew-unusable secret honestly WITHOUT mutating custody.
    const headlessNoApprover = fixture({ screen: false, canConfirm: false });
    const refused = await headlessNoApprover.fromAir(() => headlessNoApprover.settings.put(INPUT));
    expect(refused.availability).toBe("uninitialized");
    expect(refused.message).toBe(SECRETS_CREW_OFF_WORDS.refused);

    // Sending a replacing put() against an uninitialized headless nowhere home also cannot bypass the guard.
    const refusedReplace = await headlessNoApprover.fromAir(() =>
      headlessNoApprover.settings.put({
        ...INPUT,
        ref: "staging-deploy-token",
        expectedVersion: 1,
        expectedRevision: "a".repeat(64),
      }),
    );
    expect(refusedReplace.availability).toBe("uninitialized");

    // Headless home that can allow uses initializes and saves cleanly from a paired window.
    const headlessAllowed = fixture({ screen: false, canConfirm: true });
    const saved = await headlessAllowed.fromAir(() => headlessAllowed.settings.put(INPUT));
    expect(saved.availability).toBe("available");
    expect(saved.entries.map((entry) => entry.label)).toEqual([INPUT.label]);

    // Headed home (screen: true) and Mac home (screen: undefined): stay uninitialized with ONLY_THERE.
    for (const screen of [true, undefined] as const) {
      const headed = fixture({ screen, canConfirm: true });
      const view = await headed.fromAir(() => headed.settings.put(INPUT));
      expect(view.availability).toBe("uninitialized");
      expect(view.message).toBe(m.settingsSecretsOnlyThere({ mac: HOME_NAME }));
    }
  });
});
