/**
 * Text has no file of its own, so it is written to a per-transfer folder ("outbox") and that file
 * is sent — the same thing Blip's own Paste button does. Files must stay on disk until the transfer
 * finishes, so cleanup is driven by transfer state.
 * Adapted from the Blip Raycast extension (MIT, see NOTICE).
 */
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { TransferStatus, type BlipState } from "./types";

const MAX_NAME_LENGTH = 128;
const MAX_NAME_BYTES = 200;
const GRACE_MS = 10 * 60 * 1000;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i;

export function defaultOutboxRoot() {
  if (process.env.BLIP_MCP_HOME) return join(process.env.BLIP_MCP_HOME, "outbox");
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "blip-mcp", "outbox");
  // Windows uses the temp folder, not %LOCALAPPDATA%: when the server is started by a Store (MSIX)
  // app such as the Claude desktop app, its writes under AppData are redirected into that app's
  // private folder, where Blip can't find the file. The temp folder is not redirected.
  return join(tmpdir(), "blip-mcp", "outbox");
}

/** Mirrors Blip's naming: first 128 characters of the text, made filename-safe, plus ".txt". */
export function textFileName(text: string): string {
  const cleaned = text
    .slice(0, MAX_NAME_LENGTH * 4)
    .replace(/[\\/:*?"<>|]/g, "-")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "");
  let name = "";
  for (const char of Array.from(cleaned).slice(0, MAX_NAME_LENGTH)) {
    if (Buffer.byteLength(name + char, "utf8") > MAX_NAME_BYTES) break;
    name += char;
  }
  name = name.trim().replace(/[. ]+$/, "") || "Text";
  return `${WINDOWS_RESERVED.test(name) ? `${name} (text)` : name}.txt`;
}

/** `name` replaces the text-derived file name. */
export function writeTextFile(root: string, transferId: string, text: string, name?: string): string {
  const dir = join(root, transferId);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, textFileName(name?.replace(/\.txt$/i, "") || text));
  writeFileSync(path, text, "utf8");
  return path;
}

export function removeOutboxEntry(root: string, transferId: string) {
  rmSync(join(root, transferId), { recursive: true, force: true });
}

/** Blip loads its history at launch; an empty history only means "none" once it has been up a while. */
function historyLoaded(state: BlipState, now: number) {
  if (Object.keys(state.transfers ?? {}).length) return true;
  const launched = state.launch_time ? Number(state.launch_time.seconds) * 1000 : undefined;
  return launched !== undefined && now - launched >= 60 * 1000;
}

/** Removes outbox folders whose transfer is finished, gone or abandoned, after a grace period. */
export function cleanOutbox(root: string, state: BlipState, now = Date.now()) {
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return;
  }
  if (!historyLoaded(state, now)) return;
  for (const entry of entries) {
    const dir = join(root, entry);
    try {
      if (now - statSync(dir).mtimeMs < GRACE_MS) continue;
      const transfer = state.transfers?.[entry];
      const finished =
        !transfer ||
        transfer.status === TransferStatus.Completed ||
        transfer.status === TransferStatus.Cancelled ||
        transfer.status === TransferStatus.Created;
      if (finished) rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
  }
}
