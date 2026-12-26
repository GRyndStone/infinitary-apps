import type { IntegrationView } from "@shared/integrations";
import type { InvokeResponse } from "@shared/ipc";
import { expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import * as m from "../../src/shared/i18n/messages.generated";
import { fakeBridge } from "./bridge";
import { freshHome } from "./freshHome";
import { openSize, openWindow } from "./window";

const GOOGLE_UNAVAILABLE: IntegrationView = {
  id: "google",
  kind: "google",
  name: "Google",
  account: "octo@example.com",
  health: "unavailable",
  paused: false,
  client: { kept: true },
  actions: [
    { name: "search_mail", label: "Search mail", effect: "reads", enabled: true, rule: "allow" },
  ],
};

test("an unavailable Google row shows a warning state with Check now, surfaces Check now errors, and offers Sign in again / Set up again in its menu", async () => {
  await openSize();
  const home = freshHome();
  const list = home["inf:integrations:list"] as InvokeResponse<"inf:integrations:list">;
  const secretsLocked =
    "Google waits for Secrets, which is locked, not set up or cannot open now. Unlock or set it up in Settings -> Secrets.";
  const bridge = fakeBridge({
    ...home,
    "inf:integrations:list": {
      ...list,
      integrations: [GOOGLE_UNAVAILABLE],
    },
    "inf:integrations:check": () => {
      throw new Error(secretsLocked);
    },
  });

  await openWindow(bridge);
  await userEvent.click(page.getByRole("button", { name: m.shellTopBarSettings(), exact: true }));
  await userEvent.click(
    page.getByRole("tab", { name: m.panelSettingsIntegrations(), exact: true }),
  );

  const row = () => document.querySelector<HTMLElement>('[data-integration-row="google"]');
  await expect.poll(row).not.toBeNull();

  // No green Signed in badge; warning problem text and inline Check now button are visible.
  expect(row()?.querySelector('.fm-forges-state[data-tone="warn"]')?.textContent).toBe(
    m.settingsForgeUnreachable({ host: "Google" }),
  );
  expect(row()?.textContent).not.toContain(m.settingsIntegrationsSignedIn());

  const checkNow = page
    .elementLocator(row() as HTMLElement)
    .getByRole("button", { name: m.settingsIntegrationsCheckNow(), exact: true });
  await expect.element(checkNow).toBeVisible();
  await userEvent.click(checkNow);

  await expect
    .poll(() => document.querySelector('[role="alert"]')?.textContent)
    .toContain(secretsLocked);

  // Row menu exposes Sign in again and Set up again; Set up again opens the Google client setup form.
  const menuButton = row()?.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]');
  if (!menuButton) throw new Error("expected Google row menu trigger");
  await userEvent.click(page.elementLocator(menuButton));

  await expect
    .element(page.getByRole("menuitem", { name: m.settingsIntegrationsSignInAgain(), exact: true }))
    .toBeVisible();
  const setUpAgain = page.getByRole("menuitem", {
    name: m.integrationsGoogleSetUpAgain(),
    exact: true,
  });
  await expect.element(setUpAgain).toBeVisible();
  await userEvent.click(setUpAgain);

  await expect
    .poll(() => document.querySelector('[data-integration-setup="google"]'))
    .not.toBeNull();
});
