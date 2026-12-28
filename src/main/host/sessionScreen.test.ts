import type { Systemctl } from "@core/helper/serviceLifecycle";
import { describe, expect, it } from "vitest";
import { sessionScreen, sessionScreenState } from "./sessionScreen";

/** `systemctl --user show-environment` as it answers in each session, trimmed to what matters. */
const GNOME_WAYLAND = [
  "HOME=/home/sam",
  "LANG=en_US.UTF-8",
  "PATH=/usr/local/bin:/usr/bin:/bin",
  "WAYLAND_DISPLAY=wayland-0",
  "XDG_CURRENT_DESKTOP=ubuntu:GNOME",
  "XDG_RUNTIME_DIR=/run/user/1000",
].join("\n");
const X11 = ["DISPLAY=:0", "HOME=/home/sam", "XDG_RUNTIME_DIR=/run/user/1000"].join("\n");
const SERVER = [
  "HOME=/home/lab",
  "LANG=C.UTF-8",
  "PATH=/usr/local/bin:/usr/bin:/bin",
  "XDG_RUNTIME_DIR=/run/user/1000",
].join("\n");

function manager(answer: { ok: boolean; output: string }) {
  const asked: string[][] = [];
  const systemctl = Object.assign(async (args: readonly string[]) => {
    asked.push([...args]);
    return answer;
  }) as Systemctl;
  return { asked, systemctl: () => systemctl };
}

// Intent: INF-10221's review of the approved plan for a first mate's computer
// with no screen (keyring-from-window): only a home with no display says so on
// its own Unlock. A run its systemd unit started at login or boot may start
// before the desktop session hands systemd its display, and the unit drops
// WAYLAND_DISPLAY, so the session is read from the user's systemd at each ask.
describe("whether the desktop session can show the store's prompt", () => {
  it("reads a Wayland or X11 desktop from the user's systemd, asked each time", async () => {
    for (const output of [GNOME_WAYLAND, X11]) {
      const { asked, systemctl } = manager({ ok: true, output });
      const screen = sessionScreen({}, systemctl);
      expect(await screen()).toBe(true);
      expect(await screen()).toBe(true);
      expect(asked).toEqual([
        ["--user", "show-environment"],
        ["--user", "show-environment"],
      ]);
    }
  });

  it("reads none on a server whose user manager names no display, or that does not answer", async () => {
    expect(await sessionScreen({}, manager({ ok: true, output: SERVER }).systemctl)()).toBe(false);
    expect(await sessionScreen({}, manager({ ok: false, output: "" }).systemctl)()).toBe(false);
    expect(await sessionScreen({}, () => null)()).toBe(false);
  });

  it("takes a display the run started with as a yes, read before the run makes its own", async () => {
    const started: NodeJS.ProcessEnv = { DISPLAY: ":0" };
    const { asked, systemctl } = manager({ ok: true, output: SERVER });
    const screen = sessionScreen(started, systemctl);
    // A run then points DISPLAY at a display of its own, which no person sees.
    started.DISPLAY = ":99";
    expect(await screen()).toBe(true);
    expect(asked).toEqual([]);
    const later: NodeJS.ProcessEnv = {};
    const own = sessionScreen(later, manager({ ok: true, output: SERVER }).systemctl);
    later.DISPLAY = ":99";
    expect(await own()).toBe(false);
  });

  it("requires affirmative seat/session confirmation before returning headless no", async () => {
    const confirmedHeadless = async () => "no" as const;
    const graphicalOrUnknown = async () => "unknown" as const;
    const throwingSessionCheck = async (): Promise<"no" | "unknown"> => {
      throw new Error("logind unavailable");
    };

    expect(await sessionScreenState({ DISPLAY: ":0" }, () => null, confirmedHeadless)()).toBe(
      "yes",
    );
    expect(
      await sessionScreenState(
        {},
        manager({ ok: true, output: GNOME_WAYLAND }).systemctl,
        confirmedHeadless,
      )(),
    ).toBe("yes");
    expect(
      await sessionScreenState(
        {},
        manager({ ok: true, output: X11 }).systemctl,
        confirmedHeadless,
      )(),
    ).toBe("yes");

    // Clean systemd env without DISPLAY/WAYLAND_DISPLAY only returns "no" when seat/session check confirms no graphical session.
    expect(
      await sessionScreenState(
        {},
        manager({ ok: true, output: SERVER }).systemctl,
        confirmedHeadless,
      )(),
    ).toBe("no");
    // Clean systemd env without DISPLAY/WAYLAND_DISPLAY fails closed to "unknown" when a graphical session exists or logind cannot confirm.
    expect(
      await sessionScreenState(
        {},
        manager({ ok: true, output: SERVER }).systemctl,
        graphicalOrUnknown,
      )(),
    ).toBe("unknown");
    expect(
      await sessionScreenState(
        {},
        manager({ ok: true, output: SERVER }).systemctl,
        throwingSessionCheck,
      )(),
    ).toBe("unknown");

    // Failed or missing systemctl always fails closed to "unknown", even if the seat check would say "no".
    expect(
      await sessionScreenState(
        {},
        manager({ ok: false, output: "" }).systemctl,
        confirmedHeadless,
      )(),
    ).toBe("unknown");
    expect(await sessionScreenState({}, () => null, confirmedHeadless)()).toBe("unknown");
    const throwing = Object.assign(async () => {
      throw new Error("dbus unavailable");
    }) as Systemctl;
    expect(await sessionScreenState({}, () => throwing, confirmedHeadless)()).toBe("unknown");
  });
});
