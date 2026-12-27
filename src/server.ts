/** The MCP server: Blip's actions as tools. */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { newId, searchPeople, sendLocations, waitForState } from "./blip/actions";
import { BlipClient, userMessage } from "./blip/client";
import {
  deviceKindLabel,
  formatBytes,
  formatSpeed,
  listRecipients,
  listTransfers,
  searchResults,
  toTransferRow,
  type Recipient,
  type TransferRow,
} from "./blip/model";
import { cleanOutbox, defaultOutboxRoot, removeOutboxEntry, writeTextFile } from "./blip/outbox";
import type { BlipState } from "./blip/types";

export const SERVER_NAME = "blip";
export const SERVER_VERSION = "0.1.0";

export interface ServerOptions {
  client?: BlipClient;
  outboxRoot?: string;
}

function expandPath(path: string) {
  const trimmed = path.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return join(homedir(), trimmed.slice(2));
  return trimmed;
}

function recipientView(r: Recipient) {
  return {
    id: r.key,
    name: r.name,
    kind: r.kind === "own-device" ? "your device" : "person",
    ...(r.kind === "own-device" ? { device: deviceKindLabel(r.deviceKind) } : { email: r.subtitle }),
    online: r.isOnline,
  };
}

function transferView(row: TransferRow) {
  const items = Object.keys(row.transfer.archive_stub?.items ?? {}).sort();
  return {
    id: row.id,
    title: row.title,
    direction: row.incoming ? "incoming" : "outgoing",
    peer: row.peerName,
    status: row.statusLabel,
    ...(row.errorMessage ? { error: row.errorMessage } : {}),
    size: formatBytes(row.totalBytes),
    ...(row.fraction !== undefined ? { percent: Math.round(row.fraction * 100) } : {}),
    ...(row.isActive && formatSpeed(row.transfer.stats?.kbps) ? { speed: formatSpeed(row.transfer.stats?.kbps) } : {}),
    items: items.slice(0, 25),
    ...(items.length > 25 ? { more_items: items.length - 25 } : {}),
    ...(row.localPaths.length ? { local_paths: row.localPaths.slice(0, 25) } : {}),
    ...(row.updatedAt ? { updated_at: new Date(row.updatedAt).toISOString() } : {}),
    needs_response: row.needsResponse,
    can: {
      pause: row.canPause,
      resume: row.canResume,
      cancel: row.canCancel,
      remove: row.canRemove,
    },
  };
}

const ok = (value: unknown) => ({
  content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
});
const fail = (error: unknown) => ({ content: [{ type: "text" as const, text: userMessage(error) }], isError: true });

