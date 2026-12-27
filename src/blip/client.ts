/**
 * Talks to Blip's local engine. Two calls exist:
 *   GetState(last_rcvd?) → whole app state (long-polls until it changes when last_rcvd is set)
 *   Dispatch(Any event)  → performs an action
 * Adapted from the Blip Raycast extension (MIT, see NOTICE).
 */
import { createConnection } from "node:net";
import { DrpcError, unaryCall } from "./drpc";
import { isMac, isWindows, launchBlipInBackground, resolveEndpoint } from "./endpoint";
import { WindowsBridge } from "./windows-bridge";
import { EXPECTED_STATE_VERSION, decode, encode, encodeEvent } from "./schema";
import type { BlipState } from "./types";

export class BlipNotRunningError extends Error {}
export class BlipNotInstalledError extends Error {
  constructor() {
    super("Blip couldn't be started. Install Blip from blip.net, sign in, then try again.");
  }
}
export class BlipNotSignedInError extends Error {
  constructor() {
    super("Blip isn't signed in. Open Blip and sign in.");
  }
}
export class BlipIncompatibleError extends Error {
  constructor(detail: string) {
    super(`This Blip version isn't supported by blip-mcp yet; Blip was probably updated (${detail}).`);
  }
}

/** The only events this server will ever dispatch. Account, device and blocking events are left out on purpose. */
const ALLOWED_EVENTS = new Set([
  "event.TransferCreateRequested",
  "event.TransferAddContentRequested",
  "event.TransferInviteRequested",
  "event.TransferDismiss",
  "event.TransferRemoveRequested",
  "event.TransferPauseRequested",
  "event.TransferResume",
  "event.TransferCancellationRequested",
  "event.TransferDeclineRequested",
  "event.TransferAcceptanceRequested",
  "event.TransferSetAutoAccept",
  "event.TransferSetAutoSaveToMediaLibrary",
  "event.TransferSetCustomDefaultSavePath",
  "event.TransferSetSpeedLimits",
  "event.Search",
  "event.AbandonSearch",
]);

export interface StateSnapshot {
  id: string;
  state: BlipState;
}

const CALL_TIMEOUT_MS = 5000;
const LAUNCH_WAIT_MS = 15000;
const LAUNCH_POLL_MS = 500;

/** Nothing was sent: Blip isn't listening. Safe to start Blip and retry, even for Dispatch. */
function isNotListening(error: unknown) {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ECONNREFUSED";
}

function asIncompatible(error: unknown): Error {
  if (error instanceof DrpcError && /unknown rpc|unknown method|proto:/i.test(error.message)) {
    return new BlipIncompatibleError(error.message);
  }
  return error instanceof Error ? error : new Error(String(error));
}

/** A message fit for people: protocol-level failures become "Blip isn't responding". */
export function userMessage(error: unknown): string {
  if (error instanceof DrpcError) return "Blip isn't responding. Try again in a moment, or quit and reopen Blip.";
  return error instanceof Error ? error.message : String(error);
}

export class BlipClient {
  private launching?: Promise<void>;

  constructor(
    private readonly options: {
      /** Socket path to use instead of Blip's (for tests). */
      endpoint?: string;
      /** How to start Blip (replaceable for tests). */
      launch?: () => Promise<void>;
      /** Reach the socket through the Windows helper, run with this PowerShell (for tests). */
      bridgePowerShell?: string;
    } = {},
  ) {
    if (options.bridgePowerShell || isWindows) {
      this.bridge = new WindowsBridge(() => this.endpoint(), options.bridgePowerShell);
    }
  }

  /** Set on Windows, where Node can't open Blip's socket itself. */
  private readonly bridge?: WindowsBridge;

  /** Stops the Windows helper, if one was started. */
  close() {
    this.bridge?.stop();
  }

  private endpoint() {
    const path = resolveEndpoint(this.options.endpoint);
    if (!path) throw new BlipNotRunningError("blip-mcp only works on macOS and Windows, where the Blip app runs.");
    return path;
  }

  private async exchange(method: string, request: Uint8Array, timeoutMs: number, signal?: AbortSignal) {
    const path = this.endpoint();
    const connect = this.bridge ? await this.bridge.connector() : () => createConnection({ path });
    return unaryCall(connect, method, request, { timeoutMs, signal });
  }

  private async call(method: string, request: Uint8Array, timeoutMs: number, signal?: AbortSignal) {
    try {
      return await this.exchange(method, request, timeoutMs, signal);
    } catch (error) {
      if (!isNotListening(error)) throw asIncompatible(error);
    }
    if (!this.options.launch && !isMac && !isWindows) throw new BlipNotRunningError("Blip isn't running. Open Blip to continue.");
    // One launch at a time; a failed launch is retried on the next call.
    this.launching ??= this.launchAndWait().finally(() => (this.launching = undefined));
    await this.launching;
    try {
      return await this.exchange(method, request, timeoutMs, signal);
    } catch (error) {
      throw asIncompatible(error);
    }
  }

  private async launchAndWait() {
    try {
      await (this.options.launch ?? launchBlipInBackground)();
    } catch {
      throw new BlipNotInstalledError();
    }
    const deadline = Date.now() + LAUNCH_WAIT_MS;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, LAUNCH_POLL_MS));
      if (await this.isListening()) return;
    }
    throw new BlipNotRunningError("Blip was started but didn't respond.");
  }

  private isListening() {
    if (this.bridge) return this.bridge.isListening();
    const path = this.endpoint();
    return new Promise<boolean>((resolve) => {
      const socket = createConnection({ path });
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => resolve(false));
    });
  }

  /**
   * Returns the current state. With `lastId`, waits until the state differs from that snapshot
   * (or `timeoutMs` passes, in which case it throws a DrpcTimeoutError).
   */
  async getState(options: { lastId?: string; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<StateSnapshot> {
    const request = encode("rpc.StateRequest", options.lastId ? { last_rcvd: options.lastId } : {});
    const bytes = await this.call(
      "/rpc.Service/GetState",
      request,
      options.timeoutMs ?? CALL_TIMEOUT_MS,
      options.signal,
    );
    let response: { id: string; state: Buffer };
    let state: BlipState;
    try {
      response = decode<{ id: string; state: Buffer }>("rpc.BinaryStateResponse", bytes);
      state = decode<BlipState>("frontend.State", response.state);
    } catch (error) {
      throw new BlipIncompatibleError(`unreadable state: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (state.version !== EXPECTED_STATE_VERSION) {
      throw new BlipIncompatibleError(`state version ${state.version}, expected ${EXPECTED_STATE_VERSION}`);
    }
    if (state.shutting_down) throw new BlipNotRunningError("Blip is quitting.");
    if (!state.auth?.user_id) throw new BlipNotSignedInError();
    return { id: response.id, state };
  }

  async dispatch(eventName: string, payload: Record<string, unknown> = {}): Promise<void> {
    if (!ALLOWED_EVENTS.has(eventName)) throw new Error(`blip-mcp doesn't send ${eventName}.`);
    await this.call(
      "/rpc.Service/Dispatch",
      encode("rpc.DispatchRequest", { event: encodeEvent(eventName, payload) }),
      CALL_TIMEOUT_MS,
    );
  }
}
