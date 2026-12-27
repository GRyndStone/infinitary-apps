import { INTEGRATIONS_BROWSER_SIGN_IN_WORDS, type IntegrationView } from "@shared/integrations";
import type { InvokeResponse } from "@shared/ipc";
import { expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { FORGE_SECTION_WORDS } from "../../src/shared/forges";
import * as m from "../../src/shared/i18n/messages.generated";
import { fakeBridge } from "./bridge";
import { freshHome } from "./freshHome";
import { openSize, openWindow } from "./window";

const GOOGLE_BASE: IntegrationView = {
  id: "google",
  kind: "google",
  name: "Google",
  account: "octo@example.com",
  health: "unavailable",
  unavailableCause: "secrets-locked",
  paused: false,
  client: { kept: true },
  actions: [
    { name: "search_mail", label: "Search mail", effect: "reads", enabled: true, rule: "allow" },
  ],
};

const GITHUB_UNAVAILABLE: IntegrationView = {
  id: "github",
  kind: "github",
  name: "GitHub",
  account: "octo",
  health: "unavailable",
  paused: false,
  actions: [
    { name: "read_pr", label: "Read pull requests", effect: "reads", enabled: true, rule: "allow" },
  ],
};

const MCP_UNAVAILABLE: IntegrationView = {
  id: "mcp-linear",
  kind: "mcp",
  name: "Linear",
  account: null,
  health: "unavailable",
  paused: false,
  actions: [
    { name: "list_issues", label: "List issues", effect: "reads", enabled: true, rule: "allow" },
  ],
};

test("Google row renders per-connection unavailableCause, Set up again on missing client, and leaves non-Google rows unchanged", async () => {
  await openSize();
  const home = freshHome();
  const list = home["inf:integrations:list"] as InvokeResponse<"inf:integrations:list">;
  const secretsLocked =
    "Google waits for Secrets, which is locked, not set up or cannot open now. Unlock or set it up in Settings -> Secrets.";
  let googleRowState: IntegrationView | null = { ...GOOGLE_BASE };
  let addableClient: { kept: boolean; unreadable?: true; recovery?: string } = { kept: true };
  let signInMode: "ok" | "locked" | "cancel" | "damaged" = "ok";
  let nextRecoveryToken = "recovery-single-1";
  let staleRecoveryToken: string | null = null;
  let lastKeepTarget: unknown;
  let keepCalls = 0;
  let cancelSignInResolve: (() => void) | null = null;

  const currentList = () => ({
    ...list,
    integrations: googleRowState
      ? [googleRowState, GITHUB_UNAVAILABLE, MCP_UNAVAILABLE]
      : [GITHUB_UNAVAILABLE, MCP_UNAVAILABLE],
    addable: [{ kind: "google" as const, name: "Google", client: addableClient }],
  });

  let signInCalls = 0;
  const bridge = fakeBridge({
    ...home,
    "inf:integrations:list": currentList,
    "inf:integrations:client": (_kind, _file, target) => {
      keepCalls += 1;
      lastKeepTarget = target;
      if (
        staleRecoveryToken !== null &&
        typeof target === "object" &&
        target !== null &&
        "recovery" in target &&
        target.recovery === staleRecoveryToken
      ) {
        // Another window already repaired the client and completed sign-in on the home.
        googleRowState = {
          ...GOOGLE_BASE,
          account: "window-b@example.com",
          health: "ok",
          unavailableCause: undefined,
          client: { kept: true },
        };
        addableClient = { kept: false };
        throw new Error(m.integrationsMcpEditChanged());
      }
      addableClient = { kept: true };
      signInMode = "ok";
      const next = currentList();
      bridge.push("inf:integrations", next);
      return next;
    },
    "inf:integrations:sign-in-cancel": () => {
      cancelSignInResolve?.();
      cancelSignInResolve = null;
      return currentList();
    },
    "inf:integrations:sign-in": async () => {
      signInCalls += 1;
      if (signInMode === "locked") {
        throw new Error(secretsLocked);
      }
      if (signInMode === "cancel") {
        await new Promise<void>((resolve) => {
          cancelSignInResolve = resolve;
        });
        throw new Error(m.integrationsSignInCancelled());
      }
      if (signInMode === "damaged") {
        addableClient = { kept: true, unreadable: true, recovery: nextRecoveryToken };
        bridge.push("inf:integrations", currentList());
        throw new Error(m.integrationsGoogleSetUpFirst());
      }
      googleRowState = {
        ...GOOGLE_BASE,
        health: "ok",
        unavailableCause: undefined,
        client: { kept: true },
      };
      return { id: "google", view: currentList() };
    },
    "inf:integrations:check": () => {
      if (googleRowState?.unavailableCause === "secrets-locked") throw new Error(secretsLocked);
      if (googleRowState?.unavailableCause === "secrets-unreadable")
        throw new Error(m.integrationsMcpKeyUnreadable());
      googleRowState = {
        ...GOOGLE_BASE,
        health: "ok",
        unavailableCause: undefined,
        client: { kept: true },
      };
      return currentList();
    },
  });

  await openWindow(bridge);
  await userEvent.click(page.getByRole("button", { name: m.shellTopBarSettings(), exact: true }));
  await userEvent.click(
    page.getByRole("tab", { name: m.panelSettingsIntegrations(), exact: true }),
  );

  const googleRow = () => document.querySelector<HTMLElement>('[data-integration-row="google"]');
  await expect.poll(googleRow).not.toBeNull();

  // 1. Typed per-connection secrets-locked cause (never "Could not reach Google" or "Signed in").
  await expect
    .poll(() => googleRow()?.querySelector('.fm-forges-state[data-tone="warn"]')?.textContent)
    .toBe(m.integrationsMcpKeyLocked());
  expect(googleRow()?.textContent).not.toContain(m.settingsIntegrationsSignedIn());
  expect(googleRow()?.textContent).not.toContain(m.settingsForgeUnreachable({ host: "Google" }));

  // Non-Google sign-in and MCP unavailable rows keep pre-existing behavior (no inline Check now button).
  const githubRow = document.querySelector<HTMLElement>('[data-integration-row="github"]');
  expect(githubRow?.querySelector(".fm-forges-action button")).toBeNull();
  const mcpRow = document.querySelector<HTMLElement>('[data-integration-row="mcp-linear"]');
  expect(mcpRow?.querySelector(".fm-forges-action button")).toBeNull();

  // 2. Pressing Check now while Secrets is locked surfaces the actual check error in the alert.
  const checkNow = page
    .elementLocator(googleRow() as HTMLElement)
    .getByRole("button", { name: m.settingsIntegrationsCheckNow(), exact: true });
  await expect.element(checkNow).toBeVisible();
  await userEvent.click(checkNow);

  await expect
    .poll(() => document.querySelector('[role="alert"]')?.textContent)
    .toContain(secretsLocked);

  // 3. Custody outage (unavailable/uninitialized custody) carries unavailableCause="secrets-unreadable":
  //    both row status AND Check now error use unreadable Secrets copy, never SECRETS_LOCKED or entry-damage recovery.
  googleRowState = {
    ...GOOGLE_BASE,
    health: "unavailable",
    unavailableCause: "secrets-unreadable",
  };
  bridge.push("inf:integrations", currentList());
  await expect
    .poll(
      () =>
        googleRow()?.querySelector('.fm-forges-state[data-integration-problem][data-tone="warn"]')
          ?.textContent,
    )
    .toBe(m.integrationsMcpKeyUnreadable());
  const checkUnreadable = googleRow()?.querySelector<HTMLButtonElement>(".fm-forges-action button");
  if (!checkUnreadable)
    throw new Error("expected Check now button on custody-unreadable Google row");
  expect(checkUnreadable.innerText).toBe(m.settingsIntegrationsCheckNow());
  await userEvent.click(page.elementLocator(checkUnreadable));
  await expect
    .poll(() => document.querySelector('[role="alert"]')?.textContent)
    .toContain(m.integrationsMcpKeyUnreadable());

  // 3b. Open-vault confirmed corrupt Google sign-in entry (sign-in-unreadable): offers actionable
  //     "Sign in again" directly on the row (not Settings -> Secrets), and clicking it completes
  //     sign-in recovery back to health="ok".
  googleRowState = {
    ...GOOGLE_BASE,
    health: "unavailable",
    unavailableCause: "sign-in-unreadable",
    client: { kept: true },
  };
  bridge.push("inf:integrations", currentList());
  await expect
    .poll(
      () =>
        googleRow()?.querySelector('.fm-forges-state[data-integration-problem][data-tone="warn"]')
          ?.textContent,
    )
    .toBe(FORGE_SECTION_WORDS.reauth);
  expect(googleRow()?.textContent).not.toContain("Settings → Secrets");
  const signInRecoveryButton = googleRow()?.querySelector<HTMLButtonElement>(
    ".fm-forges-action button",
  );
  if (!signInRecoveryButton)
    throw new Error("expected Sign in again button on sign-in-unreadable row");
  expect(signInRecoveryButton.innerText).toBe(m.settingsIntegrationsSignInAgain());
  await userEvent.click(page.elementLocator(signInRecoveryButton));
  await expect
    .poll(() => document.querySelector('[data-integration-notice="google"]'))
    .not.toBeNull();
  const acceptNoticeButton = document
    .querySelector('[data-integration-notice="google"]')
    ?.querySelector<HTMLButtonElement>("button");
  if (!acceptNoticeButton) throw new Error("expected notice accept button");
  await userEvent.click(page.elementLocator(acceptNoticeButton));
  await expect.poll(() => signInCalls).toBe(1);
  await expect.poll(() => googleRow()?.getAttribute("data-integration-state")).toBe("ok");

  // 3c. Open-vault confirmed corrupt Google client entry (client-unreadable, client.kept stays true):
  //     offers actionable "Set up again" directly on the row, omits "Sign in again" from the row
  //     menu, and clicking "Set up again" opens the inline Google setup form.
  googleRowState = {
    ...GOOGLE_BASE,
    health: "unavailable",
    unavailableCause: "client-unreadable",
    client: { kept: true },
  };
  bridge.push("inf:integrations", currentList());
  await expect
    .poll(
      () =>
        googleRow()?.querySelector('.fm-forges-state[data-integration-problem][data-tone="warn"]')
          ?.textContent,
    )
    .toBe(m.integrationsGoogleSetUpAgain());
  expect(googleRow()?.textContent).not.toContain("Settings → Secrets");
  const setUpRecoveryButton = googleRow()?.querySelector<HTMLButtonElement>(
    ".fm-forges-action button",
  );
  if (!setUpRecoveryButton)
    throw new Error("expected Set up again button on client-unreadable row");
  expect(setUpRecoveryButton.innerText).toBe(m.integrationsGoogleSetUpAgain());

  const menuButtonDamagedClient = googleRow()?.querySelector<HTMLButtonElement>(
    'button[aria-haspopup="menu"]',
  );
  if (!menuButtonDamagedClient)
    throw new Error("expected row menu trigger on client-unreadable row");
  await userEvent.click(page.elementLocator(menuButtonDamagedClient));
  await expect
    .element(page.getByRole("menuitem", { name: m.integrationsGoogleSetUpAgain(), exact: true }))
    .toBeVisible();
  expect(document.querySelector('[role="menu"]')?.textContent).not.toContain(
    m.settingsIntegrationsSignInAgain(),
  );
  await userEvent.keyboard("{Escape}");

  await userEvent.click(page.elementLocator(setUpRecoveryButton));
  await expect
    .poll(() => document.querySelector('[data-integration-setup="google"]'))
    .not.toBeNull();
  await userEvent.click(
    page
      .elementLocator(document.querySelector('[data-integration-setup="google"]') as HTMLElement)
      .getByRole("button", { name: m.integrationsSignInCancel(), exact: true }),
  );

  // 4. Missing-client state (needs_reauth + client.kept === false): status text, accessible dot label,
  //    and primary button ALL say "Set up again" (never "Sign in again"), clicking it opens setup,
  //    and row menu omits "Sign in again".
  googleRowState = {
    ...GOOGLE_BASE,
    health: "needs_reauth",
    unavailableCause: undefined,
    client: { kept: false },
  };
  bridge.push("inf:integrations", currentList());
  await expect.poll(() => googleRow()?.getAttribute("data-integration-state")).toBe("needs_reauth");
  await expect
    .poll(
      () =>
        googleRow()?.querySelector('.fm-forges-state[data-integration-problem][data-tone="danger"]')
          ?.textContent,
    )
    .toBe(m.integrationsGoogleSetUpAgain());
  expect(
    googleRow()?.querySelector(".fm-forges-dot [role='img']")?.getAttribute("aria-label"),
  ).toBe(m.integrationsGoogleSetUpAgain());
  await expect
    .poll(
      () => googleRow()?.querySelector<HTMLButtonElement>(".fm-forges-action button")?.innerText,
    )
    .toBe(m.integrationsGoogleSetUpAgain());
  expect(googleRow()?.textContent).not.toContain(m.settingsIntegrationsSignInAgain());

  // Open row menu while client is missing: offers Set up again and omits Sign in again.
  const menuButtonMissing = googleRow()?.querySelector<HTMLButtonElement>(
    'button[aria-haspopup="menu"]',
  );
  if (!menuButtonMissing) throw new Error("expected Google row menu trigger");
  await userEvent.click(page.elementLocator(menuButtonMissing));
  await expect
    .element(page.getByRole("menuitem", { name: m.integrationsGoogleSetUpAgain(), exact: true }))
    .toBeVisible();
  expect(document.querySelector('[role="menu"]')?.textContent).not.toContain(
    m.settingsIntegrationsSignInAgain(),
  );
  await userEvent.keyboard("{Escape}");

  // Pressing primary "Set up again" opens the Google setup form directly.
  const primarySetUpAgain = googleRow()?.querySelector<HTMLButtonElement>(
    ".fm-forges-action button",
  );
  if (!primarySetUpAgain) throw new Error("expected primary Set up again button");
  await userEvent.click(page.elementLocator(primarySetUpAgain));
  await expect
    .poll(() => document.querySelector('[data-integration-setup="google"]'))
    .not.toBeNull();
  await userEvent.click(
    page
      .elementLocator(document.querySelector('[data-integration-setup="google"]') as HTMLElement)
      .getByRole("button", { name: m.integrationsSignInCancel(), exact: true }),
  );

  // 5. Reauth with client kept (needs_reauth + client.kept === true): row status and primary button
  //    both say "Sign in again", and row menu exposes both "Sign in again" and "Set up again".
  googleRowState = {
    ...GOOGLE_BASE,
    health: "needs_reauth",
    unavailableCause: undefined,
    client: { kept: true },
  };
  bridge.push("inf:integrations", currentList());
  await expect
    .poll(
      () =>
        googleRow()?.querySelector('.fm-forges-state[data-integration-problem][data-tone="danger"]')
          ?.textContent,
    )
    .toBe(FORGE_SECTION_WORDS.reauth);
  await expect
    .poll(
      () => googleRow()?.querySelector<HTMLButtonElement>(".fm-forges-action button")?.innerText,
    )
    .toBe(m.settingsIntegrationsSignInAgain());

  const menuButtonKept = googleRow()?.querySelector<HTMLButtonElement>(
    'button[aria-haspopup="menu"]',
  );
  if (!menuButtonKept) throw new Error("expected Google row menu trigger");
  await userEvent.click(page.elementLocator(menuButtonKept));
  await expect
    .element(page.getByRole("menuitem", { name: m.settingsIntegrationsSignInAgain(), exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("menuitem", { name: m.integrationsGoogleSetUpAgain(), exact: true }))
    .toBeVisible();
  await userEvent.keyboard("{Escape}");

  // 6. Pre-existing Google MCP client warning keeps its own [data-integration-client] element
  //    without the [data-integration-problem] selector scoped to unavailable row status sentences.
  googleRowState = {
    ...GOOGLE_BASE,
    health: "ok",
    unavailableCause: undefined,
    client: {
      kept: true,
      mcp: {
        refused: "service",
        off: ["calendar"],
        link: "https://console.cloud.google.com/flows/enableapi?apiid=calendarmcp.googleapis.com",
      },
    },
  };
  bridge.push("inf:integrations", currentList());
  await expect
    .poll(() => googleRow()?.querySelector("[data-integration-client]")?.textContent)
    .toBe(m.integrationsGoogleTurnOn({ services: m.integrationsGoogleServiceCalendar() }));
  expect(googleRow()?.querySelector("[data-integration-problem]")).toBeNull();

  // 7. Real Google network outage carries unavailableCause="unreachable" and recovers on Check now.
  googleRowState = {
    ...GOOGLE_BASE,
    health: "unavailable",
    unavailableCause: "unreachable",
    client: { kept: true },
  };
  bridge.push("inf:integrations", currentList());
  await expect
    .poll(
      () =>
        googleRow()?.querySelector('.fm-forges-state[data-integration-problem][data-tone="warn"]')
          ?.textContent,
    )
    .toBe(m.settingsForgeUnreachable({ host: "Google" }));

  const checkNowAfterUnlock = googleRow()?.querySelector<HTMLButtonElement>(
    ".fm-forges-action button",
  );
  if (!checkNowAfterUnlock) throw new Error("expected Check now button");
  await userEvent.click(page.elementLocator(checkNowAfterUnlock));
  await expect.poll(() => googleRow()?.getAttribute("data-integration-state")).toBe("ok");
  expect(googleRow()?.textContent).toContain(m.settingsIntegrationsSignedIn());

  // 8. Unsigned-in saved Google client: custody failure and cancellation never offer credential
  //    replacement, while confirmed open-vault client damage exposes Set up again directly from
  //    the failed attempt, opens setup, replaces the client, and reaches Signed in.
  googleRowState = null;
  addableClient = { kept: true };
  bridge.push("inf:integrations", currentList());
  await expect.poll(googleRow).toBeNull();

  const googleChip = () =>
    document.querySelector<HTMLButtonElement>('[data-integration-add="google"] button');
  await expect.poll(googleChip).not.toBeNull();

  // 8a. Temporary custody failure shows plain alert with NO Set up again replacement action.
  signInMode = "locked";
  await userEvent.click(page.elementLocator(googleChip() as HTMLButtonElement));
  await expect
    .poll(() => document.querySelector('[data-integration-notice="google"]'))
    .not.toBeNull();
  const acceptLocked = document
    .querySelector('[data-integration-notice="google"]')
    ?.querySelector<HTMLButtonElement>("button");
  if (!acceptLocked) throw new Error("expected notice accept button");
  await userEvent.click(page.elementLocator(acceptLocked));
  await expect
    .poll(() => document.querySelector('[role="alert"]')?.textContent)
    .toContain(secretsLocked);
  expect(document.querySelector('[data-integration-failed-setup="google"]')).toBeNull();

  // 8b. Cancellation during sign-in does not offer credential replacement.
  signInMode = "cancel";
  await userEvent.click(page.elementLocator(googleChip() as HTMLButtonElement));
  await expect
    .poll(() => document.querySelector('[data-integration-notice="google"]'))
    .not.toBeNull();
  const acceptCancel = document
    .querySelector('[data-integration-notice="google"]')
    ?.querySelector<HTMLButtonElement>("button");
  if (!acceptCancel) throw new Error("expected notice accept button");
  await userEvent.click(page.elementLocator(acceptCancel));
  await expect
    .poll(() => document.querySelector('[data-integration-signing-in="google"]'))
    .not.toBeNull();
  await userEvent.click(
    page
      .elementLocator(
        document.querySelector('[data-integration-signing-in="google"]') as HTMLElement,
      )
      .getByRole("button", { name: INTEGRATIONS_BROWSER_SIGN_IN_WORDS.cancel, exact: true }),
  );
  await expect
    .poll(() => document.querySelector('[data-integration-signing-in="google"]'))
    .toBeNull();
  expect(document.querySelector('[data-integration-failed-setup="google"]')).toBeNull();

  // 8c. Open-vault damaged client: failed attempt exposes Set up again -> setup -> Signed in.
  signInMode = "damaged";
  await userEvent.click(page.elementLocator(googleChip() as HTMLButtonElement));
  await expect
    .poll(() => document.querySelector('[data-integration-notice="google"]'))
    .not.toBeNull();
  const acceptDamaged = document
    .querySelector('[data-integration-notice="google"]')
    ?.querySelector<HTMLButtonElement>("button");
  if (!acceptDamaged) throw new Error("expected notice accept button");
  await userEvent.click(page.elementLocator(acceptDamaged));
  await expect
    .poll(() => document.querySelector('[data-integration-failed-setup="google"]'))
    .not.toBeNull();
  const failedSetupBtn = document
    .querySelector('[data-integration-failed-setup="google"]')
    ?.querySelector<HTMLButtonElement>("button");
  if (!failedSetupBtn) throw new Error("expected Set up again button on failed attempt");
  expect(failedSetupBtn.innerText).toBe(m.integrationsGoogleSetUpAgain());

  await userEvent.click(page.elementLocator(failedSetupBtn));
  await expect
    .poll(() => document.querySelector('[data-integration-setup="google"]'))
    .not.toBeNull();
  expect(document.querySelector('[data-integration-failed-setup="google"]')).toBeNull();
  const setupEl = document.querySelector('[data-integration-setup="google"]') as HTMLElement;
  const field = setupEl.querySelector<HTMLInputElement>("input[type='password'], textarea");
  if (!field) throw new Error("expected client file input");
  await userEvent.fill(
    page.elementLocator(field),
    JSON.stringify({
      installed: {
        client_id: "582093176224-p8d0vq3hr5k1n6e2.apps.googleusercontent.com",
        client_secret: "GOCSPX-replacement-secret",
        redirect_uris: ["http://localhost"],
      },
    }),
  );
  await userEvent.click(
    page
      .elementLocator(setupEl)
      .getByRole("button", { name: m.integrationsGoogleSetupKeep(), exact: true }),
  );
  await expect.poll(() => keepCalls).toBe(1);
  expect(lastKeepTarget).toEqual({ recovery: "recovery-single-1" });
  await expect
    .poll(() => document.querySelector('[data-integration-notice="google"]'))
    .not.toBeNull();
  const acceptRecovered = document
    .querySelector('[data-integration-notice="google"]')
    ?.querySelector<HTMLButtonElement>("button");
  if (!acceptRecovered) throw new Error("expected notice accept button after keepClient");
  await userEvent.click(page.elementLocator(acceptRecovered));
  await expect.poll(() => googleRow()?.getAttribute("data-integration-state")).toBe("ok");
  expect(googleRow()?.textContent).toContain(m.settingsIntegrationsSignedIn());

  // 8d. Two-window unsigned-in recovery race:
  //     (i) Live push from Window B replacing and signing in closes Window A's open recovery form.
  googleRowState = null;
  addableClient = { kept: true };
  nextRecoveryToken = "recovery-race-push";
  signInMode = "damaged";
  bridge.push("inf:integrations", currentList());
  await expect.poll(googleRow).toBeNull();

  await userEvent.click(page.elementLocator(googleChip() as HTMLButtonElement));
  await expect
    .poll(() => document.querySelector('[data-integration-notice="google"]'))
    .not.toBeNull();
  const acceptRacePush = document
    .querySelector('[data-integration-notice="google"]')
    ?.querySelector<HTMLButtonElement>("button");
  if (!acceptRacePush) throw new Error("expected notice accept button for race push test");
  await userEvent.click(page.elementLocator(acceptRacePush));
  await expect
    .poll(() => document.querySelector('[data-integration-failed-setup="google"]'))
    .not.toBeNull();
  const openPushSetup = document
    .querySelector('[data-integration-failed-setup="google"]')
    ?.querySelector<HTMLButtonElement>("button");
  if (!openPushSetup) throw new Error("expected Set up again button");
  await userEvent.click(page.elementLocator(openPushSetup));
  await expect
    .poll(() => document.querySelector('[data-integration-setup="google"]'))
    .not.toBeNull();

  // Window B replaces the client and completes first sign-in; push arrives at Window A.
  googleRowState = {
    ...GOOGLE_BASE,
    account: "window-b@example.com",
    health: "ok",
    unavailableCause: undefined,
    client: { kept: true },
  };
  addableClient = { kept: false };
  bridge.push("inf:integrations", currentList());
  await expect.poll(() => document.querySelector('[data-integration-setup="google"]')).toBeNull();
  await expect.poll(() => googleRow()?.getAttribute("data-integration-state")).toBe("ok");
  expect(googleRow()?.textContent).toContain("window-b@example.com");
  expect(document.querySelector('[data-integration-failed-setup="google"]')).toBeNull();

  //     (ii) Submit before push: Window A submits its still-open form with stale recovery token;
  //          home declines before mutating credentials, and Settings refreshes to Window B's row.
  googleRowState = null;
  addableClient = { kept: true };
  nextRecoveryToken = "recovery-race-submit";
  staleRecoveryToken = "recovery-race-submit";
  signInMode = "damaged";
  bridge.push("inf:integrations", currentList());
  await expect.poll(googleRow).toBeNull();

  await userEvent.click(page.elementLocator(googleChip() as HTMLButtonElement));
  await expect
    .poll(() => document.querySelector('[data-integration-notice="google"]'))
    .not.toBeNull();
  const acceptRaceSubmit = document
    .querySelector('[data-integration-notice="google"]')
    ?.querySelector<HTMLButtonElement>("button");
  if (!acceptRaceSubmit) throw new Error("expected notice accept button for race submit test");
  await userEvent.click(page.elementLocator(acceptRaceSubmit));
  await expect
    .poll(() => document.querySelector('[data-integration-failed-setup="google"]'))
    .not.toBeNull();
  const openSubmitSetup = document
    .querySelector('[data-integration-failed-setup="google"]')
    ?.querySelector<HTMLButtonElement>("button");
  if (!openSubmitSetup) throw new Error("expected Set up again button for race submit");
  await userEvent.click(page.elementLocator(openSubmitSetup));
  await expect
    .poll(() => document.querySelector('[data-integration-setup="google"]'))
    .not.toBeNull();

  const staleSetupEl = document.querySelector('[data-integration-setup="google"]') as HTMLElement;
  const staleField = staleSetupEl.querySelector<HTMLInputElement>(
    "input[type='password'], textarea",
  );
  if (!staleField) throw new Error("expected client file input for race submit");
  await userEvent.fill(
    page.elementLocator(staleField),
    JSON.stringify({
      installed: {
        client_id: "841269553028-window-a-stale.apps.googleusercontent.com",
        client_secret: "GOCSPX-window-a-stale-secret",
        redirect_uris: ["http://localhost"],
      },
    }),
  );
  await userEvent.click(
    page
      .elementLocator(staleSetupEl)
      .getByRole("button", { name: m.integrationsGoogleSetupKeep(), exact: true }),
  );

  await expect.poll(() => keepCalls).toBe(2);
  expect(lastKeepTarget).toEqual({ recovery: "recovery-race-submit" });
  await expect.poll(() => document.querySelector('[data-integration-setup="google"]')).toBeNull();
  await expect
    .poll(() => document.querySelector('[role="alert"]')?.textContent)
    .toContain(m.integrationsMcpEditChanged());
  expect(document.querySelector('[data-integration-failed-setup="google"]')).toBeNull();
  await expect.poll(() => googleRow()?.getAttribute("data-integration-state")).toBe("ok");
  expect(googleRow()?.textContent).toContain("window-b@example.com");

  //     (iii) Busy-slot Window B: Window B opens Integrations via the + Google chip while
  //           Window A is staging (home returns client.unreadable=true with a busy recovery token);
  //           Window B's setup form stays bound to that busy token (never unbound), and submitting
  //           after Window A connects declines cleanly and refreshes to Window A's signed-in row.
  googleRowState = null;
  addableClient = { kept: true, unreadable: true, recovery: "recovery-busy-slot" };
  staleRecoveryToken = "recovery-busy-slot";
  bridge.push("inf:integrations", currentList());
  await expect.poll(googleRow).toBeNull();

  await userEvent.click(page.elementLocator(googleChip() as HTMLButtonElement));
  await expect
    .poll(() => document.querySelector('[data-integration-setup="google"]'))
    .not.toBeNull();
  const busySetupEl = document.querySelector('[data-integration-setup="google"]') as HTMLElement;
  const busyField = busySetupEl.querySelector<HTMLInputElement>("input[type='password'], textarea");
  if (!busyField) throw new Error("expected client file input for busy-slot setup");
  await userEvent.fill(
    page.elementLocator(busyField),
    JSON.stringify({
      installed: {
        client_id: "841269553028-window-b-busy.apps.googleusercontent.com",
        client_secret: "GOCSPX-window-b-busy-secret",
        redirect_uris: ["http://localhost"],
      },
    }),
  );
  await userEvent.click(
    page
      .elementLocator(busySetupEl)
      .getByRole("button", { name: m.integrationsGoogleSetupKeep(), exact: true }),
  );
  await expect.poll(() => keepCalls).toBe(3);
  expect(lastKeepTarget).toEqual({ recovery: "recovery-busy-slot" });
  await expect.poll(() => document.querySelector('[data-integration-setup="google"]')).toBeNull();
  await expect
    .poll(() => document.querySelector('[role="alert"]')?.textContent)
    .toContain(m.integrationsMcpEditChanged());
  await expect.poll(() => googleRow()?.getAttribute("data-integration-state")).toBe("ok");
});
