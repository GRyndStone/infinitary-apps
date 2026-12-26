import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import {
  createLinuxFreshAuthentication,
  linuxDesktop,
  linuxNoGraphicalSession,
  POLKIT_ACTION,
  type PolkitPrograms,
  trustedProgram,
} from "./linuxFreshAuthentication";

// Intent: INF-1105 - fresh system authentication for a human Allow on Linux
// (docs/secrets.md, "Trusted approvals"): only polkit's own yes confirms, and
// nothing the person's agents can write - a program on the search path, a
// bus address in the environment - answers in its place.

/**
 * Records the request, rejects polkit's privileged-only details, prints
 * `stdout`, then answers with `code`.
 */
function standIn(dir: string, name: string, code: number, stdout = ""): string {
  const path = join(dir, name);
  writeFileSync(
    path,
    // INF-1109's real non-root probe returned 127 before any prompt when the
    // app supplied --detail. Keep that observed refusal in this command fixture.
    `#!/bin/sh\nprintf '%s\\n' "$@" > "${path}.args"\nenv > "${path}.env"\nfor arg in "$@"; do [ "$arg" != --detail ] || exit 127; done\nprintf '%s' '${stdout}'\nexit ${code}\n`,
  );
  chmodSync(path, 0o755);
  return path;
}

/**
 * `pkaction --action-id` as real polkit answers it, measured by INF-8342 with
 * the package's policy installed: polkitd 124 (Ubuntu 24.04) prints the
 * action's id and exits 0, polkitd 0.105 (Ubuntu 22.04) prints it and exits 1,
 * and both print nothing on standard output and exit 1 for an action they do
 * not have.
 */
const PKACTION = {
  polkit124: { code: 0, stdout: `${POLKIT_ACTION}\n` },
  polkit0105: { code: 1, stdout: `${POLKIT_ACTION}\n` },
  missing: { code: 1, stdout: "" },
} as const;
type PkactionAnswer = (typeof PKACTION)[keyof typeof PKACTION];

function polkit(
  check: number,
  action: PkactionAnswer = PKACTION.polkit124,
): { dir: string; programs: PolkitPrograms } {
  const dir = scratchDir("secrets-polkit-");
  return {
    dir,
    programs: {
      pkcheck: standIn(dir, "pkcheck", check),
      pkaction: standIn(dir, "pkaction", action.code, action.stdout),
    },
  };
}

/** polkitd's refusal, as busctl prints it, when the session already has an agent. */
const AGENT_EXISTS_WORDS =
  "Call failed: An authentication agent already exists for the given subject";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("polkit commands the app trusts", () => {
  it("trusts root's system program and refuses one this user could change", async () => {
    expect(await trustedProgram("/bin/sh")).toBeDefined();
    const { programs } = polkit(0);
    expect(await trustedProgram(programs.pkcheck)).toBeUndefined();
    expect(await trustedProgram(join(scratchDir("secrets-polkit-"), "missing"))).toBeUndefined();
  });
});

