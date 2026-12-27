# Blip MCP: project context

MCP server (stdio, Node/TypeScript) that lets Claude send files through the Blip file transfer
app (blip.net) on Windows and macOS. Goal: Claude reaches Blip and fires off files on request.

## Status

- Everything is on `main` (merged 2026-12-26). The old work branch `claude/compassionate-turing-6hzz59`
  is kept level with `main`; work on `main`.
- Tests pass against a simulated Blip (`test/fake-blip.ts`) on macOS and on Windows (15 of 15 on
  Windows, 2026-12-26, including the two Windows helper tests).
- **All 11 tools work for real on macOS** (2026-12-26, Blip 1.2.9, run from `dist/index.js`):
  status, recipients, search, send files (own device and a contact), send text, list, wait,
  pause/resume/cancel, remove, settings (changed and restored), accept (with `save_path`) and decline.
- Registered on the Mac in the Claude desktop app (`claude_desktop_config.json`), with the absolute
  Homebrew Node path as the command. Confirmed loading in the Code tab; Cowork not yet checked.
- **Runs on real Windows** (2026-12-26, Windows 10, Node 26, Store version of Blip, run from
  `dist/index.js`): the PowerShell helper connects to Blip's socket. Pass: status, recipients, search,
  send files and send text (delivered to own devices; text after the outbox fix below), list, wait,
  pause/resume/cancel, remove, settings (changed and restored). Not yet tested for real on Windows:
  accept and decline, which need another device to send to the PC.
- Registered on the PC in the Claude desktop app and confirmed loading in the Code tab. The Store
  version of Claude keeps its config somewhere else than the docs first said (see Known pitfalls).

## How it works

- Blip has no public API. The server talks to the Blip app on the same computer over Blip's local
  Unix-domain socket, the way Blip's own window does. The protocol is undocumented; it was taken
  from the MIT-licensed Blip Raycast extension (see `NOTICE`), verified there against Blip 1.2.8
  and here against 1.2.9 on macOS.
- Wire format: DRPC framing (`src/blip/drpc.ts`) carrying protobuf (`src/blip/blip-schema.json`).
- Two RPCs only: `GetState` (whole app state; long-polls when given the last state id) and
  `Dispatch` (one event that performs an action).
- A send is four events back to back: create, add content, invite, dismiss (dismiss hides Blip's window).
- Socket paths: macOS `~/Library/Group Containers/AY8UB8KTUX.blip/Library/Caches/sock`;
  Windows `%TEMP%\net.blip.desktop\sock`. `BLIP_ENDPOINT` overrides it.
- Windows: Node can't open that socket, so `src/blip/windows-bridge.ts` starts a PowerShell 5.1
  helper (C# compiled with Add-Type) that relays a loopback TCP port to the socket. Each connection
  must start with a random token; the helper answers one byte (1 connected, 0 Blip not listening).

## Layout

- `src/index.ts`: stdio entry point.
- `src/server.ts`: the 11 MCP tools and recipient/transfer lookup.
- `src/blip/client.ts`: connection, starting Blip, error types, allowlist of events it may dispatch.
- `src/blip/actions.ts`: send sequence, waiting on state, people search.
- `src/blip/model.ts`, `types.ts`: turn raw state into recipients and transfer rows.
- `src/blip/outbox.ts`: temp files for sent text, cleaned up when the transfer ends.
- `src/blip/endpoint.ts`: socket paths and launching Blip per platform.
- `test/server.test.ts`: end-to-end tests through an MCP client.
- `test/fake-blip.ts`: the simulated Blip. On Windows it listens on a loopback TCP port and its own
  PowerShell helper owns the socket file and relays to that port (the mirror of `windows-bridge.ts`).
- `dist/index.js`: the committed bundle Claude actually runs.

## Commands

- `npm install` once, then `npm test` and `npm run build`.
- The Windows helper tests always run on Windows. Elsewhere, set `BLIP_TEST_PWSH` to a PowerShell
  executable to run them too.
- Register in Claude Code: `claude mcp add blip --scope user -- node "<folder>\dist\index.js"`.
- On a Mac without Node: `brew install node`.

## Rules for changes

- Rebuild and commit `dist/index.js` with every source change; it is what runs.
- Only stderr may be used for logging; stdout is the MCP protocol.
- The helper script must stay valid for Windows PowerShell 5.1 (C# 5: no string interpolation, no `?.`).
- Keep the dispatch allowlist in `client.ts` narrow: no logout, device removal or blocking events.
- Sends are real: the tools deliver real files to real people.

## Known pitfalls

- macOS: if Blip's cache folder is cleared while Blip is running, the socket file disappears from
  disk although Blip still holds it open, and nothing can connect. Quit and reopen Blip.
- A send to an offline device or contact sits at "Waiting for Recipient" (about 20 to 30 seconds
  in the first tests) before it completes; use `blip_wait_for_transfer`.
- A device without auto-accept leaves a send at "Waiting for Recipient" until someone accepts on
  it; only cancel is possible then. Pause and resume need a transfer that is moving.
- A cancelled transfer disappears from Blip's history, so there is nothing to remove afterwards.
- To test pause/resume with a small file, set `upload_limit_mbps` to 1 first, then restore it to 0.
  The file must be random data: Blip compresses, so 20 MB of zeros finishes in under a second even
  at 1 Mbps.
- The desktop app does not have Homebrew on its PATH: give it `/opt/homebrew/bin/node`, not `node`.
- Windows: the Store version of the Claude desktop app reads
  `%LOCALAPPDATA%\Claude-Data\claude_pzs8sxrjxfjjc\claude_desktop_config.json`, not
  `%APPDATA%\Claude\claude_desktop_config.json` (that folder exists but holds no config).
- Windows: a server started by a Store (MSIX) app, such as the Claude desktop app, has its writes
  under `%LOCALAPPDATA%` and `%APPDATA%` redirected into that app's private folder, so Blip can't
  find files written there (`blip_send_text` failed with "cannot find the path specified"). The
  temp folder is not redirected, so the text outbox on Windows is `%TEMP%\blip-mcp\outbox`.
- A send that the other device declines disappears from the sender's history, like a cancel:
  `blip_wait_for_transfer` then reports that the transfer was removed.
- Windows: Node can't listen on a Unix socket file either (`listen EACCES`), and can't stat or
  delete one. Anything in the tests that needs the socket file goes through PowerShell.
- Windows PowerShell 5.1 (.NET Framework): `Socket.Accept` on a Unix socket crashes the process
  (NullReferenceException, exit 0xC0000005). Connecting is fine, which is all the real helper does.
  The fake's listener calls `accept`, `recv`, `send` and `closesocket` in `ws2_32.dll` directly.

## Next steps

1. On the PC: accept (with `save_path`) and decline a transfer sent to it from another device.
2. Confirm the tools show up in Cowork, on either computer.
