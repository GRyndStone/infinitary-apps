import { systemSystemctl } from "@core/helper/background";
import type { Systemctl } from "@core/helper/serviceLifecycle";
import type { ScreenReading } from "@core/host";
import { hostEnv } from "@core/hostEnv";
import { findOnPath } from "@core/userBin";

/**
 * Tri-state reading of whether this user's desktop session has a display on
 * Linux: `yes` when the run started with a display or the user's systemd
 * exports `DISPLAY`/`WAYLAND_DISPLAY`, `no` only when systemd answered cleanly
 * without either variable, and `unknown` when `systemctl` is absent or failed.
 * Separating `no` from `unknown` lets remote custody initialization fail closed
 * on a headed Linux home whose display probe failed.
 */
export function sessionScreenState(
  startedWith: NodeJS.ProcessEnv,
  systemctl: () => Systemctl | null = userSystemctl,
): () => Promise<ScreenReading> {
  const started = Boolean(startedWith.DISPLAY || startedWith.WAYLAND_DISPLAY);
  return async () => {
    if (started) return "yes";
    const program = systemctl();
    if (!program) return "unknown";
    const read = await program(["--user", "show-environment"]).catch(() => undefined);
    if (!read?.ok) return "unknown";
    return read.output.split("\n").some((line) => /^(DISPLAY|WAYLAND_DISPLAY)=\S/.test(line.trim()))
      ? "yes"
      : "no";
  };
}

/**
 * Whether this user's desktop session can show the secret store's prompt on
 * Linux (docs/secrets.md, "Opening GNOME Keyring with its password"), asked
 * at each Unlock and each ask card. Only a confirmed `yes` offers a local
 * store prompt; a user manager that does not answer reads as false.
 */
export function sessionScreen(
  startedWith: NodeJS.ProcessEnv,
  systemctl: () => Systemctl | null = userSystemctl,
): () => Promise<boolean> {
  const state = sessionScreenState(startedWith, systemctl);
  return async () => (await state()) === "yes";
}

function userSystemctl(): Systemctl | null {
  const found = findOnPath("systemctl", hostEnv());
  return found ? systemSystemctl(found) : null;
}