describe.skipIf(process.platform !== "linux")("Linux fresh authentication", () => {
  it("confirms only on polkit's yes, for this one process, with an environment of its own", async () => {
    vi.stubEnv("DBUS_SYSTEM_BUS_ADDRESS", "unix:path=/tmp/an-agents-bus");
    const { programs } = polkit(0);
    const system = createLinuxFreshAuthentication(programs);
    expect(await system?.confirm("Use Staging deploy token for deploy.sh")).toBe(true);
    const args = readFileSync(`${programs.pkcheck}.args`, "utf8").trim().split("\n");
    expect(args).toEqual([
      "--action-id",
      POLKIT_ACTION,
      "--process",
      expect.stringMatching(new RegExp(`^${process.pid},\\d+,${process.getuid?.()}$`)),
      "--allow-user-interaction",
    ]);
    const env = readFileSync(`${programs.pkcheck}.env`, "utf8");
    expect(env).not.toContain("DBUS_SYSTEM_BUS_ADDRESS");
    expect(env).toContain("PATH=/usr/bin:/bin\n");
  });

  // pkcheck's answers: not authorized, no agent to ask, dismissed, and an error.
  it.each([1, 2, 3, 127])("approves nothing when pkcheck answers %i", async (code) => {
    const { programs } = polkit(code);
    expect(await createLinuxFreshAuthentication(programs)?.confirm("Use a secret")).toBe(false);
  });

  // Intent: INF-8342 - a package install on polkit 0.105 (Ubuntu 22.04),
  // whose pkaction exits 1 even for an installed action, reads the action as
  // installed, while a missing action still reads as unable to confirm.
  it.each([
    { polkit: "polkitd 124, the action installed", action: PKACTION.polkit124, can: true },
    { polkit: "polkitd 0.105, the action installed", action: PKACTION.polkit0105, can: true },
    { polkit: "the action missing", action: PKACTION.missing, can: false },
  ])("is available only where polkit knows the app's action: $polkit", async ({ action, can }) => {
    const { programs } = polkit(2, action);
    expect(await createLinuxFreshAuthentication(programs)?.available()).toBe(can);
    expect(readFileSync(`${programs.pkaction}.args`, "utf8").trim().split("\n")).toEqual([
      "--action-id",
      POLKIT_ACTION,
    ]);
  });

  // Intent: INF-7920 - a package install whose session polkit will not ask (a
  // remote desktop, an SSH start, an inactive session) cannot confirm, so it
  // offers no allow that comes back unconfirmed. The exits are real polkit's
  // dialog-less answers measured by INF-8328 on Debian 12 and Ubuntu 22.04: 2
  // ("requires authentication and -u wasn't passed") in the local session or
  // a user service under it, 1 ("Not authorized") over SSH, in a remote
  // session or outside every session.
  it.each([
    [2, true],
    [0, true],
    [1, false],
    [127, false],
  ])(
    "asks polkit without a dialog whether this session could confirm: exit %i is %s",
    async (code, can) => {
      const { programs } = polkit(code);
      expect(await createLinuxFreshAuthentication(programs)?.available()).toBe(can);
      const args = readFileSync(`${programs.pkcheck}.args`, "utf8").trim().split("\n");
      expect(args).toEqual([
        "--action-id",
        POLKIT_ACTION,
        "--process",
        expect.stringMatching(new RegExp(`^${process.pid},\\d+,${process.getuid?.()}$`)),
      ]);
    },
  );

  // Intent: INF-8536 - a local session polkit would ask but that has no
  // authentication agent (a console, or a desktop that runs none) cannot
  // confirm either: polkit answers a press there with exit 2, unconfirmed, so
  // it offers no allow. The busctl answers are real polkitd 122's on Debian 12
  // in a tty1 session with and without a session agent registered.
  describe("a session polkit would ask", () => {
    /** Answers logind's session id, then polkit's registration with `exit` and `stderr`. */
    function busctl(dir: string, exit: number, stderr = ""): string {
      const path = join(dir, "busctl");
      writeFileSync(
        path,
        `#!/bin/sh\nprintf '%s\\n' "$@" >> "${path}.args"\nenv > "${path}.env"\n` +
          `[ "$2" = get-property ] && { echo 's "7"'; exit 0; }\n` +
          `printf '%s\\n' '${stderr}' >&2\nexit ${exit}\n`,
      );
      chmodSync(path, 0o755);
      return path;
    }

    it.each([
      {
        session: "with an agent, polkit refuses a second one",
        exit: 1,
        stderr: AGENT_EXISTS_WORDS,
        can: true,
      },
      {
        session: "with no agent, polkit takes the check's own",
        exit: 0,
        stderr: "",
        can: false,
      },
      {
        session: "when polkit refuses for another reason",
        exit: 1,
        stderr: "Call failed: Cannot determine session the caller is in",
        can: true,
      },
    ])("$session: can confirm is $can", async ({ exit, stderr, can }) => {
      vi.stubEnv("DBUS_SYSTEM_BUS_ADDRESS", "unix:path=/tmp/an-agents-bus");
      const { dir, programs } = polkit(2);
      const withBus = { ...programs, busctl: busctl(dir, exit, stderr) };
      expect(await createLinuxFreshAuthentication(withBus)?.available()).toBe(can);
      const args = readFileSync(`${withBus.busctl}.args`, "utf8").trim().split("\n");
      expect(args).toEqual([
        "--system",
        "get-property",
        "org.freedesktop.login1",
        "/org/freedesktop/login1/session/auto",
        "org.freedesktop.login1.Session",
        "Id",
        "--system",
        "call",
        "org.freedesktop.PolicyKit1",
        "/org/freedesktop/PolicyKit1/Authority",
        "org.freedesktop.PolicyKit1.Authority",
        "RegisterAuthenticationAgent",
        "(sa{sv})ss",
        "unix-session",
        "1",
        "session-id",
        "s",
        "7",
        "C",
        "/app/infinitary/AgentProbe",
      ]);
      expect(readFileSync(`${withBus.busctl}.env`, "utf8")).not.toContain(
        "DBUS_SYSTEM_BUS_ADDRESS",
      );
    });

    it("needs no agent where a local rule already allows it", async () => {
      const { dir, programs } = polkit(0);
      const withBus = { ...programs, busctl: busctl(dir, 0) };
      expect(await createLinuxFreshAuthentication(withBus)?.available()).toBe(true);
      expect(existsSync(`${withBus.busctl}.args`)).toBe(false);
    });
  });

  it("never runs a polkit command from the person's search path", async () => {
    const { dir, programs } = polkit(0);
    vi.stubEnv("PATH", `${dir}:${process.env.PATH ?? ""}`);
    const system = createLinuxFreshAuthentication();
    // The runner has no policy for the app's action, so the real polkit, where present, says no.
    expect(await system?.confirm("Use a secret")).toBe(false);
    expect(await system?.available()).toBe(false);
    expect(existsSync(`${programs.pkcheck}.args`)).toBe(false);
    expect(existsSync(`${programs.pkaction}.args`)).toBe(false);
  });
});

