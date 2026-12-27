# Blip MCP

An MCP server that lets Claude send files through the [Blip](https://blip.net) file transfer app on Windows and macOS.

Blip has no public API. This server talks to the Blip app running on the same computer, over the
local connection Blip's own window uses. Nothing leaves the computer except through Blip, and the
server never reads your Blip login.

## Requirements

- Windows 10 (1803 or later), Windows 11 or macOS, with Blip installed and signed in (Blip is started if it isn't running)
- Node.js 18 or later

## Install in Claude Code

The built server is committed at `dist/index.js`, so there is nothing to install or build.
Clone the repository into your folder, then register it:

Windows:

```bash
claude mcp add blip --scope user -- node "C:\path\to\Blip_MCP_Dev\dist\index.js"
```

macOS:

```bash
claude mcp add blip --scope user -- node "/absolute/path/to/Blip_MCP_Dev/dist/index.js"
```

To update later, pull in that folder and restart Claude Code.

For the Claude desktop app's chat, add this to `claude_desktop_config.json` instead (on Windows,
write the path with doubled backslashes):

```json
{
  "mcpServers": {
    "blip": { "command": "node", "args": ["/absolute/path/to/Blip_MCP_Dev/dist/index.js"] }
  }
}
```

## Tools

| Tool | What it does |
| --- | --- |
| `blip_send_files` | Send files and folders to one of your devices or a person |
| `blip_send_text` | Send text; it arrives as a `.txt` file |
| `blip_list_recipients` | Your other devices and your contacts, with online status |
| `blip_search_people` | Find anyone on Blip by name or email |
| `blip_list_transfers` | Transfers in progress, waiting for you, or the whole history |
| `blip_wait_for_transfer` | Wait until a transfer finishes, fails or needs a response |
| `blip_respond_to_transfer` | Accept or decline an incoming transfer |
| `blip_control_transfer` | Pause, resume or cancel a transfer |
| `blip_remove_transfer` | Remove a transfer from history |
| `blip_update_settings` | Auto-accept, save to Photos, save folder, speed limits |
| `blip_status` | Check that Blip is running and signed in |

Example: "Blip `~/Desktop/grade_v3.mov` to my phone."

## Development

```bash
npm install
```

```bash
npm test
```

```bash
npm run build
```

The tests run against `test/fake-blip.ts`, a stand-in for Blip's engine that speaks the same
protocol. Set `BLIP_TEST_PWSH` to a PowerShell executable to also test the Windows helper. Commit `dist/index.js` after building, because that is the file Claude runs.

## Windows

Node.js can't open the kind of local socket Blip listens on in Windows, so the server starts a
small helper in Windows PowerShell (built into Windows; nothing to install). The helper relays
between a loopback port and Blip's socket, accepts only connections that carry a random token
known to this server, and exits when the server does. Its source is in `src/blip/windows-bridge.ts`.

## Compatibility

The protocol is undocumented and was verified by others against Blip 1.2.8. A Blip update can
change it; the server then reports that this Blip version isn't supported instead of failing
silently.

See `NOTICE` for attribution.
