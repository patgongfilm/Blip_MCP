/**
 * High-level Blip actions built on Dispatch. Everything here runs without opening Blip's UI.
 * Adapted from the Blip Raycast extension (MIT, see NOTICE).
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { BlipClient, StateSnapshot } from "./client";
import { DrpcTimeoutError } from "./drpc";
import { transferError } from "./model";
import { SearchStatus, TransferStatus, type PeerId } from "./types";

export function newId() {
  return randomUUID().toUpperCase();
}

/**
 * Sends files/folders to a peer.
 *
 * Blip opens a transfer window whenever a transfer is created; dispatching
 * create → add → invite → dismiss back to back closes it before it is ever drawn.
 * Dismissing only hides the window: the transfer continues and stays in history.
 */
export async function sendLocations(
  client: BlipClient,
  peer: PeerId,
  locations: string[],
  transferId = newId(),
): Promise<string> {
  if (locations.length === 0) throw new Error("Nothing to send.");
  const missing = locations.filter((path) => !existsSync(path));
  if (missing.length) throw new Error(`Not found: ${missing.join(", ")}`);

  const peerId = { user_id: peer.user_id, device_id: peer.device_id };
  let inviteAttempted = false;
  const invite = () => {
    inviteAttempted = true;
    return client.dispatch("event.TransferInviteRequested", { transfer_id: transferId, peer_id: peerId });
  };
  const remove = () =>
    client.dispatch("event.TransferRemoveRequested", { transfer_id: transferId, delete_files: false }).catch(() => {});
  try {
    await client.dispatch("event.TransferCreateRequested", { transfer_id: transferId, peer_id: peerId });
    await client.dispatch("event.TransferAddContentRequested", { transfer_id: transferId, locations });
    await invite();
  } catch (error) {
    if (!(error instanceof DrpcTimeoutError)) {
      await remove(); // Don't leave a half-built transfer (and its window) behind.
      throw error;
    }
    // Blip was too slow to answer but may have done it anyway: look, then finish the send or undo it.
    const outcome = await finishAfterTimeout(client, transferId, invite, remove, () => inviteAttempted);
    if (outcome === "undone") throw new Error("Blip didn't respond in time, so nothing was sent. Try again.");
    if (outcome === "unknown") {
      throw new Error("Blip didn't confirm the send. Check the transfer list before sending it again.");
    }
  } finally {
    await client.dispatch("event.TransferDismiss", { transfer_id: transferId }).catch(() => {});
  }
  await confirmStarted(client, transferId);
  return transferId;
}

async function finishAfterTimeout(
  client: BlipClient,
  transferId: string,
  invite: () => Promise<void>,
  remove: () => Promise<void>,
  inviteAttempted: () => boolean,
): Promise<"sent" | "undone" | "unknown"> {
  try {
    const transfer = (await client.getState()).state.transfers?.[transferId];
    if (!transfer) return "undone";
    if (transfer.status !== TransferStatus.Created) return "sent";
    if (Object.keys(transfer.archive_stub?.items ?? {}).length > 0) {
      await invite();
      return "sent";
    }
  } catch {
    // The invite may already be out, so the send may have gone through: don't undo or report it unsent.
    if (inviteAttempted()) return "unknown";
  }
  await remove();
  return "undone";
}

const CONFIRM_MS = 2000;

/**
 * Blip checks the files after the invite (e.g. it can't read one). Wait briefly for the transfer
 * to get past "created", and report a failure right away.
 */
async function confirmStarted(client: BlipClient, transferId: string) {
  const deadline = Date.now() + CONFIRM_MS;
  let lastId: string | undefined;
  for (;;) {
    let snapshot: StateSnapshot;
    try {
      const remaining = deadline - Date.now();
      if (lastId && remaining <= 0) return;
      snapshot = await client.getState(lastId ? { lastId, timeoutMs: remaining } : {});
    } catch {
      return;
    }
    lastId = snapshot.id;
    const transfer = snapshot.state.transfers?.[transferId];
    const error = transfer && transferError(transfer);
    if (error) throw new Error(error);
    if (transfer && transfer.status !== TransferStatus.Created) return;
  }
}

/**
 * Polls state until `done` returns a value or the time is up (then returns undefined).
 * Uses Blip's long-poll, so it reacts as soon as anything changes.
 */
export async function waitForState<T>(
  client: BlipClient,
  done: (snapshot: StateSnapshot) => T | undefined,
  timeoutMs: number,
): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  let lastId: string | undefined;
  for (;;) {
    const remaining = deadline - Date.now();
    if (lastId && remaining <= 0) return undefined;
    let snapshot: StateSnapshot;
    try {
      snapshot = await client.getState(lastId ? { lastId, timeoutMs: Math.min(remaining, 25000) } : {});
    } catch (error) {
      if (error instanceof DrpcTimeoutError && lastId) continue; // Nothing changed in this window.
      throw error;
    }
    lastId = snapshot.id;
    const value = done(snapshot);
    if (value !== undefined) return value;
  }
}

/** Searches everyone on Blip by name or email. Returns the state that holds the finished search. */
export async function searchPeople(client: BlipClient, query: string, timeoutMs = 10000) {
  const id = newId();
  await client.dispatch("event.Search", { id, query });
  try {
    const snapshot = await waitForState(
      client,
      (s) => {
        const status = s.state.searches?.[id]?.fetch_status;
        return status === SearchStatus.Complete || status === SearchStatus.Failed ? s : undefined;
      },
      timeoutMs,
    );
    return { id, snapshot };
  } finally {
    client.dispatch("event.AbandonSearch", { id }).catch(() => {});
  }
}
