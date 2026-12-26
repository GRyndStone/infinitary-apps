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

// Matches the serialized ZodError thrown across Electron IPC when an older strict
// client rejects an unrecognized SecretsView field (avoids importing `zod` into the
// browser test page, where `browserLibraries()` keeps dependencies pre-bundled).
const STRICT_SCHEMA_IPC_ERROR = new Error(
  'Error invoking remote method \'inf:secrets:view\': ZodError: [{"code":"unrecognized_keys","keys":["alwaysAllowed"],"path":[],"message":"Unrecognized key: \\"alwaysAllowed\\""}]',
);

test("Settings -> Secrets replaces Reading Secrets with an honest error and Refresh button on schema failure, and recovers on Refresh", async () => {
  await openSize();
  const home = freshHome();
  const freshView = home["inf:secrets:view"] as SecretsView;
  let fail = true;

  const bridge = fakeBridge({
    ...home,
    "inf:devices:this-mac": VIEW_HOME,
    "inf:secrets:shown": { shown: true },
    "inf:secrets:view": () => {
      if (fail) throw STRICT_SCHEMA_IPC_ERROR;
      return { ...freshView, availability: "available", home: "home-1" };
    },
  });

  await openWindow(bridge);
  await userEvent.click(page.getByRole("button", { name: m.shellTopBarSettings(), exact: true }));
  await userEvent.click(page.getByRole("tab", { name: m.panelSettingsSecrets(), exact: true }));

  const alertText = () => document.querySelector(".fm-secrets [role='alert']")?.textContent ?? "";
  await expect.poll(alertText).toBe(m.viewPillNewer({ name: "Linux PC" }));
  expect(alertText()).not.toBe(SECRETS_WORDS.unavailable);
  expect(document.querySelector(".fm-secrets")?.textContent).not.toContain(
    m.settingsSecretsReading(),
  );

  // Pressing Refresh retries and renders the Secrets view once the home answers cleanly.
  fail = false;
  await userEvent.click(
    page
      .elementLocator(document.querySelector(".fm-secrets") as HTMLElement)
      .getByRole("button", { name: m.settingsSecretsRefresh(), exact: true }),
  );
  await expect.poll(() => document.querySelector("[data-secrets-keys]")).not.toBeNull();
  expect(alertText()).toBe("");
});
