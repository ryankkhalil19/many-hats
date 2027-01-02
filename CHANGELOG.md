# Changelog

All notable changes to Many Hats. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/). An odd minor version (0.9, 1.1) is a pre-release.

## [Unreleased]

## [1.8.0] - 2027-01-01

### Added

- **Linux.** Many Hats now runs on Linux, x64 and arm64, with everything it does on macOS. It's tested on Ubuntu with the real Claude Code extension, signed in to two accounts, in a Remote-SSH window too. WSL, dev containers and Alpine have packages as well, and haven't been tested in an editor yet. Deleted sessions and accounts go to the desktop's Trash (`~/.local/share/Trash`), in a remote window too.
- **A guide to [running work and personal accounts side by side](https://github.com/ryankkhalil19/many-hats/blob/main/docs/guides/work-and-personal-accounts.md)**, with Many Hats or by hand, and a comparison with other ways to do it in the README.

### Changed

- The extension is now listed as "Many Hats: Multiple Accounts for Claude Code".
- The sidebar's key hints are for the computer you're on: ⌘ on a Mac, Ctrl and Del elsewhere.

### Fixed

- On a new machine, two accounts that started their first sessions together each kept their own, and one account's didn't show in the sidebar.
- When `~/.claude` is on another disk, what an account created there first is now moved over. Before, its sessions stayed apart.
- Uninstalling keeps a `settings.json` that's a link to another file as a link.
- In a remote window on a Mac, deleting a session and removing an account now use that Mac's Trash. Before, they failed.

## [1.6.1] - 2026-12-21

### Added

- **Scripts can follow a session through its moves.** A move to another login gives the session a new ID, and a script that kept the old one, such as a rotator's list of sessions, lost track of it when the move was made in the sidebar. Many Hats now records each such move in `~/.many-hats/moved.jsonl` once the original is in the Trash. `many-hats resolve <session id>...` prints, for each ID, its current ID, the account whose login owns it, whether it exists, and whether a move of it is unfinished.

## [1.6.0] - 2026-12-21

### Added

- **A command line for scripts.** `~/.many-hats/bin/many-hats move <session id> <account> <folder>` moves a session exactly as the sidebar does. A script can call it with no editor running. It prints one line of JSON with the session's new ID when it was copied. On any refusal or failure, it changes nothing. `owner` and `refused` tell which account a session belongs to and whether Claude Code refused it. Many Hats installs it at start-up and runs it with the editor's own Node.

### Fixed

- **A move to another login that stops partway is cleared up.** If the window closed, or the move was stopped, after Claude Code made the copy but before the original went to the Trash, both stayed listed. Many Hats now records each such move until it's done. Once the window that moved it is gone, it throws the leftover copy away, or finishes the move if the original is already in the Trash. A copy that was opened or used since is kept. Two windows can no longer move one session at once.
- **A stopped copy no longer leaves a session behind.** Many Hats threw a stopped copy away as soon as it asked Claude Code to stop, and Claude Code could still write the copy as it stopped. It now waits for Claude Code to exit.
- A copy that failed its checks and that the Trash also refused is now deleted, instead of staying listed as a session.
- **A move whose copy Claude Code made for the wrong login says so.** It said to sign in again, even when the login worked, and called the default account "default". It now names accounts by their email, says which login the copy went to, and suggests signing in again only when the copy has no owner. Many Hats keeps such a copy in `~/.many-hats/failed-copies` (the newest two) instead of the Trash, and logs what it held without its messages, so the cause can be found.

## [1.4.1] - 2026-12-19

### Changed

- **A copy no longer carries "(fork)" in its name.** Claude Code and the Claude app add " (fork)" to a forked session's name, and moving or copying such a session kept it, sometimes twice ("… (fork) (fork)"). Moves and copies now drop a trailing "(fork)": a move names the copy as the original without it, and a copy is offered "… (copy)" without it.

## [1.4.0] - 2026-12-18

### Added

- **Sessions Claude Code refuses on their account now.** Claude Code can refuse to continue a session on an account other than the one it began on, with "Nothing was sent: this session can't continue on your current sign-in". Signing in again on that account doesn't help. Many Hats now spots that reply and shows a notice naming the session and the account it began on, with **Move Back**. "Check and Repair Setup" and the diagnostics report list it too.

### Changed

- **Moving a session to an account with another login now moves it as a copy.** Claude Code can refuse to continue a conversation on any login but the one it began on, and turns that check on and off by itself, so a session moved the old way could stop working at any time. Now Claude Code copies the session to the account under the same name, and the original's conversation goes to the Trash once the copy is checked to have all its replies. The copy has a new session ID. A session that's open has to be closed first. Moves back to the login a session began on, and moves of sessions with no owner yet, are unchanged.

### Fixed

- The dialog for removing an account now says "1 conversation belongs to it" and "1 Claude process runs on it", not "1 conversation belong" or "process(es)", and names the account the conversations stop reopening on.

## [1.2.1] - 2026-12-12

### Fixed

- **After a renamed Mac account or a move to another Mac, Claude Code tabs didn't start.** Claude Code's process-wrapper setting still named the launcher under the old home folder, so Claude Code couldn't find it, and Many Hats treated it as another program and left it alone. Many Hats now recognizes an old path to its launcher (one whose file is gone, or another path to the same file) and points the setting at the current launcher on start-up or from "Check and Repair Setup". "Remove All Accounts and Data" and uninstalling remove it too.

## [1.2.0] - 2026-12-03

### Added

- **Act on many sessions at once.** Check sessions in the sidebar, then open, archive or unarchive, copy to an account, move to an account, or delete them all together, or copy their IDs.
  - **With the mouse:** hover a session for its checkbox, ⌘-click to check one, ⇧-click for a range, or use an account's checkbox to check all of its sessions. While any are checked, a click checks rather than opens.
  - **With the keyboard:** Space checks the focused session, ⇧↑/⇧↓ extend the range, ⌘A checks the account's sessions (press it again for every session on screen), and Escape clears the checks.
  - **The bar:** a bar under the list holds the actions, and a right-click on a checked session gives the same menu.
  - **Safeguards:** Many Hats asks once before deleting and skips sessions that are open. Copies are named after their originals and can be stopped partway.

### Changed

- **Copy to account now comes before Move to account** in a session's menu.

## [1.0.3] - 2026-11-20

### Fixed

- **"New Session" on an account opened the tab on the account for new tabs.** Recent Claude Code versions start other processes alongside a new tab, through the same launcher (a folder-trust check and a config probe), and whichever started first took the account meant for the tab. Only a tab's own process takes it now, and the check runs on the account for new tabs, as Claude Code expects.

## [1.0.2] - 2026-11-13

### Fixed

- **"Trust this folder in Claude Code?" on every reload.** Claude Code keeps folder trust per account: it asked the account for new tabs, but recorded your answer on the account your session runs on, so the question kept coming back. A folder you've trusted on any account is now trusted on all of them, written under Claude Code's own lock. Many Hats never trusts a folder you haven't trusted on some account, and never untrusts one.

## [1.0.1] - 2026-11-12

### Fixed

- **A false "Claude Code changed something Many Hats reads" warning** that paused starting tabs on their accounts. Many Hats' own usage refresh runs Claude Code from the editor, like a tab, and with no tab open the check took those runs for tabs that had skipped the launcher. Background runs are now marked as Many Hats' own and left out, so they never trip the check, show as a running tab, or get taken for a new tab.

## [1.0.0] - 2026-11-12

### Changed

- **Many Hats is out of preview.** 1.0.0 is a full release in both the VS Code Marketplace and Open VSX, no longer a pre-release or marked "Preview". Nothing else changed since 0.9.2.

## [0.9.2] - 2026-11-08

### Added

- **Copy to account:** a session's menu copies its conversation to any account, as a new session there that you name, then opens it. Claude Code makes the copy with its own fork, run on that account: the copy gets a new ID, that account as its owner, and none of the original's Remote Control link. It holds the conversation as Claude Code would continue it: after a compaction, from its summary on. No prompt is sent, and the original stays as it is, even while it's open. Also in the Command Palette: "Copy Claude Code Tab to Account…".
- **Minimize an account's card** to its name and one line of usage (each window's short name and percentage, in its level's colour), and maximize it again. Each card on its own, remembered per window.

### Changed

- Background runs of Claude Code (the usage refresh, and copies) no longer start your MCP servers.
- Background runs of Claude Code finish about 3 seconds sooner: their input is closed at once instead of waited on.

### Removed

- **Open on account** in a session's menu. Move it there, then open it: that's what it did.

### Fixed

- **Refreshing usage often ended in "Couldn't refresh"** after a long wait. Claude Code's `/usage` now also works out what's contributing to your usage, by reading every session saved on the machine, which can take over a minute, past Many Hats' limit. Many Hats now stops Claude Code once the figures are saved (about 4 seconds in), so a refresh takes seconds and no longer scans your history. The log now says how a failed refresh ended.

## [0.9.1] - 2026-11-07

### Fixed

- The Intel Mac build is on the VS Code Marketplace. 0.9.0's was accepted but never listed: it arrived a second after the Apple silicon build, while the Marketplace was still creating the extension.
- Releases now confirm that every package can be downloaded from each store before they finish. A package that's missing is published once more, and the release fails, naming it, if it never appears.

## [0.9.0] - 2026-11-07

First public pre-release.

### Added

- **Accounts:** run each Claude Code tab on its own Claude account, side by side in one window, with shared conversations, settings, `CLAUDE.md`, skills, plugins and memory.
- **Sidebar:**
  - every account with its plan and usage windows (5-hour, weekly, per model) and when each resets, kept current: while the sidebar shows, Claude Code's own `/usage` refreshes each account every 15 minutes (hooks off, nothing saved), and ↻ refreshes now;
  - this folder's sessions grouped by account, with search, filters, open, rename, archive, delete, Open on account and Move to account;
  - a per-model limit can be hidden on one account.
- **Sessions remember their account.** A resumed session starts on its account, from any window, tab restore or history entry.
- **New session on any account** without changing the account for new tabs, through a one-shot record that exactly one tab claims.
- **Status bar:** the account for new tabs in this window, the open tabs by account, and anything that needs attention.
- **Self-checks and repairs** for the launcher, Claude Code's process-wrapper setting and the data folder's permissions ("Check and Repair Setup").
- **Format checks** on every Claude Code file Many Hats reads. An unknown format pauses that feature with a notice instead of guessing.
- **Collect Diagnostics:** a redacted report for bug reports.
- **A clean uninstall:** the uninstall hook removes the process-wrapper setting from that editor (every profile, comments kept). "Remove All Accounts and Data…" removes the rest.
- **Security:**
  - Many Hats never reads a login token, and it makes no network calls itself and collects no telemetry;
  - a token inherited from the Claude desktop app can't override the account;
  - the webview has a strict content security policy and every message it sends is checked.

[Unreleased]: https://github.com/ryankkhalil19/many-hats/compare/v1.8.0...HEAD
[1.8.0]: https://github.com/ryankkhalil19/many-hats/compare/v1.6.1...v1.8.0
[1.6.1]: https://github.com/ryankkhalil19/many-hats/compare/v1.6.0...v1.6.1
[1.6.0]: https://github.com/ryankkhalil19/many-hats/compare/v1.4.1...v1.6.0
[1.4.1]: https://github.com/ryankkhalil19/many-hats/compare/v1.4.0...v1.4.1
[1.4.0]: https://github.com/ryankkhalil19/many-hats/compare/v1.2.1...v1.4.0
[1.2.1]: https://github.com/ryankkhalil19/many-hats/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/ryankkhalil19/many-hats/compare/v1.0.3...v1.2.0
[1.0.3]: https://github.com/ryankkhalil19/many-hats/compare/v1.0.2...v1.0.3
[1.0.2]: https://github.com/ryankkhalil19/many-hats/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/ryankkhalil19/many-hats/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/ryankkhalil19/many-hats/compare/v0.9.2...v1.0.0
[0.9.2]: https://github.com/ryankkhalil19/many-hats/compare/v0.9.1...v0.9.2
[0.9.1]: https://github.com/ryankkhalil19/many-hats/releases/tag/v0.9.1
[0.9.0]: https://github.com/ryankkhalil19/many-hats/releases/tag/v0.9.0
