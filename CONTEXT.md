# Blip MCP: session context and PC setup

Written 2026-12-26 at the end of the first Mac session. `CLAUDE.md` is the standing project
context (how the server works, rules, pitfalls). This file is the history of what was done and
the steps to set up a mirrored copy on the Windows PC.

This repository is public: keep names, emails and device ids of real people out of it.

## Where things stand

- Repository: `https://github.com/patgongfilm/Blip_MCP`
- Everything is on `main` (merged 2026-12-26). The old work branch
  `claude/compassionate-turing-6hzz59` is kept level with it; work on `main`.
- The Mac folder and GitHub are identical. Standing rule from the owner: **push with every
  commit, and never leave the local folder out of sync with GitHub.**
- All 11 tools pass against the real Blip app on macOS (Blip 1.2.9).
- The PC mirror is set up (2026-12-26): the simulated tests pass on Windows, the server reaches the
  real Blip app there, and it is registered in the Claude desktop app. 10 of the 11 tools pass for
  real on Windows; accept and decline (`blip_respond_to_transfer`) are still to do.

## What was done in the Mac session

1. **Set up the Mac.** The folder was empty and the Mac had no Node and no GitHub sign-in.
   Installed with Homebrew: `gh` (GitHub CLI) and `node`. Signed in with `gh auth login`
   (GitHub.com, HTTPS, authenticate Git: yes, web browser).
2. **Cloned the repo** into the folder and checked out the work branch.
3. **Ran the simulated tests**: `npm install`, `npm test`. 13 pass, 2 skipped (the Windows helper
   tests, which need PowerShell).
4. **Found Blip unreachable.** Blip was running but its socket file was missing from disk (the
   cache folder had been recreated under it). Quitting and reopening Blip fixed it.
5. **First real sends.** A small text file to the owner's phone, then the same file to a contact.
   Both reported Sent.
6. **Registered the server in the Claude desktop app** by adding it to
   `~/Library/Application Support/Claude/claude_desktop_config.json` (a backup of the old file
   sits beside it). The command is the full path `/opt/homebrew/bin/node`, because the desktop
   app does not have Homebrew on its PATH. After restarting Claude the tools appeared in the
   Code tab. Cowork reads the same file but was not checked.
7. **Tested every tool for real:**

   | Tool | Result |
   | --- | --- |
   | `blip_status` | Pass |
   | `blip_list_recipients` | Pass, including online-only |
   | `blip_search_people` | Pass: finds a known person, returns nothing for a nonsense name |
   | `blip_send_files` | Pass: to an own device and to a contact |
   | `blip_send_text` | Pass: arrives as a `.txt` file |
   | `blip_list_transfers` | Pass: open, needs-response, full history |
   | `blip_wait_for_transfer` | Pass |
   | `blip_control_transfer` | Pass: pause, resume, cancel on a moving transfer |
   | `blip_remove_transfer` | Pass on a finished transfer |
   | `blip_update_settings` | Pass: all five settings changed, then restored |
   | `blip_respond_to_transfer` | Pass: accept into a chosen folder, and decline |

8. **Recorded the results** in `CLAUDE.md` and pushed (commits `beadac6`, `0a4775c`).
9. **Merged the work branch into `main`** at the owner's request.

## What the testing taught

- A device without auto-accept leaves a send at "Waiting for Recipient" until someone accepts on
  it. The Windows PC behaved this way; the phone accepted by itself. Only cancel works meanwhile.
- Pause and resume need a transfer that is moving. To test with a small file, set
  `upload_limit_mbps` to 1, send about 20 MB, then set the limit back to 0.
- A cancelled transfer disappears from Blip's history, so remove only applies to finished ones.
- Blip 1.2.9 speaks the same protocol as 1.2.8.

## What was done in the first PC session (2026-12-26)

1. **Cloned `main`** into the PC folder. Git, Node 26 and the GitHub CLI were already installed
   and signed in.
2. **`npm install`, then `npm test` hung.** The simulated Blip listened on a socket file, which
   Node on Windows refuses (`listen EACCES`), so the test setup never finished.
3. **Made the simulated tests run on Windows.** On Windows the fake Blip now listens on a loopback
   TCP port, and a PowerShell helper of its own holds the socket file and relays to it. .NET
   Framework's `Socket.Accept` crashes on Unix sockets, so that helper calls `ws2_32.dll` directly.
   Result: 15 of 15 pass, including the two Windows helper tests, which now always run on Windows.
   Only test files changed; `src` and `dist/index.js` are untouched.
