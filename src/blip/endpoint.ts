/**
 * Where Blip's engine listens, and how to start Blip when it isn't running.
 * Adapted from the Blip Raycast extension (MIT, see NOTICE). macOS only.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const isMac = process.platform === "darwin";

const MAC_BUNDLE_ID = "net.blip.macos";
const MAC_TEAM_GROUP = "AY8UB8KTUX.blip";

/** The socket path: an explicit override, BLIP_ENDPOINT, or Blip's own on macOS. */
export function resolveEndpoint(override?: string): string | undefined {
  const explicit = (override ?? process.env.BLIP_ENDPOINT)?.trim();
  if (explicit) return explicit;
  if (isMac) return join(homedir(), "Library", "Group Containers", MAC_TEAM_GROUP, "Library", "Caches", "sock");
  return undefined;
}

/** Starts Blip without bringing it to the front. */
export async function launchBlipInBackground(): Promise<void> {
  if (!isMac) throw new Error("Blip can only be started on macOS.");
  await execFileAsync("/usr/bin/open", ["-g", "-b", MAC_BUNDLE_ID]);
}

export { existsSync };
