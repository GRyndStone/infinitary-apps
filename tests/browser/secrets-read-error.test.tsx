import { expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import type { ThisMac } from "../../src/shared/devices";
import * as m from "../../src/shared/i18n/messages.generated";
import { SECRETS_WORDS, type SecretsView } from "../../src/shared/secrets";
import { fakeBridge } from "./bridge";
import { freshHome } from "./freshHome";
import { openSize, openWindow } from "./window";

const VIEW_HOME: ThisMac = {
  role: "view",
  name: "Linux PC",
  address: "192.168.1.20",
  joinedAt: Date.now() - 3_600_000,
  contact: "in-reach",
  readOnly: null,
  heardAt: Date.now(),
  caughtUp: 0,
};

// Matches the serialized ZodError thrown across Electron IPC when a strict client
// rejects an unexpected SecretsView payload (avoids importing `zod` into the
// browser test page, where `browserLibraries()` keeps dependencies pre-bundled).
const STRICT_SCHEMA_IPC_ERROR = new Error(
  'Error invoking remote method \'inf:secrets:view\': ZodError: [{"code":"unrecognized_keys","keys":["alwaysAllowed"],"path":[],"message":"Unrecognized key: \\"alwaysAllowed\\""}]',
);

const VERSION_REFUSAL_IPC_ERROR = new Error(
  "Error invoking remote method 'inf:secrets:view': inf:secrets:view only reads from a home on 11.0.0 until it is updated.",
);

// openWindow defines non-configurable window.infinitary once per browser file,
// so all paired SecretsTab transitions run sequentially in one live window.
test("Settings -> Secrets handles initial schema failure, post-load read retry over action error, and headless remoteInitHere first save", async () => {
  await openSize();
  const home = freshHome();
  const freshView = home["inf:secrets:view"] as SecretsView;
  let readFailure: Error | null = STRICT_SCHEMA_IPC_ERROR;
  let currentView: SecretsView = {
    ...freshView,
    availability: "available",
    home: "home-1",
    uses: [
      {
        request: "use-1",
        state: "waiting",
        reason: "Run deploy",
        recipient: "deploy",
        facts: [],
        secrets: [],
        shortReadEligible: false,
        expires: null,
      },
    ],
  };
  let savedLabel: string | null = null;

  const bridge = fakeBridge({
    ...home,
    "inf:devices:this-mac": VIEW_HOME,
    "inf:secrets:shown": { shown: true },
    "inf:secrets:view": () => {
      if (readFailure) throw readFailure;
      return currentView;
    },
    "inf:secrets:action": () => {
      throw new Error("storage action failed");
    },
    "inf:secrets:entry": (input: { label: string; environment: string }) => {
      savedLabel = input.label;
      currentView = {
        ...freshView,
        availability: "available",
        home: "home-headless-1",
        allows: "here",
        entries: [
          {
            ref: "staging-deploy-token",
            label: input.label,
            version: 1,
            revision: "a".repeat(64),
            updatedAt: Date.now(),
            environment: input.environment,
            lastRequest: null,
          },
        ],
      };
      return {
        ...currentView,
        message: SECRETS_WORDS.saved,
        saved: { ref: "staging-deploy-token", version: 1 },
      };
    },
  });

  await openWindow(bridge);
  await userEvent.click(page.getByRole("button", { name: m.shellTopBarSettings(), exact: true }));
  await userEvent.click(page.getByRole("tab", { name: m.panelSettingsSecrets(), exact: true }));

  const secretsSection = () => document.querySelector(".fm-secrets") as HTMLElement;
  const alertText = () => document.querySelector(".fm-secrets [role='alert']")?.textContent ?? "";

  // 1. Initial read fails with schema mismatch: load-failed copy (neither storage unavailable nor newer-version),
  //    never stuck on Reading Secrets, and offers Refresh to recover.
  await expect.poll(alertText).toBe(m.settingsSaveLoadFailed());
  expect(alertText()).not.toBe(SECRETS_WORDS.unavailable);
  expect(alertText()).not.toBe(m.viewPillNewer({ name: "Linux PC" }));
  expect(secretsSection().textContent).not.toContain(m.settingsSecretsReading());

  readFailure = null;
  await userEvent.click(
    page
      .elementLocator(secretsSection())
      .getByRole("button", { name: m.settingsSecretsRefresh(), exact: true }),
  );
  await expect.poll(() => document.querySelector("[data-secrets-keys]")).not.toBeNull();
  expect(alertText()).toBe("");

  // 2. After initial load: trigger an action error, then fail a subsequent read with a negotiated
  //    version refusal. The read error must supersede the prior action error AND show Refresh even
  //    though prior view data is loaded, then recover on Refresh without leaving Settings.
  const cancelRequest = page
    .elementLocator(secretsSection())
    .getByRole("button", { name: m.settingsSecretsCancelRequest(), exact: true });
  await expect.element(cancelRequest).toBeVisible();
  await userEvent.click(cancelRequest);
  await expect.poll(alertText).toBe(SECRETS_WORDS.unavailable);

  readFailure = VERSION_REFUSAL_IPC_ERROR;
  bridge.push("inf:secrets:changed", {});
  await expect.poll(alertText).toBe(m.viewPillNewer({ name: "Linux PC" }));
  const refreshAfterLoad = page
    .elementLocator(secretsSection())
    .getByRole("button", { name: m.settingsSecretsRefresh(), exact: true });
  await expect.element(refreshAfterLoad).toBeVisible();

  readFailure = null;
  currentView = {
    ...freshView,
    availability: "uninitialized",
    home: null,
    allows: "here",
    remoteInitHere: true,
  };
  await userEvent.click(refreshAfterLoad);
  await expect.poll(alertText).toBe("");

  // 3. On an eligible uninitialized headless home (remoteInitHere: true), Add secret is enabled
  //    and saves the first secret through the UI; headed (no remoteInitHere) and crew-off
  //    (allows: "nowhere") views keep Add secret disabled.
  const addButton = () => document.querySelector<HTMLButtonElement>("[data-secret-add]");
  await expect.poll(() => addButton()).not.toBeNull();
  expect(addButton()?.disabled).toBe(false);
  expect(addButton()?.getAttribute("aria-disabled")).not.toBe("true");

  await userEvent.click(page.elementLocator(addButton() as HTMLElement));
  await userEvent.fill(page.getByLabelText(SECRETS_WORDS.name), "Staging deploy token");
  await userEvent.fill(page.getByLabelText(SECRETS_WORDS.value), "invented-secret-value");
  await userEvent.click(page.getByRole("button", { name: SECRETS_WORDS.save, exact: true }));

  await expect.poll(() => savedLabel).toBe("Staging deploy token");
  await expect
    .poll(() => document.querySelector('[data-secret-row="staging-deploy-token"]')?.textContent)
    .toContain("Staging deploy token");

  currentView = { ...freshView, availability: "uninitialized", home: null, allows: "here" };
  bridge.push("inf:secrets:changed", {});
  await expect
    .poll(() => addButton()?.getAttribute("aria-disabled") === "true" || addButton()?.disabled)
    .toBe(true);

  currentView = { ...freshView, availability: "uninitialized", home: null, allows: "nowhere" };
  bridge.push("inf:secrets:changed", {});
  await expect
    .poll(() => addButton()?.getAttribute("aria-disabled") === "true" || addButton()?.disabled)
    .toBe(true);
});
