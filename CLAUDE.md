# Blip MCP: project context

MCP server (stdio, Node/TypeScript) that lets Claude send files through the Blip file transfer
app (blip.net) on Windows and macOS. Goal: Claude reaches Blip and fires off files on request.

## Status

- Built and pushed on branch `claude/compassionate-turing-6hzz59`. `main` has only the initial commit.
- Tests pass against a simulated Blip (`test/fake-blip.ts`).
- **All 11 tools work for real on macOS** (2026-12-26, Blip 1.2.9, run from `dist/index.js`):
  status, recipients, search, send files (own device and a contact), send text, list, wait,
  pause/resume/cancel, remove, settings (changed and restored), accept (with `save_path`) and decline.
- Registered on the Mac in the Claude desktop app (`claude_desktop_config.json`), with the absolute
  Homebrew Node path as the command. Confirmed loading in the Code tab; Cowork not yet checked.
- **Never run on real Windows.** That is the next step.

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
- `dist/index.js`: the committed bundle Claude actually runs.

## Commands

- `npm install` once, then `npm test` and `npm run build`.
- Set `BLIP_TEST_PWSH` to a PowerShell executable to also run the Windows helper tests.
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
- The desktop app does not have Homebrew on its PATH: give it `/opt/homebrew/bin/node`, not `node`.

## Next steps

1. On the PC: register the server, then send a small file to one of your own devices.
2. If Windows fails, the likely places are the PowerShell helper (Add-Type or the AF_UNIX connect
   on .NET Framework), the socket path, or starting the Store version of Blip.
3. Merge the branch into `main` (the condition, a working real send, is met on macOS).
