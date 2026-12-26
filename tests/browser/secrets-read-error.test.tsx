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

test("Settings -> Secrets replaces Reading Secrets with an honest error and Refresh button on schema failure, and recovers on Refresh", async () => {
  await openSize();
  const home = freshHome();
  const freshView = home["inf:secrets:view"] as SecretsView;
  let fail: Error | null = STRICT_SCHEMA_IPC_ERROR;

  const bridge = fakeBridge({
    ...home,
    "inf:devices:this-mac": VIEW_HOME,
    "inf:secrets:shown": { shown: true },
    "inf:secrets:view": () => {
      if (fail) throw fail;
      return { ...freshView, availability: "available", home: "home-1" };
    },
  });

  await openWindow(bridge);
  await userEvent.click(page.getByRole("button", { name: m.shellTopBarSettings(), exact: true }));
  await userEvent.click(page.getByRole("tab", { name: m.panelSettingsSecrets(), exact: true }));

  const alertText = () => document.querySelector(".fm-secrets [role='alert']")?.textContent ?? "";
  await expect.poll(alertText).toBe(m.settingsSaveLoadFailed());
  expect(alertText()).not.toBe(SECRETS_WORDS.unavailable);
  expect(alertText()).not.toBe(m.viewPillNewer({ name: "Linux PC" }));
  expect(document.querySelector(".fm-secrets")?.textContent).not.toContain(
    m.settingsSecretsReading(),
  );

  // Pressing Refresh retries and renders the Secrets view once the home answers cleanly.
  fail = null;
  await userEvent.click(
    page
      .elementLocator(document.querySelector(".fm-secrets") as HTMLElement)
      .getByRole("button", { name: m.settingsSecretsRefresh(), exact: true }),
  );
  await expect.poll(() => document.querySelector("[data-secrets-keys]")).not.toBeNull();
  expect(alertText()).toBe("");
});

test("Settings -> Secrets shows Refresh and supersedes a prior action error when a read fails after initial load", async () => {
  await openSize();
  const home = freshHome();
  const freshView = home["inf:secrets:view"] as SecretsView;
  let readFailure: Error | null = null;
  let viewState: SecretsView = {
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

  const bridge = fakeBridge({
    ...home,
    "inf:devices:this-mac": VIEW_HOME,
    "inf:secrets:shown": { shown: true },
    "inf:secrets:view": () => {
      if (readFailure) throw readFailure;
      return viewState;
    },
    "inf:secrets:action": () => {
      throw new Error("storage action failed");
    },
  });

  await openWindow(bridge);
  await userEvent.click(page.getByRole("button", { name: m.shellTopBarSettings(), exact: true }));
  await userEvent.click(page.getByRole("tab", { name: m.panelSettingsSecrets(), exact: true }));

  const alertText = () => document.querySelector(".fm-secrets [role='alert']")?.textContent ?? "";

  // 1. Initial load succeeds and renders the Secrets view with a waiting use.
  await expect.poll(() => document.querySelector("[data-secrets-keys]")).not.toBeNull();
  const cancelRequest = page
    .elementLocator(document.querySelector(".fm-secrets") as HTMLElement)
    .getByRole("button", { name: m.settingsSecretsCancelRequest(), exact: true });
  await expect.element(cancelRequest).toBeVisible();

  // 2. Trigger an action error and confirm actError is shown.
  await userEvent.click(cancelRequest);
  await expect.poll(alertText).toBe(SECRETS_WORDS.unavailable);

  // 3. Subsequent read fails with a negotiated version refusal: supersedes the prior actError
  //    AND displays Refresh even though prior view data is still rendered.
  readFailure = VERSION_REFUSAL_IPC_ERROR;
  bridge.push("inf:secrets:changed", {});

  await expect.poll(alertText).toBe(m.viewPillNewer({ name: "Linux PC" }));
  const refreshButton = page
    .elementLocator(document.querySelector(".fm-secrets") as HTMLElement)
    .getByRole("button", { name: m.settingsSecretsRefresh(), exact: true });
  await expect.element(refreshButton).toBeVisible();

  // 4. Retrying via Refresh without leaving Settings recovers and clears the alert.
  readFailure = null;
  viewState = { ...freshView, availability: "available", home: "home-1" };
  await userEvent.click(refreshButton);
  await expect.poll(alertText).toBe("");
});

test("Settings -> Secrets enables Add secret on an eligible uninitialized headless home and keeps headed/crew-off homes disabled", async () => {
  await openSize();
  const home = freshHome();
  const freshView = home["inf:secrets:view"] as SecretsView;
  let currentView: SecretsView = {
    ...freshView,
    availability: "uninitialized",
    home: null,
    allows: "here",
    remoteInitHere: true,
  };
  let savedLabel: string | null = null;

  const bridge = fakeBridge({
    ...home,
    "inf:devices:this-mac": VIEW_HOME,
    "inf:secrets:shown": { shown: true },
    "inf:secrets:view": () => currentView,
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
      return { ...currentView, saved: { ref: "staging-deploy-token", version: 1 } };
    },
  });

  await openWindow(bridge);
  await userEvent.click(page.getByRole("button", { name: m.shellTopBarSettings(), exact: true }));
  await userEvent.click(page.getByRole("tab", { name: m.panelSettingsSecrets(), exact: true }));

  const addButton = () => document.querySelector<HTMLButtonElement>("[data-secret-add]");
  await expect.poll(() => addButton()).not.toBeNull();
  expect(addButton()?.disabled).toBe(false);
  expect(addButton()?.getAttribute("aria-disabled")).not.toBe("true");

  // Performing the first save through the UI initializes and persists the entry.
  await userEvent.click(page.elementLocator(addButton() as HTMLElement));
  await userEvent.fill(page.getByLabelText(SECRETS_WORDS.name), "Staging deploy token");
  await userEvent.fill(page.getByLabelText(SECRETS_WORDS.value), "invented-secret-value");
  await userEvent.click(page.getByRole("button", { name: SECRETS_WORDS.save, exact: true }));

  await expect.poll(() => savedLabel).toBe("Staging deploy token");
  await expect
    .poll(() => document.querySelector('[data-secret-row="staging-deploy-token"]')?.textContent)
    .toContain("Staging deploy token");

  // Switching to an uninitialized headed view (no remoteInitHere) disables Add secret again.
  currentView = {
    ...freshView,
    availability: "uninitialized",
    home: null,
    allows: "here",
  };
  bridge.push("inf:secrets:changed", {});
  await expect
    .poll(() => addButton()?.getAttribute("aria-disabled") === "true" || addButton()?.disabled)
    .toBe(true);

  // Switching to an uninitialized headless crew-off view (allows: "nowhere") also keeps Add secret disabled.
  currentView = {
    ...freshView,
    availability: "uninitialized",
    home: null,
    allows: "nowhere",
  };
  bridge.push("inf:secrets:changed", {});
  await expect
    .poll(() => addButton()?.getAttribute("aria-disabled") === "true" || addButton()?.disabled)
    .toBe(true);
});
