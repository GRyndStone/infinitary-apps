import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Browser, chromium, expect, test } from "@playwright/test";
import { fetchCertificate } from "../../src/core/browsers/tailscaleApp";
import { scratchDir } from "../helpers/scratchDirs";
import {
  disposableCertificate,
  shellStandIn,
  TAILSCALE_NAME,
  tailscaleStatus,
} from "../helpers/tailscaleAppStandIn";
import { openDevices } from "./deviceFixtures";
import { launchApp } from "./launch";
import { resizeWindow } from "./layout";
import { heroShot, regionShot, windowShot } from "./pictures";

/** Pictures of a Linux home's firewall line for one change's record, never part of the suite. */

const DOOR = 47_624;

function firewalld(open: readonly number[]): string {
  const systemctl = shellStandIn("systemctl", `[ "$*" = "is-active --quiet firewalld.service" ]`);
  const firewallCmd = shellStandIn(
    "firewall-cmd",
    `case "$1" in
${open.map((port) => `  --query-port=${port}/tcp) echo yes ;;`).join("\n")}
  --get-default-zone) echo public ;;
  *) echo no; exit 1 ;;
esac`,
  );
  return [dirname(systemctl), dirname(firewallCmd), process.env.PATH].join(":");
}

for (const [scene, open] of [
  ["door-closed", [47_623]],
  ["both-closed", []],
  ["both-open", [47_623, 47_624]],
] as [string, number[]][])
  test(`pictures: ${scene}`, async () => {
    test.setTimeout(240_000);
    const evidence = test.info().outputPath("evidence");
    mkdirSync(evidence, { recursive: true });
    const at = (name: string) => join(evidence, `${scene}-${name}`);
    const made = disposableCertificate();
    // Loopback's second address stands in for the computer's Tailscale one, so the door listens there.
    writeFileSync(join(made, "status.json"), tailscaleStatus({ addresses: ["127.0.0.2"] }));
    const tailscale = shellStandIn(
      "tailscale",
      `[ "$1" = status ] && exec cat '${join(made, "status.json")}'
[ "$1" = cert ] && exec cat '${join(made, "cert.pem")}' '${join(made, "key.pem")}'
exit 1`,
    );
    const userDataDir = scratchDir("infinitary-door-pictures-");
    await fetchCertificate(tailscale, TAILSCALE_NAME, join(userDataDir, "browsers"));
    const launched = await launchApp({
      userDataDir,
      withMockProvider: true,
      env: {
        PATH: firewalld(open),
        INFINITARY_BROWSER_DOOR_PORT: String(DOOR),
        INFINITARY_TAILSCALE_APP_BIN: tailscale,
        INFINITARY_STAND_IN_ADDRESSES: "192.168.1.24",
        INFINITARY_STAND_IN_NETWORK_NAME: "studio.local",
      },
    });
    let browser: Browser | undefined;
    try {
      const { app, page } = launched;
      await resizeWindow(app, page, { width: 1280, height: 900 });
      const heard = async (when: string) => {
        const addresses = await page.evaluate(() =>
          (
            window as unknown as {
              infinitary: { devices: { addresses(): Promise<unknown> } };
            }
          ).infinitary.devices.addresses(),
        );
        writeFileSync(at(`${when}.json`), `${JSON.stringify(addresses, null, 2)}\n`);
      };
      const lines = async (when: string) =>
        writeFileSync(
          at(`${when}-lines.txt`),
          `${(await page.locator("[data-device-firewall]").allInnerTexts()).join("\n---\n")}\n`,
        );
      await openDevices(page);
      await expect(page.locator("[data-browsers]")).toBeVisible();
      await heard("1-before-a-link");
      await lines("1-before-a-link");

      const add = page.locator('[data-device-add="browser"]');
      await add.scrollIntoViewIfNeeded();
      await add.press("Enter");
      const panel = page.locator("[data-browser-panel]");
      await expect(panel.getByText(new RegExp(`^https://${TAILSCALE_NAME}`)).first()).toBeVisible({
        timeout: 30_000,
      });
      const wants = scene !== "both-open" && existsSync("src/shared/contract-changes/browser-door-firewall.md");
      if (wants) await expect(panel.locator("[data-device-firewall]")).toBeVisible({ timeout: 15_000 });
      await page.waitForTimeout(1_500);
      await heard("2-link-open");
      await lines("2-link-open");
      await regionShot(panel, at("2-link-open-panel.png"));
      await windowShot(page, at("2-link-open-window.png"));
      if (scene === "door-closed")
        await heroShot(app, page, {
          region: panel,
          name: "browser-door-linux-firewall",
          dir: evidence,
        });
      await resizeWindow(app, page, { width: 960, height: 900 });
      await panel.scrollIntoViewIfNeeded();
      await regionShot(panel, at("2-link-open-panel-narrow.png"));
      await resizeWindow(app, page, { width: 1280, height: 900 });

      const link = (await panel.locator("[data-browser-link]").first().textContent()) ?? "";
      browser = await chromium.launch();
      const tab = await browser.newPage();
      await tab.goto(link);
      await expect(page.locator("[data-browser-row]")).toHaveCount(1, { timeout: 60_000 });
      await expect(panel).toHaveCount(0);
      await page.waitForTimeout(1_500);
      await heard("3-paired");
      await lines("3-paired");
      // The paired browser's row at the window's foot, so the ways and the line under them stand above it.
      await page.locator("[data-browser-row]").evaluate((row) => row.scrollIntoView({ block: "end" }));
      await windowShot(page, at("3-paired-window.png"));
      const say = page.locator('[data-device-firewall][data-under="address"]');
      if ((await say.count()) > 0) await regionShot(say, at("3-paired-line.png"));
      await resizeWindow(app, page, { width: 960, height: 900 });
      await page.locator("[data-browser-row]").evaluate((row) => row.scrollIntoView({ block: "end" }));
      await windowShot(page, at("3-paired-window-narrow.png"));
    } finally {
      await browser?.close();
      await launched.close();
    }
  });