4. **Registered the server in the Claude desktop app.** The PC has the Store version of Claude,
   whose config file is not where step 5 below first said. After restarting Claude the tools
   appeared in the Code tab.
5. **Tested for real** from `dist/index.js` (the PowerShell helper's first run against the real
   Blip socket):

   | Tool | Result on Windows |
   | --- | --- |
   | `blip_status` | Pass |
   | `blip_list_recipients` | Pass, including online-only |
   | `blip_search_people` | Pass: finds a known person, returns nothing for a nonsense name |
   | `blip_send_files` | Pass: to a laptop once accepted there, and to the phone |
   | `blip_send_text` | Failed at first; after the fix in step 6, delivered to the phone |
   | `blip_list_transfers` | Pass: open, needs-response, full history |
   | `blip_wait_for_transfer` | Pass: times out while waiting, reports a removed transfer |
   | `blip_control_transfer` | Pass: pause, resume, cancel on a moving transfer to the phone |
   | `blip_remove_transfer` | Pass on a finished and on a failed transfer |
   | `blip_update_settings` | Pass: all five settings changed, then restored |
   | `blip_respond_to_transfer` | Not tested: needs an incoming transfer |

   The laptop does not auto-accept. Two later test sends to it disappeared while waiting, which
   is what a decline on the other device looks like from the sender. The phone accepts by itself.
   For the pause test the file has to be random data (zeros compress away and finish at once).
6. **Fixed `blip_send_text` on Windows.** The text outbox was under `%LOCALAPPDATA%`. The Store
   version of Claude redirects a child process's writes there into its own private folder, so
   Blip could not find the file. The outbox on Windows is now `%TEMP%\blip-mcp\outbox`
   (`src/blip/outbox.ts`, `dist/index.js` rebuilt). Restart Claude to load it.

## Where the server has to run

It cannot be hosted in the cloud. It talks to the Blip app on the same computer, and the files it
sends must be on that computer. Plan: register it on both the Mac and the PC, and to use it from
a phone, remote-control a Claude session on whichever computer is left on and holds the files.

## Setting up the PC mirror

Run these in PowerShell on the PC. Blip must be installed and signed in.

1. Install the tools (skip any already installed):

   ```powershell
   winget install Git.Git OpenJS.NodeJS.LTS GitHub.cli
   ```

   Open a new PowerShell window afterwards so the commands are found.

2. Sign in to GitHub: `gh auth login`, answering GitHub.com, HTTPS, Yes, Login with a web browser.

3. Clone into the folder you want (`main` is the branch to use):

   ```powershell
   git clone https://github.com/patgongfilm/Blip_MCP Blip_MCP_Dev
   cd Blip_MCP_Dev
   ```

4. Run the simulated tests:

   ```powershell
   npm install
   npm test
   ```

   All 15 should pass in about 20 seconds. The two Windows helper tests, skipped on the Mac, run
   by themselves on Windows.

5. Register the server in the Claude desktop app. Edit its `claude_desktop_config.json` and add
   the entry below (doubled backslashes, your real path). The file is at
   `%LOCALAPPDATA%\Claude-Data\claude_pzs8sxrjxfjjc\` for the Store version of Claude, and at
   `%APPDATA%\Claude\` for the version installed from claude.ai. Copy the file first as a backup.

   ```json
   {
     "mcpServers": {
       "blip": {
         "command": "C:\\Program Files\\nodejs\\node.exe",
         "args": ["C:\\path\\to\\Blip_MCP_Dev\\dist\\index.js"]
       }
     }
   }
   ```

   Keep whatever else is already in that file. Quit and reopen Claude.

6. Test for real, in this order: Blip status, list recipients, then a small file to one of your
   own devices. If that works, repeat the tool table above.

7. If it fails, look first at the PowerShell helper (`Add-Type`, or the AF_UNIX connect on
   .NET Framework), then the socket path `%TEMP%\net.blip.desktop\sock`, then whether the
   Store version of Blip starts and listens. `BLIP_ENDPOINT` overrides the socket path.

## Keeping the two computers mirrored

- Before starting work on either computer: `git pull`.
- After every commit: `git push`. No local-only commits, no uncommitted changes left behind.
- `dist/index.js` is committed and is what Claude runs, so a pull updates the server; restart
  Claude afterwards.
- `node_modules` is not committed. Run `npm install` once per computer.
- The desktop app's config file is per computer and is not in the repository.

## Open items

1. On Windows: accept and decline a transfer sent to the PC from another device.
2. Confirm the tools show up in Cowork.
