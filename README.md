# Many Hats: multiple accounts for Claude Code

![Many Hats for Claude Code: each tab on its own account, side by side in one window](docs/images/header.png)

[![CI](https://github.com/ryankkhalil19/many-hats/actions/workflows/ci.yml/badge.svg)](https://github.com/ryankkhalil19/many-hats/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-6366F1.svg)](LICENSE)

**Use your work, personal and client Claude Code accounts side by side, in one VS Code or Cursor window.**

The Claude Code extension is signed in to one account at a time. So client work lands on your personal plan, or you sign out and in again all day. With Many Hats, each tab runs on its own account at the same time:

- each tab uses its own account's login, plan and usage limits;
- your conversations, settings, `CLAUDE.md`, skills, plugins and memory are shared by all of them.

**Install:** [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=ryankkhalil19.many-hats) · [Open VSX](https://open-vsx.org/extension/ryankkhalil19/many-hats) (Cursor, Windsurf, VSCodium) · macOS, Linux and WSL · free and open source

<table>
  <tr>
    <td valign="top"><img src="docs/images/demo.gif" alt="The Many Hats sidebar in a dark theme: a new session starts on the work account, a session moves to work from its menu, and work becomes the account for new tabs" width="300"></td>
    <td valign="top"><img src="docs/images/sidebar-light.png" alt="The Many Hats sidebar in a light theme: three accounts with their usage limits, and this folder's sessions grouped by account" width="300"></td>
  </tr>
</table>

## What it does

- **A tab per account.** Start a new Claude Code tab on any account, or pick the account new tabs start on.
- **Sessions remember their account.** A conversation reopens on the account it belongs to, whether you restore it after a reload, open it from history or open it in another window.
- **Every account at a glance.** The sidebar shows each account's plan and usage windows (5-hour, weekly, per model), and when each one resets. While it's open, the figures stay current: Many Hats has Claude Code check each account every 15 minutes, and ↻ checks right away. Minimize a card to one line of usage when you only need the numbers.
- **Your sessions, grouped by account.** Search, open, rename, archive, delete, copy a session to another account, or move it to one.
- **Many sessions at once.** Check sessions (⌘-click or Ctrl-click, ⇧-click for a range, or an account's checkbox for all of its sessions), then open, archive, copy, move or delete them together. Many Hats asks once and skips any that are open when deleting.
- **Safe by design.**
  - Many Hats never reads or stores your login tokens. Each account signs in through Claude Code's own `claude auth login`.
  - Many Hats itself makes no network calls and has no telemetry. To refresh an account's usage, it runs Claude Code's own `/usage` for that account (with your hooks and MCP servers off and no session saved), and Claude Code fetches the figures with that account's login.

## Requirements

- macOS (Apple silicon or Intel), or Linux (x64 or arm64).
  - Linux support is new in 1.8. It's tested on Ubuntu with the real Claude Code extension, in a Remote-SSH window too.
  - WSL and dev containers use the same Linux version, installed on the remote side. They haven't been tested yet: if something's off, please [open an issue](https://github.com/ryankkhalil19/many-hats/issues).
  - Rebuilding a dev container deletes its home folder, and with it the accounts in `~/.many-hats` and the Trash, unless you keep them on a volume.
  - Windows without WSL isn't supported.
- An editor based on VS Code: VS Code, Cursor, Windsurf, VSCodium or another.
- The [Claude Code extension](https://marketplace.visualstudio.com/items?itemName=anthropic.claude-code).

## Quick start

1. Install Many Hats. A hat icon appears in the activity bar.
2. In the Many Hats sidebar, click **+** to add an account. Give it a short name (`work`, `client-a`) and, optionally, its email, then **Sign in**. A terminal runs `claude auth login` for that account only; approve in your browser.
3. Click **New session** on an account's card. A Claude Code tab opens on that account.

Your existing Claude Code login is the **default** account. To make new tabs in this window start on another account, use **Use for new tabs** on its card, or click the account name in the status bar.

## How it works

- **A folder per account.** Claude Code keeps one login per config folder. Each extra account gets its own folder in `~/.many-hats/accounts/`, with everything shared from `~/.claude` linked into it.
- **New tabs.** Many Hats sets the account for new tabs in the window's environment, which Claude Code uses when it starts a tab.
- **A small launcher.** Claude Code starts every tab through it (its `claudeCode.claudeProcessWrapper` setting). The launcher starts a resumed session on the account it belongs to.
- **Moving a session.** Moving changes the account its tab starts on next time. A tab that's open keeps running where it is until it restarts.
- **Folder trust.** Claude Code keeps its "Trust this folder?" answers per account, so with several accounts it could ask again on every reload. A folder you've trusted on any account is trusted on all of them. Many Hats never trusts a folder you haven't trusted, and never untrusts one: to stop trusting a folder, remove it from every account's `.claude.json`.
- **Copying a session.** Claude Code makes the copy with its own fork, run on the account you pick. The copy is a session of its own next to the original, with a new ID, the name you give it, and that account as its owner.

The details are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## How it compares

There are several ways to use more than one Claude Code account in VS Code, and Many Hats isn't the best for everyone. From each project's own documentation, January 2027:

|                                       | Many Hats                  | [Account Switcher][as] | [Multi-Account Switcher][mas]      | [`CLAUDE_CONFIG_DIR`][env] by hand |
| ------------------------------------- | -------------------------- | ---------------------- | ---------------------------------- | ---------------------------------- |
| Two accounts in one window            | Yes, per tab               | Yes, per new chat      | Experimental; per window otherwise | No: one per editor instance        |
| Conversations shared between accounts | Always                     | No, kept apart         | Optional                           | No, unless you link the folders    |
| Move a conversation to an account     | Move or copy, many at once | No                     | Continue a copy in another account | By hand                            |
| Every account's usage in the sidebar  | Yes                        | No                     | Yes                                | No                                 |
| Account chosen by folder or repo      | Remembered per window      | Yes, by folder         | Yes, by repository, with rules     | By hand                            |
| Switches by itself at a usage limit   | No, by design              | No                     | Yes, if you turn it on             | No                                 |
| Windows without WSL                   | No                         | Partly                 | Yes, except per-chat accounts      | Yes                                |
| API keys, Bedrock, Vertex             | No                         | No                     | Yes                                | Yes                                |

- **Pick Many Hats** to keep several accounts open in one window and see all their sessions in one list.
- **Pick another** if your accounts' histories must stay separate (Account Switcher), or you use native Windows or API keys (Multi-Account Switcher).

Something wrong or out of date here? [Open an issue](https://github.com/ryankkhalil19/many-hats/issues) and it gets fixed.

[as]: https://marketplace.visualstudio.com/items?itemName=faisalsannan.account-switcher-for-claude-code
[mas]: https://marketplace.visualstudio.com/items?itemName=kahuecosta.claude-code-multi-account
[env]: https://github.com/ryankkhalil19/many-hats/blob/main/docs/guides/work-and-personal-accounts.md

## Commands

The Command Palette, under "Many Hats":

| Command                                              | What it does                                                                                    |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Choose Account for New Claude Code Tabs              | Picks the account new tabs in this window start on. The status bar opens it too.                |
| Open Claude Code Tab on Account…                     | A new tab on any account, leaving the account for new tabs as it is.                            |
| Move Claude Code Tab to Account…                     | The tab's session belongs to that account from now on (see the FAQ for moves to another login). |
| Copy Claude Code Tab to Account…                     | A copy of the tab's conversation, as a new session on that account.                             |
| Add Account… / Sign In to Account… / Remove Account… | Manages your accounts.                                                                          |
| Show Claude Code Tabs by Account                     | Which open tab runs on which account.                                                           |
| Refresh Sessions and Usage                           | Rescans this window's tabs and refreshes every account's usage. The sidebar's ↻ too.            |
| Check and Repair Setup                               | Runs the self-checks and fixes what's safe to fix.                                              |
| Collect Diagnostics                                  | Copies a report for a bug report. It contains no emails, tokens or account names.               |
| Remove All Accounts and Data…                        | Signs out and removes every extra account, before you uninstall.                                |

### Command line, for scripts

Many Hats installs a command line at `~/.many-hats/bin/many-hats`, for scripts that move sessions between accounts. It moves a session exactly as the sidebar does, and needs no editor running:

```sh
~/.many-hats/bin/many-hats move <session id> <account> <folder>
```

It prints one line of JSON. Exit status 0 means it was moved: `{"ok":true,"kind":"moved"|"copied","oldId":"…","newId":"…"}`. A session moved to another login is copied, so it has a new ID. Anything else exits non-zero with `{"ok":false,"reason":"…"}`, and nothing changed. That covers a session that's open, an account that isn't signed in, and a move stopped with SIGTERM. `owner <session id> [folder]` and `refused <session id> [folder]` only read.

A script that keeps session IDs can follow them through moves made anywhere, the sidebar included, with `resolve <session id>...`. For each ID it prints the session's current ID, the account whose login owns it, whether it exists, and whether a move of it is unfinished. Its log is `~/.many-hats/logs/cli.log`.

## Privacy and security

**What Many Hats never does:**

- read, copy or store a login token;
- connect to the network itself, or collect telemetry. Refreshing usage runs Claude Code's own `/usage`, which asks Anthropic with that account's login, as when you type `/usage`.

**Where everything lives.** All of Many Hats' data is in `~/.many-hats`, readable only by you.

**Desktop-app sessions.** A token passed down from the Claude desktop app would override the account. The launcher removes it from the environment of the tabs it starts, so every tab runs on its own account's login.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Uninstalling

**To remove everything first,** run **Many Hats: Remove All Accounts and Data…**, then uninstall. This signs out the extra accounts, removes `~/.many-hats` and points Claude Code back at its own start-up. Your default login, conversations and settings in `~/.claude` stay.

**If you just uninstall,** Many Hats removes its process-wrapper setting from that editor. Your accounts stay in `~/.many-hats`, so reinstalling picks up where you left off.

## FAQ

**Can I use two Claude Code accounts at the same time in VS Code?**

- Yes. Claude Code keeps one login per config folder, so two tabs can run on two accounts if each starts with its own folder. Many Hats does that for you.
- To do it by hand, in a terminal or in VS Code, see [the guide](docs/guides/work-and-personal-accounts.md).

**Is that allowed?**

- Anthropic's documentation describes running [multiple accounts side by side](https://code.claude.com/docs/en/env-vars) with `CLAUDE_CONFIG_DIR`, which is what Many Hats sets.
- Its terms still apply to each account: don't share a login, and don't use extra accounts to get around a restriction. Your employer or client may have rules of its own.

**Does Many Hats give me more usage?**

- No. Each account has its own plan and limits, exactly as if you signed in to it alone.
- Many Hats is for keeping accounts apart, such as work, clients and personal.
- Use your accounts within [Anthropic's terms](https://www.anthropic.com/legal).

**How current are the usage figures?**

- Claude Code saves an account's usage only when something asks for it, so on its own the figures can be hours old.
- While the sidebar is open, Many Hats has Claude Code check each account every 15 minutes, so the figures are at most about 15 minutes old. ↻ on an account checks right away.
- Figures more than an hour old are shown in yellow, and a failed check says "Couldn't refresh", with the reason on hover.

**Which account does a session belong to?**

- The account it was first seen running on, from its first message, until you move it. A tab you open and never use has nothing to reopen, so Many Hats doesn't record it.
- Sessions Many Hats hasn't seen running yet are listed under **Unassigned**. Opening one starts it on the account for new tabs.

**What does Copy to account copy?**

- The conversation, as a new session on the account you pick: its own ID and name, with that account as its owner. The original stays as it is, even while it's open.
- The conversation as Claude Code would continue it. After a compaction, the copy starts from the compaction's summary, and the earlier messages stay in the original only. That's why copying even a long conversation takes seconds and makes a small copy.
- Claude Code makes the copy, with its own `--fork-session`. No prompt is sent and nothing is spent.
- Files the original saved, such as long tool outputs, stay in the original's folders, and the copy reads them from there. Keep the original while the copy needs them.
- A copy starts with its own empty scratchpad, no background tasks or scheduled jobs, and can't rewind code changes made before it was copied.

**Why does moving a session sometimes make a copy?**

- Claude Code ties a conversation to the login it began on, and can refuse to continue it on another one ("can't continue on your current sign-in"). It turns that check on and off by itself, so a session moved by changing only its account could stop working at any time.
- So a move to an account with another login is made the way Claude Code allows it: Claude Code copies the session to that account under the same name (without a " (fork)" Claude added to it), and the original's conversation goes to the Trash. A move back to the login it began on stays a plain move.
- Close the session's tab first: an open session isn't moved this way. Close it, then move it from the Many Hats sidebar, or copy it instead and keep the original.
- The copy has a new session ID, so a Remote Control link to it needs setting up again. As with any copy, it starts from the last compaction: earlier messages are in the original, in the Trash. Long tool outputs stay in the original's folder, where the copy reads them.
- Nothing is moved unless the copy belongs to the account's login, has every reply the original has since its last compaction, and the original didn't change while it was copied.

**Claude Code says a session "can't continue on your current sign-in". What now?**

- Claude Code can refuse to continue a session on an account other than the one it began on. Signing in again on the account it's on now doesn't help.
- Many Hats shows a notice for that session, naming the account it began on. **Move Back** puts it back there, where it continues.
- To keep working on the account it's on now instead, use "Continue in a copy" in its tab, or Copy to account, then archive or delete the original. Sessions moved with this version or later move as copies and aren't refused.

**Where are logins kept?**

- Where Claude Code keeps them: the macOS Keychain, or `.credentials.json` in the account's own folder on Linux. Many Hats doesn't read either.

**Does it work on Windows?**

- In WSL it should: open your folder in WSL, then install Many Hats and Claude Code there. It uses the Linux version.
- Not without WSL. Many Hats starts each tab through a shell script that becomes Claude Code, and Windows has no equivalent.

**What if a Claude Code update changes something Many Hats relies on?**

- Many Hats checks what it reads. If a format changes, the affected feature pauses, shows a notice, and never acts on data it can't read.
- A nightly check against the latest Claude Code release also catches these changes.

**Does it work with the Claude desktop app?**

- Sessions started by the desktop app run on the desktop app's login. They show in the sidebar once you open them in an editor tab.

## Limitations

- Claude Code's own panel can't show which account a tab is on; the sidebar and the status bar do.
- Claude Code's account display, sign-in screen and Logout command follow the account for new tabs, not the tab you're looking at.
- The sidebar keeps its own archive: Claude Code's archive is private to it.

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License and trademarks

[MIT](LICENSE). Claude and Claude Code are trademarks of Anthropic, PBC. Many Hats is an independent project, not affiliated with or endorsed by Anthropic.