// Intent: #479, after INF-11736's reproduction - on a computer whose own desktop
// polkit cannot reach, Settings -> Secrets' notice names setting up an
// approving device instead of a desktop session there that cannot be had
// (docs/secrets.md, "On a computer that cannot confirm you").
describe("why this computer's own desktop is out of polkit's reach", () => {
  type Answer = { code: number; stdout?: string; stderr?: string };
  /** busctl, answering each call by the method or property it reads, as `answers` recorded it. */
  function busctl(answers: Record<"ListSeats" | "CanGraphical" | "Remote", Answer>): string {
    const path = join(scratchDir("secrets-logind-"), "busctl");
    for (const [name, answer] of Object.entries(answers)) {
      writeFileSync(`${path}.${name}.out`, answer.stdout ?? "");
      writeFileSync(`${path}.${name}.err`, answer.stderr ?? "");
      writeFileSync(`${path}.${name}.code`, String(answer.code));
    }
    writeFileSync(
      path,
      `#!/bin/sh\nprintf '%s\\n' "$*" >> "${path}.args"\n` +
        `cat "${path}.$6.out"; cat "${path}.$6.err" >&2; exit "$(cat "${path}.$6.code")"\n`,
    );
    chmodSync(path, 0o755);
    return path;
  }

  // busctl's own answers on Ubuntu 24.04 (systemd 255), read from a process in
  // the user's service manager, where the app's main process runs: a seat
  // without its display drivers, a console login on tty1, an SSH login, and
  // nobody logged in (logind then has no `auto` session).
  const SEAT0 = { code: 0, stdout: 'a(so) 1 "seat0" "/org/freedesktop/login1/seat/seat0"\n' };
  const GRAPHICAL = { code: 0, stdout: "b true\n" };
  const TEXT_ONLY = { code: 0, stdout: "b false\n" };
  const REMOTE = { code: 0, stdout: "b true\n" };
  const LOCAL = { code: 0, stdout: "b false\n" };
  const NOBODY = {
    code: 1,
    stderr:
      "Failed to get property Remote on interface org.freedesktop.login1.Session: Unknown object '/org/freedesktop/login1/session/auto'.\n",
  };

  it.each([
    {
      computer: "a seat with no display, logged in at its console",
      answers: { ListSeats: SEAT0, CanGraphical: TEXT_ONLY, Remote: LOCAL },
      desktop: "none",
    },
    {
      computer: "a seat with no display, reached over SSH",
      answers: { ListSeats: SEAT0, CanGraphical: TEXT_ONLY, Remote: REMOTE },
      desktop: "none",
    },
    {
      computer: "a seat that can show a desktop, reached over SSH",
      answers: { ListSeats: SEAT0, CanGraphical: GRAPHICAL, Remote: REMOTE },
      desktop: "remote",
    },
    {
      computer: "a seat that can show a desktop, logged in at it",
      answers: { ListSeats: SEAT0, CanGraphical: GRAPHICAL, Remote: LOCAL },
      desktop: undefined,
    },
    {
      computer: "a seat that can show a desktop, with nobody logged in",
      answers: { ListSeats: SEAT0, CanGraphical: GRAPHICAL, Remote: NOBODY },
      desktop: undefined,
    },
  ])("$computer reads $desktop", async ({ answers, desktop }) => {
    expect(await linuxDesktop(busctl(answers))()).toBe(desktop);
  });

  it("reads nothing when logind does not answer", async () => {
    const program = busctl({
      // busctl's answer on the same system with no system bus to reach.
      ListSeats: { code: 1, stderr: "Failed to connect to bus: No such file or directory\n" },
      CanGraphical: TEXT_ONLY,
      Remote: REMOTE,
    });
    expect(await linuxDesktop(program)()).toBeUndefined();
    expect(readFileSync(`${program}.args`, "utf8").trim().split("\n")).toEqual([
      "--system call org.freedesktop.login1 /org/freedesktop/login1 org.freedesktop.login1.Manager ListSeats",
    ]);
  });

  function sessionBusctl(
    answers: Record<string, { code: number; stdout?: string; stderr?: string }>,
  ) {
    const dir = scratchDir("linux-headless-sessions-");
    const path = join(dir, "busctl");
    for (const [key, answer] of Object.entries(answers)) {
      writeFileSync(`${path}.${key}.out`, answer.stdout ?? "");
      writeFileSync(`${path}.${key}.err`, answer.stderr ?? "");
      writeFileSync(`${path}.${key}.code`, String(answer.code));
    }
    writeFileSync(
      path,
      `#!/bin/sh\nkey="$(basename "$4")_$6"\ncat "${path}.$key.out"; cat "${path}.$key.err" >&2; exit "$(cat "${path}.$key.code")"\n`,
    );
    chmodSync(path, 0o755);
    return path;
  }

  it.each<{
    label: string;
    answers: Record<string, { code: number; stdout?: string; stderr?: string }>;
    expected: "no" | "unknown";
  }>([
    {
      label: "seat with no display hardware (CanGraphical=false)",
      answers: { login1_ListSeats: SEAT0, seat0_CanGraphical: TEXT_ONLY },
      expected: "no",
    },
    {
      label: "zero seats listed by logind",
      answers: { login1_ListSeats: { code: 0, stdout: "a(so) 0\n" } },
      expected: "no",
    },
    {
      label: "graphical seat with zero sessions",
      answers: {
        login1_ListSeats: SEAT0,
        seat0_CanGraphical: GRAPHICAL,
        login1_ListSessions: { code: 0, stdout: "a(susso) 0\n" },
      },
      expected: "no",
    },
    {
      label: "graphical seat with only SSH tty and closing sessions",
      answers: {
        login1_ListSeats: SEAT0,
        seat0_CanGraphical: GRAPHICAL,
        login1_ListSessions: {
          code: 0,
          stdout:
            'a(susso) 2 "10" 1000 "sam" "" "/org/freedesktop/login1/session/_310" "11" 1000 "sam" "seat0" "/org/freedesktop/login1/session/_311"\n',
        },
        _310_Type: { code: 0, stdout: 's "tty"\ns ""\ns "active"\n' },
        _311_Type: { code: 0, stdout: 's "wayland"\ns "wayland-0"\ns "closing"\n' },
      },
      expected: "no",
    },
    {
      label: "graphical Wayland session present without exported systemd display env",
      answers: {
        login1_ListSeats: SEAT0,
        seat0_CanGraphical: GRAPHICAL,
        login1_ListSessions: {
          code: 0,
          stdout: 'a(susso) 1 "2" 1000 "sam" "seat0" "/org/freedesktop/login1/session/_32"\n',
        },
        _32_Type: { code: 0, stdout: 's "wayland"\ns ""\ns "active"\n' },
      },
      expected: "unknown",
    },
    {
      label: "graphical X11 session without seat (remote X11 or VNC)",
      answers: {
        login1_ListSeats: SEAT0,
        seat0_CanGraphical: GRAPHICAL,
        login1_ListSessions: {
          code: 0,
          stdout: 'a(susso) 1 "3" 1000 "sam" "" "/org/freedesktop/login1/session/_33"\n',
        },
        _33_Type: { code: 0, stdout: 's "x11"\ns ":10"\ns "active"\n' },
      },
      expected: "unknown",
    },
    {
      label: "live local tty session on a graphical seat (e.g. startx)",
      answers: {
        login1_ListSeats: SEAT0,
        seat0_CanGraphical: GRAPHICAL,
        login1_ListSessions: {
          code: 0,
          stdout: 'a(susso) 1 "4" 1000 "sam" "seat0" "/org/freedesktop/login1/session/_34"\n',
        },
        _34_Type: { code: 0, stdout: 's "tty"\ns ""\ns "active"\n' },
      },
      expected: "unknown",
    },
    {
      label: "session carrying a Display value",
      answers: {
        login1_ListSeats: SEAT0,
        seat0_CanGraphical: GRAPHICAL,
        login1_ListSessions: {
          code: 0,
          stdout: 'a(susso) 1 "5" 1000 "sam" "" "/org/freedesktop/login1/session/_35"\n',
        },
        _35_Type: { code: 0, stdout: 's "unspecified"\ns ":0"\ns "online"\n' },
      },
      expected: "unknown",
    },
    {
      label: "ListSessions fails on a graphical seat",
      answers: {
        login1_ListSeats: SEAT0,
        seat0_CanGraphical: GRAPHICAL,
        login1_ListSessions: { code: 1, stderr: "Failed to connect to bus\n" },
      },
      expected: "unknown",
    },
    {
      label: "session property query fails",
      answers: {
        login1_ListSeats: SEAT0,
        seat0_CanGraphical: GRAPHICAL,
        login1_ListSessions: {
          code: 0,
          stdout: 'a(susso) 1 "6" 1000 "sam" "" "/org/freedesktop/login1/session/_36"\n',
        },
        _36_Type: { code: 1, stderr: "Unknown object\n" },
      },
      expected: "unknown",
    },
    {
      label: "ListSeats fails",
      answers: {
        login1_ListSeats: { code: 1, stderr: "Failed to connect to bus\n" },
      },
      expected: "unknown",
    },
  ])("linuxNoGraphicalSession: $label -> $expected", async ({ answers, expected }) => {
    expect(await linuxNoGraphicalSession(sessionBusctl(answers))()).toBe(expected);
  });
});
