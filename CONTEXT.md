# Blip MCP: session context and PC setup

Written 2026-12-26 at the end of the first Mac session. `CLAUDE.md` is the standing project
context (how the server works, rules, pitfalls). This file is the history of what was done and
the steps to set up a mirrored copy on the Windows PC.

This repository is public: keep names, emails and device ids of real people out of it.

## Where things stand

- Repository: `https://github.com/patgongfilm/Blip_MCP`
- Work branch: `claude/compassionate-turing-6hzz59`. `main` still has only the initial README.
- The Mac folder and GitHub are identical. Standing rule from the owner: **push with every
  commit, and never leave the local folder out of sync with GitHub.**
- All 11 tools pass against the real Blip app on macOS (Blip 1.2.9).
- Nothing has run on Windows yet. That is the next job.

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

## What the testing taught

- A device without auto-accept leaves a send at "Waiting for Recipient" until someone accepts on
  it. The Windows PC behaved this way; the phone accepted by itself. Only cancel works meanwhile.
- Pause and resume need a transfer that is moving. To test with a small file, set
  `upload_limit_mbps` to 1, send about 20 MB, then set the limit back to 0.
- A cancelled transfer disappears from Blip's history, so remove only applies to finished ones.
- Blip 1.2.9 speaks the same protocol as 1.2.8.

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

3. Clone into the folder you want and switch to the work branch:

   ```powershell
   git clone https://github.com/patgongfilm/Blip_MCP Blip_MCP_Dev
   cd Blip_MCP_Dev
   git checkout claude/compassionate-turing-6hzz59
   ```

   If the branch has been merged by then, stay on `main` instead.

4. Run the simulated tests, this time with the Windows helper tests switched on:

   ```powershell
   npm install
   $env:BLIP_TEST_PWSH = "powershell.exe"
   npm test
   ```

   The two tests skipped on the Mac should now run. This is the first check of the PowerShell
   helper on real Windows.

5. Register the server in the Claude desktop app. Edit
   `%APPDATA%\Claude\claude_desktop_config.json` and add (doubled backslashes, your real path):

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

1. First run on Windows (steps above).
2. Confirm the tools show up in Cowork.
3. Merge the work branch into `main`. The condition in `CLAUDE.md`, a working real send, is met
   on macOS; the owner has not yet said to merge.