export function createServer(options: ServerOptions = {}) {
  const client = options.client ?? new BlipClient();
  const outboxRoot = options.outboxRoot ?? defaultOutboxRoot();
  /** People found by blip_search_people in this session, so they can be sent to by id, name or email. */
  const found = new Map<string, Recipient>();

  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        "Sends files, folders and text through the Blip app (blip.net) on this computer, and manages Blip transfers. " +
        "Blip must be installed and signed in; it is started in the background if needed. " +
        "To send: call blip_list_recipients (or blip_search_people for someone who isn't a contact), then " +
        "blip_send_files or blip_send_text. File paths are absolute paths on this computer. " +
        "Sending delivers real files to real people: only send what the user asked for, to whom they asked.",
    },
  );

  async function state(): Promise<BlipState> {
    const snapshot = await client.getState();
    cleanOutbox(outboxRoot, snapshot.state);
    return snapshot.state;
  }

  function resolveRecipient(s: BlipState, ref: string): Recipient {
    const wanted = ref.trim();
    const known = [...listRecipients(s), ...found.values()];
    const byId = known.find((r) => r.key === wanted);
    if (byId) return byId;
    const lower = wanted.toLowerCase();
    const matches = known.filter((r) => r.name.toLowerCase() === lower || r.subtitle.toLowerCase() === lower);
    const unique = [...new Map(matches.map((r) => [r.key, r])).values()];
    if (unique.length === 1) return unique[0];
    if (unique.length > 1) {
      throw new Error(
        `"${wanted}" matches more than one recipient; use an id: ` +
          unique.map((r) => `${r.name} (${r.subtitle}) = ${r.key}`).join("; "),
      );
    }
    throw new Error(
      `No recipient "${wanted}". Use blip_list_recipients for devices and contacts, or blip_search_people to find someone else on Blip.`,
    );
  }

  function findTransfer(s: BlipState, id: string): TransferRow {
    const transfer = s.transfers?.[id.trim()];
    if (!transfer) throw new Error(`No transfer ${id}. Use blip_list_transfers to see transfer ids.`);
    return toTransferRow(s, transfer);
  }

  const tool = <Shape extends z.ZodRawShape>(
    name: string,
    config: { title: string; description: string; inputSchema: Shape; annotations?: Record<string, boolean> },
    handler: (args: z.objectOutputType<Shape, z.ZodTypeAny>) => Promise<unknown>,
  ) =>
    server.registerTool(name, config, (async (args: z.objectOutputType<Shape, z.ZodTypeAny>) => {
      try {
        return ok(await handler(args));
      } catch (error) {
        return fail(error);
      }
    }) as never);

  const readOnly = { readOnlyHint: true, openWorldHint: false };
  const recipientArg = z
    .string()
    .min(1)
    .describe("Who to send to: an id from blip_list_recipients or blip_search_people, or an exact name or email.");

  tool(
    "blip_status",
    {
      title: "Blip status",
      description: "Check that Blip is running and signed in. Returns the account, this device and Blip's settings.",
      inputSchema: {},
      annotations: readOnly,
    },
    async () => {
      const s = await state();
      const me = Object.values(s.users?.discovered ?? {}).find((u) => u.user_id === s.auth?.user_id);
      const rows = listTransfers(s);
      return {
        signed_in_as: s.auth?.email,
        this_device: me?.devices?.[s.auth?.device_id ?? ""]?.name,
        settings: {
          auto_accept: !s.config?.auto_accept_disabled,
          save_media_to_photos: Boolean(s.config?.auto_save_media_to_library),
          save_folder: s.config?.custom_default_save_path || "Downloads (Blip's default)",
          upload_limit_mbps: s.config?.limit_upload_mbps || "unlimited",
          download_limit_mbps: s.config?.limit_download_mbps || "unlimited",
        },
        transfers: {
          in_progress: rows.filter((r) => r.isOpen).length,
          waiting_for_your_response: rows.filter((r) => r.needsResponse).length,
        },
      };
    },
  );

  tool(
    "blip_list_recipients",
    {
      title: "List Blip recipients",
      description: "List who you can send to: your other devices and your Blip contacts, with online status.",
      inputSchema: { online_only: z.boolean().optional().describe("Only recipients that are online now.") },
      annotations: readOnly,
    },
    async ({ online_only }) => {
      const recipients = listRecipients(await state()).filter((r) => !online_only || r.isOnline);
      return { recipients: recipients.map(recipientView) };
    },
  );

  tool(
    "blip_search_people",
    {
      title: "Search people on Blip",
      description:
        "Find anyone on Blip by name or email (at least 3 characters). Use it for people who aren't in blip_list_recipients.",
      inputSchema: { query: z.string().min(3).describe("Name or email, at least 3 characters.") },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ query }) => {
      const { id, snapshot } = await searchPeople(client, query.trim());
      if (!snapshot) throw new Error("Blip's search didn't finish in time. Try again.");
      const results = searchResults(snapshot.state, id);
      for (const r of results) found.set(r.key, r);
      return { people: results.map(recipientView) };
    },
  );

  tool(
    "blip_send_files",
    {
      title: "Send files with Blip",
      description:
        "Send files and folders (any size) to a device or person through Blip. Returns the transfer id once the transfer has started; " +
        "use blip_wait_for_transfer or blip_list_transfers to follow it. Files go to your own devices right away; other people may need to accept.",
      inputSchema: {
        recipient: recipientArg,
        paths: z.array(z.string().min(1)).min(1).describe("Absolute paths of the files and folders on this computer. ~ is expanded."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ recipient, paths }) => {
      const locations = paths.map(expandPath);
      const relative = locations.filter((p) => !isAbsolute(p));
      if (relative.length) throw new Error(`Use absolute paths. Not absolute: ${relative.join(", ")}`);
      const resolved = locations.map((p) => resolve(p));
      const missing = resolved.filter((p) => !existsSync(p));
      if (missing.length) throw new Error(`Not found: ${missing.join(", ")}`);
      const s = await state();
      const to = resolveRecipient(s, recipient);
      const transferId = await sendLocations(client, to.peerId, resolved);
      const row = (await client.getState()).state.transfers?.[transferId];
      return {
        sent_to: to.name,
        transfer: row ? transferView(toTransferRow(s, row)) : { id: transferId, status: "Started" },
      };
    },
  );

  tool(
    "blip_send_text",
    {
      title: "Send text with Blip",
      description:
        "Send a piece of text (a note, a link, a snippet) to a device or person through Blip. It arrives as a .txt file, like Blip's own Paste button.",
      inputSchema: {
        recipient: recipientArg,
        text: z.string().min(1).describe("The text to send."),
        name: z.string().optional().describe("File name for the text (without .txt). Defaults to the start of the text."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ recipient, text, name }) => {
      if (!text.trim()) throw new Error("The text is empty.");
      const to = resolveRecipient(await state(), recipient);
      const transferId = newId();
      const path = writeTextFile(outboxRoot, transferId, text, name);
      try {
        await sendLocations(client, to.peerId, [path], transferId);
      } catch (error) {
        const started = await client
          .getState()
          .then((s) => Boolean(s.state.transfers?.[transferId]))
          .catch(() => true);
        if (!started) removeOutboxEntry(outboxRoot, transferId);
        throw error;
      }
      return { sent_to: to.name, transfer_id: transferId, file_name: basename(path) };
    },
  );

  tool(
    "blip_list_transfers",
    {
      title: "List Blip transfers",
      description: "List transfers with progress: those in progress, those waiting for you to accept, or the whole history.",
      inputSchema: {
        show: z
          .enum(["open", "needs_response", "all"])
          .optional()
          .describe("open = not finished (default); needs_response = incoming, waiting for you; all = with history."),
        limit: z.number().int().min(1).max(100).optional().describe("Most transfers to return (default 20)."),
      },
      annotations: readOnly,
    },
    async ({ show = "open", limit = 20 }) => {
      const rows = listTransfers(await state()).filter((r) =>
        show === "all" ? true : show === "open" ? r.isOpen : r.needsResponse,
      );
      return { total: rows.length, transfers: rows.slice(0, limit).map(transferView) };
    },
  );

  tool(
    "blip_wait_for_transfer",
    {
      title: "Wait for a Blip transfer",
      description:
        "Wait until a transfer finishes, fails, is paused or needs your response, then return it. Returns its current state if the time runs out.",
      inputSchema: {
        transfer_id: z.string().min(1),
        timeout_seconds: z.number().int().min(1).max(110).optional().describe("How long to wait (default 30, at most 110)."),
      },
      annotations: readOnly,
    },
    async ({ transfer_id, timeout_seconds = 30 }) => {
      findTransfer(await state(), transfer_id);
      let latest: TransferRow | undefined;
      const settled = await waitForState(
        client,
        (snapshot) => {
          const transfer = snapshot.state.transfers?.[transfer_id.trim()];
          if (!transfer) throw new Error(`Transfer ${transfer_id} was removed.`);
          latest = toTransferRow(snapshot.state, transfer);
          const paused = latest.canResume;
          return !latest.isOpen || latest.needsResponse || paused || latest.errorMessage ? latest : undefined;
        },
        timeout_seconds * 1000,
      );
      const row = settled ?? latest;
      return { finished: Boolean(settled && !settled.isOpen), still_waiting: !settled, transfer: row && transferView(row) };
    },
  );

  tool(
    "blip_respond_to_transfer",
    {
      title: "Accept or decline a Blip transfer",
      description: "Accept or decline an incoming transfer that is waiting for you.",
      inputSchema: {
        transfer_id: z.string().min(1),
        action: z.enum(["accept", "decline"]),
        save_path: z.string().optional().describe("Folder to save into when accepting (absolute). Defaults to Blip's save folder."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ transfer_id, action, save_path }) => {
      const row = findTransfer(await state(), transfer_id);
      if (!row.needsResponse) throw new Error(`"${row.title}" isn't waiting for a response (it is ${row.statusLabel}).`);
      if (action === "decline") {
        await client.dispatch("event.TransferDeclineRequested", { transfer_id: row.id });
        return `Declined "${row.title}" from ${row.peerName}.`;
      }
      const folder = save_path ? resolve(expandPath(save_path)) : "";
      if (save_path && !isAbsolute(expandPath(save_path))) throw new Error("save_path must be an absolute path.");
      if (folder && !existsSync(folder)) throw new Error(`Folder not found: ${folder}`);
      await client.dispatch("event.TransferAcceptanceRequested", { transfer_id: row.id, save_path: folder });
      return `Accepted "${row.title}" from ${row.peerName}.`;
    },
  );

  tool(
    "blip_control_transfer",
    {
      title: "Pause, resume or cancel a Blip transfer",
      description: "Pause, resume or cancel a transfer. Cancel stops it for good.",
      inputSchema: { transfer_id: z.string().min(1), action: z.enum(["pause", "resume", "cancel"]) },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async ({ transfer_id, action }) => {
      const row = findTransfer(await state(), transfer_id);
      const allowed = { pause: row.canPause, resume: row.canResume, cancel: row.canCancel }[action];
      if (!allowed) throw new Error(`Can't ${action} "${row.title}": it is ${row.statusLabel}.`);
      const event = {
        pause: "event.TransferPauseRequested",
        resume: "event.TransferResume",
        cancel: "event.TransferCancellationRequested",
      }[action];
      await client.dispatch(event, { transfer_id: row.id });
      return `${{ pause: "Paused", resume: "Resumed", cancel: "Canceled" }[action]} "${row.title}".`;
    },
  );

  tool(
    "blip_remove_transfer",
    {
      title: "Remove a Blip transfer from history",
      description:
        "Remove a finished transfer from Blip's history. With delete_files, the received files are deleted from disk too, which can't be undone.",
      inputSchema: {
        transfer_id: z.string().min(1),
        delete_files: z.boolean().optional().describe("Also delete the received files from disk (default false)."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async ({ transfer_id, delete_files = false }) => {
      const row = findTransfer(await state(), transfer_id);
      if (!row.canRemove) throw new Error(`"${row.title}" is still ${row.statusLabel}. Cancel it first.`);
      if (delete_files && !row.incoming) throw new Error("delete_files only applies to received transfers.");
      await client.dispatch("event.TransferRemoveRequested", { transfer_id: row.id, delete_files });
      return `Removed "${row.title}" from history${delete_files ? " and deleted its files" : ""}.`;
    },
  );

  tool(
    "blip_update_settings",
    {
      title: "Change Blip settings",
      description: "Change Blip's settings. Only the settings you pass are changed.",
      inputSchema: {
        auto_accept: z.boolean().optional().describe("Accept incoming transfers automatically."),
        save_media_to_photos: z.boolean().optional().describe("Save received photos and videos to Photos."),
        save_folder: z.string().optional().describe("Folder for received files (absolute). Empty string restores Downloads."),
        upload_limit_mbps: z.number().int().min(0).max(100000).optional().describe("Sending speed limit; 0 = unlimited."),
        download_limit_mbps: z.number().int().min(0).max(100000).optional().describe("Receiving speed limit; 0 = unlimited."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      const s = await state();
      const changed: string[] = [];
      if (args.auto_accept !== undefined) {
        await client.dispatch("event.TransferSetAutoAccept", { auto_accept: args.auto_accept });
        changed.push(`auto-accept ${args.auto_accept ? "on" : "off"}`);
      }
      if (args.save_media_to_photos !== undefined) {
        await client.dispatch("event.TransferSetAutoSaveToMediaLibrary", { auto_save: args.save_media_to_photos });
        changed.push(`save media to Photos ${args.save_media_to_photos ? "on" : "off"}`);
      }
      if (args.save_folder !== undefined) {
        const raw = expandPath(args.save_folder);
        if (raw && !isAbsolute(raw)) throw new Error("save_folder must be an absolute path.");
        if (raw && !existsSync(raw)) throw new Error(`Folder not found: ${raw}`);
        await client.dispatch("event.TransferSetCustomDefaultSavePath", { path: raw ? resolve(raw) : "" });
        changed.push(raw ? `save folder ${resolve(raw)}` : "save folder back to Downloads");
      }
      if (args.upload_limit_mbps !== undefined || args.download_limit_mbps !== undefined) {
        const upload = args.upload_limit_mbps ?? s.config?.limit_upload_mbps ?? 0;
        const download = args.download_limit_mbps ?? s.config?.limit_download_mbps ?? 0;
        await client.dispatch("event.TransferSetSpeedLimits", { upload_mbps: upload, download_mbps: download });
        changed.push(`speed limits: up ${upload || "unlimited"}, down ${download || "unlimited"} Mbps`);
      }
      if (!changed.length) throw new Error("Pass at least one setting to change.");
      return `Updated: ${changed.join("; ")}.`;
    },
  );

  return server;
}
