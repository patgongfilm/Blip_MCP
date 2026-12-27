/**
 * Where Blip's engine listens, and how to start Blip when it isn't running.
 * Adapted from the Blip Raycast extension (MIT, see NOTICE). macOS and Windows.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const isMac = process.platform === "darwin";
export const isWindows = process.platform === "win32";

const MAC_BUNDLE_ID = "net.blip.macos";
const MAC_TEAM_GROUP = "AY8UB8KTUX.blip";

const WINDOWS_SOCKET_DIR = "net.blip.desktop";
/** Blip's Microsoft Store package; its app ID is stable across versions. */
const WINDOWS_PACKAGE_FAMILY = "BlipStudioInc.BlipApp_eydxbjyejh39j";

function localAppData() {
  return process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
}

/** The socket path: an explicit override, BLIP_ENDPOINT, or Blip's own. */
export function resolveEndpoint(override?: string): string | undefined {
  const explicit = (override ?? process.env.BLIP_ENDPOINT)?.trim();
  if (explicit) return explicit;
  if (isMac) return join(homedir(), "Library", "Group Containers", MAC_TEAM_GROUP, "Library", "Caches", "sock");
  if (isWindows) {
    // Blip 1.2.8 (Microsoft Store app) listens on a Unix-domain socket in the user's temp folder.
    const candidates = [...new Set([tmpdir(), join(localAppData(), "Temp")])].map((dir) =>
      join(dir, WINDOWS_SOCKET_DIR, "sock"),
    );
    return candidates.find((path) => existsSync(path)) ?? candidates[0];
  }
  return undefined;
}

/** Starts Blip without bringing it to the front (on Windows, Blip decides whether to show its window). */
export async function launchBlipInBackground(): Promise<void> {
  if (isMac) {
    await execFileAsync("/usr/bin/open", ["-g", "-b", MAC_BUNDLE_ID]);
  } else if (isWindows) {
    if (!existsSync(join(localAppData(), "Packages", WINDOWS_PACKAGE_FAMILY))) throw new Error("Blip isn't installed.");
    // Explorer starts Store apps by ID; it exits with code 1 even on success, so its exit code is ignored.
    await execFileAsync("explorer.exe", [`shell:AppsFolder\\${WINDOWS_PACKAGE_FAMILY}!Blip`]).catch(() => {});
  } else {
    throw new Error("Blip can only be started on macOS and Windows.");
  }
}
