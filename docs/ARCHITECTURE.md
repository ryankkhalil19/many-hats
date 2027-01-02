# Many Hats architecture

How Many Hats works, what it promises, and where each piece of code lives.

## The idea in one paragraph

Claude Code keeps one login per config folder (`CLAUDE_CONFIG_DIR`), and the VS Code extension starts one `claude` process per tab, with the extension host's environment at that moment. Many Hats:

1. gives each extra account its own config folder, with everything shareable linked from `~/.claude`;
2. chooses the folder for each tab's process through the environment, and through a small launcher that Claude Code runs every process through;
3. records which account each session belongs to, so a session reopens on its account from anywhere.

## Layers

```
extension.ts      composition root: builds everything, wires it to the editor
ui/               VS Code surfaces: commands, status bar, quick picks, the sidebar provider
services/         use cases: accounts, sessions, routing (pick), scanner, config linking,
                  launcher install, health checks, diagnostics, housekeeping
cli/              the command line for scripts: the services without an editor (Node only)
state/            Many Hats' own records in ~/.many-hats
claude/           the only code that knows Claude Code's private files and CLI
platform/         processes and logins (macOS: ps, Keychain; Linux: /proc, .credentials.json)
infra/            atomic files, safe reads, exec with timeouts, logging with redaction
core/             names, ids and errors; no I/O
shared/           the webview message contract (types and a validator)
webview/          the sidebar UI, in the webview (no Node, no editor API)
launcher/         launcher.sh, Claude Code's process wrapper
uninstall/        the uninstall hook (plain Node)
```

**Dependencies point down only.** ESLint enforces it (`eslint.config.mjs`), so for example `services/` can't import `vscode`, and `core/` can't touch the file system.

## Data: `~/.many-hats`

| Path                                    | What                                                                                                                                         | Written by                          |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| `accounts/<name>/`                      | An extra account's `CLAUDE_CONFIG_DIR`. Shared entries of `~/.claude` are symlinked in; `.claude.json` (identity) and caches stay per login. | `AccountStore`, `ConfigSync`        |
| `accounts/<name>/.many-hats.json`       | The email the account should sign in as.                                                                                                     | `AccountStore`                      |
| `assignments/<session id>`              | `<account> <source> <ISO time>`: the account a session belongs to. Source: `observed`, `moved` or `copied`.                                  | `Assignments`; read by the launcher |
| `picks/<sha256(key)>.json`              | The account new tabs start on, per window.                                                                                                   | `Picks`                             |
| `next/<extension host pid>`             | A one-shot account for the next tab a window opens.                                                                                          | `NextTab`; claimed by the launcher  |
| `archive/<session id>`                  | The sidebar's archive.                                                                                                                       | `Archive`                           |
| `bin/launcher`                          | The process wrapper.                                                                                                                         | `installLauncher`                   |
| `bin/many-hats`, `bin/many-hats-cli.js` | The [command line](#the-command-line) and the script it runs with the editor's own Node.                                                     | `installCli`                        |
| `moves/<copy id>.json`                  | A move as a copy in progress, until it's done or undone ([Moving a session](#moving-a-session)).                                             | `MoveJournal`                       |
| `failed-copies/<copy id>/`              | A copy Claude Code made for the wrong login, kept for a bug report; the newest two.                                                          | `SessionService`                    |
| `moved.jsonl`, `moved.1.jsonl`          | Each move as a copy, from the original's ID to the copy's, for scripts ([The command line](#the-command-line)).                              | `MovedLog`                          |
| `logs/launcher.log`                     | One line per Claude start: session, account, why. Rotated at 256 KiB.                                                                        | the launcher                        |
| `logs/cli.log`                          | What the command line did. Rotated at 1 MiB.                                                                                                 | the command line                    |
| `backups/`                              | File versions a sync set aside.                                                                                                              | `ConfigSync`                        |
| `locks/usage-<name>`                    | A window refreshing an account's usage, so no two windows do it at once.                                                                     | `UsageRefresher`                    |
| `VERSION`                               | The data layout's version. A newer one is never touched.                                                                                     | `ensureLayout`                      |

### Invariants

1. **One record per key, replaced atomically.** Every write goes temp file → `fsync` → `rename`. Readers see the old or the new record, never half of one. Several windows and every Claude start read these at once, and there's nothing to lock.
2. **A session's account is sticky.** It's set the first time the session is seen running on one of the accounts once it has been saved (Claude Code saves a session with its first message, so a tab that's never used is never recorded). Afterwards only a move changes it. A move to another login replaces the session with a copy ([Moving a session](#moving-a-session)), and a copy gets its account when it's made. Seeing a session run elsewhere never flips it.
3. **Nothing reads a token.** Logins stay in each config folder's Keychain entry, or its `.credentials.json` on Linux, owned by Claude Code. Sign-in and sign-out run `claude auth login`/`logout`.
4. **Untrusted input is checked at the edge.** Session ids must be UUIDs and account names match `^[a-z0-9][a-z0-9_-]{0,31}$` before they're used in a path. This applies to:
   - webview messages (`shared/protocol.ts`);
   - records on disk;
   - launcher arguments.
5. **Claude Code's files are read, never trusted.** Readers in `claude/` check every record's shape and report to `Compat`. When a feature keeps finding records it can't read, it's paused and nothing acts on it (below). The one thing Many Hats writes in them is a folder's trust record, under Claude Code's own lock ([Folder trust](#folder-trust)).

## The launcher contract

Claude Code runs `launcher <claude binary> [args…]`. The launcher:

1. **Without `~/.many-hats`** execs Claude unchanged. Many Hats removed means no effect at all.
2. **Resumed sessions** (`--resume <id>`, `-r <id>`, `--session-id <id>`) start on the account in `assignments/<id>`.
3. **A new tab** (not a resume) can claim `next/$PPID`. Its parent is the window's extension host. The claim is a `mv`, so exactly one process wins it. Only a session claims it: a process Claude Code talks to over stdio (`--input-format stream-json`) that isn't a config probe (`CLAUDE_CODE_CONFIG_PROBE`). Claude Code's other runs through the wrapper never do: the `workspace-trust` check and the config probe it starts alongside a new tab keep the pick and log `session=none`. The extension's wait for the new tab skips them too.
4. **Anything else** keeps its environment: the window's pick, set in the extension host as `CLAUDE_CONFIG_DIR`.
5. **Inherited login tokens are removed:** `CLAUDE_CODE_OAUTH_TOKEN` and its companions.
6. **It sets `MANY_HATS_LAUNCHER=1`, logs one line, then `exec`s.** The pid, stdio, signals and exit code stay Claude's own.

Every failure path falls through to step 4: an unreadable record, a missing folder, an unwritable log. `test/launcher/faults.test.ts` holds it to that.

**The setting.** Many Hats points `claudeCode.claudeProcessWrapper` at the launcher when it's unset, and leaves any other program's wrapper alone. An old path to its launcher counts as its own (`isStaleLauncher` in `state/layout.ts`): a Many Hats launcher path that no longer exists, or another path to this launcher's file. A renamed macOS account or a move to another Mac leaves one behind. Activation and "Check and Repair Setup" point it at this launcher; "Remove All Accounts and Data" and uninstalling remove it. A Many Hats launcher that still exists elsewhere (a test sandbox's) stays another program's.

## What Many Hats relies on in Claude Code

| Contract                                                  | Used for                                    | Checked by                              |
| --------------------------------------------------------- | ------------------------------------------- | --------------------------------------- |
| `claudeCode.claudeProcessWrapper` setting                 | Starting every process through the launcher | nightly canary; health check            |
| `claude-vscode.editor.open` command                       | Opening tabs                                | nightly canary                          |
| `--resume <id>` when reopening a session                  | Routing resumed sessions                    | nightly canary                          |
| `--input-format stream-json` on every session             | Telling a tab from Claude Code's other runs | nightly canary                          |
| `CLAUDE_CODE_CONFIG_PROBE=1` on config probes             | Telling a tab from a config probe           | nightly canary                          |
| `<config>/sessions/<pid>.json` with `sessionId`           | Which session a process is                  | `Compat('liveSessions')`                |
| `.claude.json` `oauthAccount.emailAddress`                | Who an account is                           | `Compat('identity')`                    |
| `.claude.json` `cachedUsageUtilization`                   | Usage windows                               | `Compat('usage')`                       |
| `claude -p /usage` runs without a prompt and saves usage  | Refreshing an account's usage               | nightly canary                          |
| `--resume <id> --fork-session --session-id <new>` copies  | Copy to account                             | nightly canary                          |
| `--settings '{"disableAllHooks":true}'` turns hooks off   | Background runs never run the user's hooks  | nightly canary                          |
| `claude workspace-trust --json` reports a folder's trust  | The extension's "Trust this folder?" check  | nightly canary                          |
| `.claude.json` `projects[folder].hasTrustDialogAccepted`  | Sharing folder trust between accounts       | nightly canary                          |
| Claude Code saves `.claude.json` under `<file>.lock`      | Writing trust records safely                | nightly canary (warns only)             |
| Transcript lines `{"type": …}`                            | Session titles                              | `Compat('transcripts')`                 |
| Replies with `"apiError":"stored_login_refused"`          | Spotting a session Claude Code refused      | contract test (fixture of 2.1.350)      |
| Tabs carry `MANY_HATS_LAUNCHER=1` once the wrapper is set | The wrapper is still honoured               | `Compat('processWrapper')`              |
| One Keychain entry per config folder                      | Separate logins                             | design; unchanged since Claude Code 1.x |

Many Hats' own background runs (the usage refresh, copies, sign-out) are children of the extension host too, like tabs. They carry `MANY_HATS_BACKGROUND=1`, and the scanner and the new-tab search leave them out: they're never shown as tabs, and never counted as tabs that skipped the launcher.

`scripts/canary.mjs` runs nightly in CI against the latest Claude Code and opens an issue when a contract changes.

## Format checks (`Compat`)

Each reader reports how many records it understood (`ok`) and how many it found but couldn't read (`bad`).

- **Pause:** three passes in a row with `bad > 0` and `ok = 0` mark the feature degraded.
- **While degraded:**
  - the sidebar and status bar show a notice;
  - the scanner stops adopting assignments from data it can't read;
  - diagnostics list the issue.
- **Recover:** one good pass clears it.

## Folder trust

Before a window's sessions start, Claude Code's extension runs `claude workspace-trust --json` in the folder. Through the launcher, that runs on the account for new tabs. When it says untrusted, the extension asks "Trust this folder in Claude Code?" and hands the answer to the session it starts next, which records it in the `.claude.json` of the account that session runs on. With a session that belongs to another account, the account that was asked never gets the record, and the question comes back on every reload.

`services/trustSync.ts` makes a folder trusted on any account trusted on all of them. It runs when the window opens, before Claude Code asks, then every minute:

- **It only spreads trust.** It never untrusts a folder, and never touches one no account trusts. A folder is untrusted by removing its record from every account.
- **It writes as Claude Code does** (`claude/trust.ts`). It takes Claude Code's own lock (`<real file>.lock`, a proper-lockfile folder), re-reads the file inside it, sets `hasTrustDialogAccepted` (a new entry gets Claude Code's defaults for one), and replaces the file in one rename, keeping its mode and formatting. A lock Claude Code holds is never broken: it tries again 2 s later.
- **It leaves alone** a config it can't read or whose `projects` it doesn't understand.

Claude Code itself suggests this fix: its messages say to set `projects[<folder>].hasTrustDialogAccepted` to true in the config file. Racing a real Claude Code saving the same file lost neither side's change in five tries. The nightly canary checks that a record written this way counts, survives Claude Code's next save, and that Claude Code takes the lock.

## Processes and scanning

`Scanner` lists the claude children of this window's extension host (`ps`) and reads each one's environment once (`ps -E`).

- **Matching:** it pairs each process with its live-session record and adopts first-seen sessions.
- **When it scans:** it rescans when Claude Code's session records change (`fs.watch`), and on a timer: 2 s while the sidebar is visible, 6 s otherwise.

## Usage

Claude Code saves an account's usage (`cachedUsageUtilization` in its `.claude.json`) only when something asks for it: its own usage view, or a check near a limit. Ordinary use doesn't, so figures can be hours old. Claude Code itself stops trusting them after an hour.

`services/usageRefresh.ts` asks the way a person would, by running Claude Code's own `/usage` for the account. It runs `claude -p /usage` with that account's `CLAUDE_CONFIG_DIR`:

- **No inherited login:** any login variable inherited from elsewhere is removed.
- **Nothing extra:** no session is saved (`--no-session-persistence`), the user's hooks and MCP servers stay off (`disableAllHooks`, `--strict-mcp-config`), and there's no self-update and no telemetry.
- **One working folder:** it always runs from `~/.many-hats`.

Claude Code fetches the figures with that account's own login and saves them, and the sidebar reads them as before. Many Hats itself never touches a login or the network.

- **Stopped once the figures are in:** Claude Code 2.1.3xx saves the figures about 4 seconds in, then works on "What's contributing to your usage?". That analysis reads every session saved on the machine, and took 64–71 s with 4.4 GB of history. Many Hats never reads it, so it checks the saved figures every 0.5 s and stops Claude Code (SIGTERM) once new ones are in. Three accounts refreshed at once took 4.1 s each, and their config files stayed intact. The 90 s limit is only a backstop.
- **Already fresh:** figures under a minute old are what Claude Code would answer with, so a click doesn't run anything.

- **When:** every 5 s while the sidebar shows, `tick()` refreshes the first signed-in account whose figures are over 15 minutes old, one at a time. The ↻ on a card and **Refresh Sessions and Usage** refresh right away.
- **Across windows:** a lock file per account (`locks/usage-<name>`, created only if absent) means one window refreshes it and every window reads the result. A lock older than 3 minutes was left by a window that went away.
- **Failures:** the card says "Couldn't refresh", with the reason on hover, and automatic refreshes of that account wait 15 minutes. The log has the details.

## Copying a session

Copy to account (`SessionService.copySession`, `claude/fork.ts`) has Claude Code make the copy with its own fork, run on the account the copy is for:

```
claude -p "/rename <name>" --resume <transcript file> --fork-session --session-id <new id> --strict-mcp-config --settings '{"disableAllHooks":true}'
```

- **What it reads:** the original's transcript file, the one the sidebar lists, so there's no lookup. A session ID can be in more than one project folder.
- **How it runs:** with the target account's `CLAUDE_CONFIG_DIR`, no inherited login, no self-update and no telemetry, as the usage refresh does.
- **Where:** in the session's folder. Claude Code writes the copy in that folder's project folder, which it finds from the folder's real path. For a folder opened through a symlink (or an account whose shared projects folder isn't linked), that's a different project folder, and Many Hats moves the copy next to the original.
- **What Claude Code does:**
  - The copy gets the new ID on every record.
  - It copies the conversation as the model sees it: from the last compaction (its boundary and summary) on. A 256 MB conversation with 16 compactions made a 7 MB copy in about 1.4 seconds, peaking at about 340 MB of memory.
  - It keeps what belongs to the conversation and drops what belongs to the original session: its Remote Control link and folder moves.
  - It records the account that ran the fork as the copy's owner.
  - `/rename` names the copy. It's a local command, so no turn runs and nothing is sent to the model.
  - The run needs no login.
  - The original is only read, even while a tab has it open: the process holding it keeps running.
- **What Many Hats does:**
  - It assigns the copy to the account (`copied`) before Claude Code makes it. While the fork runs, its process looks like one of the window's tabs, and the copy would otherwise be recorded as first seen there.
  - It checks both ends of the copy: only the new ID, none of the original's.
  - It names the copy itself if `/rename` didn't.
  - If anything fails, the copy's files go to the Trash and its assignment goes.
  - Copies run one at a time, since each one reads a whole conversation.
- **Why Claude Code's fork:** only Claude Code knows which of its records belong to a conversation and which to a session (Remote Control, ownership, safety state), and that changes between versions. Copying files by hand would duplicate session state or drop safety state, and break silently.
- **What the canary checks:** every night it copies a conversation with the latest CLI, signed out. It checks:
  - the copy is written, carries only its own ID and gets its name;
  - it leaves the Remote Control link and the folder move behind;
  - no turn runs, hooks stay off, and the original is untouched.

  The owner stamp needs a signed-in account, so it's checked by hand.

- **What the copy shares:** files the original saved (long tool outputs) stay in the original's folders, and the copy's history points there, as with a branch made in Claude Code. It starts with its own scratchpad, and without the original's background tasks, scheduled jobs or file checkpoints.

## Moving a session

Claude Code saves the login a session began on in its transcript, as a `session-owner` record, and can refuse to continue the session on any other login ([Refused sessions](#refused-sessions)). The check is switched on and off without a Claude Code update: it was first seen on 2026-12-18 (2.1.350 to 2.1.353) and was off again hours later. Running a session on another login while the check is off doesn't change the record, so a session moved only by its assignment can be refused later, whenever the check comes back. So a move depends on the owner (`moveKind` in `services/refusals.ts`):

- **To the login it belongs to, or with no owner record yet:** the assignment changes (`moved`), and the session starts there from its next start. Move Back is always this kind.
- **To another login:** Claude Code copies it there, and the copy belongs to that login (`SessionService.replaceSession`, using [Copying a session](#copying-a-session)):
  1. Refused while the session is open, since its tab would go on writing to the original: in this window, or in any account's records of open sessions (one whose sessions folder isn't linked has its own). Refused too when any running process's record can't be read, or `Compat` has paused `liveSessions`: whether it's open can't be told then.
  2. Claude Code makes the copy on the account, named as the original is, without "(copy)". A trailing " (fork)", which Claude Code and the Claude app add to a fork's name, is dropped too (`withoutFork` in `claude/fork.ts`), so a session forked before isn't moved as a fork.
  3. The copy is thrown away, and nothing changes, unless all of these hold, in this order:
     - the original is still closed, and its size and modification time are what they were before the copy, so no tab anywhere wrote to it meanwhile;
     - it has a compaction if the original has one, and at least as many of the model's replies and user lines since the last compaction (`conversationCount`). A copy starts at that compaction and may have more, since a compaction keeps recent messages. Forks of 12 real transcripts (branched, compacted and plain) all held this;
     - its latest owner record is the account's login, so it can't be refused there in turn. A copy that fails only this check is kept in `failed-copies/<copy id>/` instead of the Trash, out of Claude Code's folders so it isn't listed, and the log says what it held: its owner records as account names, its first record types, how many Remote Control records it has, the sessions open then with its original's ID or name, and what Claude Code printed, with the session's name left out. Claude Code 2.1.353 made such copies for one session in VS Code (2026-12-19 and 2026-12-21), but not when the same command ran from a terminal, so this is kept to find out why. The newest two are kept. Their messages aren't logged, and a name Claude Code was given shortened is left out as well (`transcriptShape` in `claude/transcripts.ts` reads the whole copy, however large, a MiB at a time). An account is named by its login's email, with its own name added when another account has the same email (`shownAccount`).
  4. The original's transcript goes to the Trash, so the session isn't listed twice. Its folder (long tool outputs the copy reads, subagent transcripts), file history and other session data stay where they are: the copy points into that folder, and an original put back from the Trash is whole again.
  5. An archived original's copy is archived too, and the original's assignment goes. When the original was compacted, the move says its earlier messages are only in the Trash now.

  If the Trash refuses the original, the copy is kept and the move says the original is still there. The command line throws the copy away instead, so a script never leaves a session listed twice.

  The move is recorded in `moves/<copy id>.json` from before step 2 until it's done or undone: the process moving it (its pid and start time, `Platform.processStart`), and the copy's size and time once it's made (`MoveJournal`). A process stopped partway (a window closed, a script killed) leaves the record, and `SessionService.recoverMoves` acts on it at housekeeping and before each move from the command line. A record whose process still runs, however long ago it began (a Mac that slept), is never touched. One whose copy wasn't recorded yet waits six minutes (`RECOVER_AFTER_MS`), since the Claude Code run making the copy can outlive the process that started it. Then:
  - original still there: the move didn't happen, so the copy goes to the Trash. It stays, with the original, if someone used it: it's open, it changed after it was made, or, made but not yet recorded, it was written after Claude Code's run must have ended. Any project folder the copy may be in counts. Recovery never deletes: a copy the Trash refuses keeps its record, for the next try;
  - original gone and the copy made: step 5 is done;
  - original gone and no copy made: nothing to do.

  Folders that can't be read are errors, never taken for files that are gone. A move of the same session is refused while another process's record of one is live, or in those six minutes. Two processes that start one together both write their record and then look for the other's, so at most one goes on, and the mover checks its record is still there before it makes the copy its own and again just before the Trash. A stop asked for (an `AbortSignal`, SIGTERM on the command line) undoes the move at the next step, up to the Trash. Claude Code's run is stopped with SIGTERM, then SIGKILL 10 s later, and the copy is thrown away only once that run has exited (`run` in `infra/exec.ts`), so nothing it writes as it stops is left behind. A copy that the Trash refuses while it's being thrown away right after it was made is deleted: it has nothing its original lacks. When even that fails, the move says so, and its record stays for `recoverMoves`.

- **To another login that isn't signed in:** nothing moves. The copy needs that account's login to own it, so Many Hats asks to sign in first.

What a copy can't keep: its session ID (a Remote Control link, or anything else naming the old ID, needs the new one), and messages before the last compaction, which stay in the original, in the Trash. The bulk move does the same per session: open ones that need a copy are left and named, copies run one at a time with a progress bar that can stop between sessions, and the rest are assigned. "Move Claude Code Tab to Account…" lists open tabs, so for one that needs a copy it says to close it and move it from the sidebar, or offers Copy instead. A session outside this window's folders that needs a copy isn't moved: the copy runs in the session's folder.

## The command line

Scripts move sessions with `~/.many-hats/bin/many-hats`, through the same `SessionService` and `moveKind` as the sidebar:

```
many-hats move <session id> <account> <folder>   # exit 0: {"ok":true,"kind":"moved"|"copied","oldId":…,"newId":…}
many-hats owner <session id> [folder]            # the account its owner login is, and the one it's assigned to
many-hats refused <session id> [folder]          # whether its latest reply is Claude Code's refusal
many-hats resolve <session id>...                # where each session is now, after any moves
many-hats version
```

- **Where it comes from.** Every window writes `bin/many-hats-cli.js` (the bundled `src/cli/main.ts`, its version on its first line) and `bin/many-hats`, a shell script that runs it with the editor's own executable as Node (`ELECTRON_RUN_AS_NODE=1`), so it needs no Node of its own and no editor running (`installCli`). An older Many Hats never replaces a newer one's that works, and two editors at the same version leave each other's. One that doesn't work (a script missing or of another version, a shell script that can't run, an editor that's gone) is replaced by any Many Hats.
- **What a move does.** It refuses what the sidebar would refuse, and also an account that isn't signed in, even when the session would only be reassigned. A move to another login runs `replaceSession` with `undoIfKept`, so on any failure or refusal nothing changed. Every result is one line of JSON on stdout; exit 1 means refused or failed, 2 a command line that isn't one of these.
- **Without an editor.** On macOS the Trash is `/usr/bin/trash` (macOS 15 and later), checked afterwards: on an older macOS a move to another login is refused, with nothing changed. On Linux it's the freedesktop.org Trash (`infra/linuxTrash.ts`), which a window uses too: a remote window's editor has no Trash. Claude Code's CLI is `$MANY_HATS_CLAUDE`, else the one in the newest Claude Code extension of any editor, else a usual install. There are no tabs: `scanner.running()` is empty, and the records of open sessions in every account's folder decide whether a session is open.
- **Following a session's moves.** A move to another login gives a session a new ID, whatever started it (the sidebar, a script, recovery), so a script that keeps session IDs would lose track of it. Each such move is recorded in `moved.jsonl` when its original goes to the Trash (`MovedLog`, from `finishRecords`): the original's ID, the copy's, the account and the time. A move that left both sessions (the Trash refused the original, or recovery found the copy used), was undone, or whose copy was kept in `failed-copies/` has no line, so the original's ID still stands; one recovery undid after its line was written (its original put back from the Trash) gets a line back to itself. A line that can't be written keeps the move's record in `moves/`, so recovery writes it later. Recovery finishes a move only when its copy is still there. `resolve` prints `{"ok":true,"ids":{"<id>":{"current","account","exists","pending"}}}`: `current` follows the recorded moves (a loop stops where it would repeat), and is the ID itself for one never moved; `account` is the account whose login owns `current`, as `owner` gives it (from the last few MiB of the transcript, `ownerNearEnd`, else all of it), or null; `exists` is whether its transcript is in any project folder; `pending` is whether a move of any ID on the way is still in `moves/`, so it may yet be finished or undone. It exits 1 when the record, a project folder or a transcript can't be read, rather than answer "not there" or "no owner". The moves in progress are read before the record, and the newer record file before the older, so a move finishing or a file renamed meanwhile is never missed. `moved.jsonl` is renamed to `moved.1.jsonl` past 1 MiB, by one process at a time (`moved.lock`), and both are read, so at least the last 5,000 moves are kept.
- **Stopping.** SIGTERM, SIGINT and SIGHUP abort the move (`ReplaceOptions.signal`), which is undone once Claude Code's run has exited: allow at least 15 s between SIGTERM and SIGKILL. A kill that can't be caught leaves the move's record for `recoverMoves`. When that kill came after the original went to the Trash, the next `move` of that session finishes it and prints what the killed one would have, with `"recovered":true`.

## Refused sessions

Claude Code saves the login a session began on in its transcript, as a `session-owner` record, and can refuse to continue the session on another one. The refusal reads "Nothing was sent: this session can't continue on your current sign-in". Moves made now avoid it ([Moving a session](#moving-a-session)). Sessions moved before, or whose assignment something else changed, can still be refused when the check is on, so Many Hats reacts to the refusal too:

- **What it reads** (`claude/transcripts.ts`): the account and organization IDs in the latest `session-owner` record, and whether the latest top-level reply is Claude Code's own refusal. That is a synthetic reply (`"model":"<synthetic>"`) with `"apiError":"stored_login_refused"`; its `apiErrorParams.refusal` gives the reason, such as `session_owner_profile`. Any later reply clears it, and a subagent's lines don't count. The owner never decides where a session runs, only how a move is made.
- **Which account it began on** (`ownerAccount`): the account signed in to that login in that organization. One login can be several accounts here, one per organization. When either side doesn't name the organization, the login alone decides, if only one account holds it.
- **When it speaks up** (`services/refusals.ts`): the session's latest reply is the refusal, and it's on an account other than the one it began on. Not when it's already set to go back there, not when it was refused on that account itself, where a move can't help, and not when it's archived. Archiving is also how a notice is cleared after continuing in a copy.
- **When it looks:** the sidebar looks each time it builds. While the sidebar is hidden or was never opened, `ui/refusals.ts` looks every 30 seconds so the status bar can warn, and "Check and Repair Setup", diagnostics and every move look again first.
- **What it offers:** a notice in the sidebar and in "Check and Repair Setup" naming the session and the account it began on, with **Move Back** (`manyHats.moveBack`). Moving changes which account's usage the session spends, so it's never a repair made without asking. When it began on a sign-in that isn't one of the accounts here, the notice points to "Continue in a copy" instead.
- **Diagnostics** name the session by ID and the accounts by alias, not by title.

## The sidebar

The extension (`ui/sidebar/`) sends the webview one `SidebarState` at a time and checks every message it gets back (`shared/protocol.ts`). The webview never sees a path, a token or a process. Its CSP allows only its own script (by nonce) and its own stylesheet, and no inline styles, so bar widths and colours are set from script.

```
webview/main.ts        entry: wires the parts below, then says it's ready
        sidebar.ts     the state: what the extension sent, the UI's own choices, what's in progress
        view.ts        the markup, as pure functions of the state
        render.ts      puts the markup on screen and keeps scroll and focus
        selection.ts   the selected row, and roving focus (the list is one tab stop)
        checks.ts      sessions checked for a bulk action, as pure functions
        bulk.ts        keeps the checks on screen and sends the bulk action
        actions.ts     open, rename in place, and the menus
        menuItems.ts   what each menu offers, as pure functions
        menu.ts        the pop-up menu widget
        renames.ts     renames the extension hasn't confirmed yet
        events.ts      clicks, right-clicks and search;  keyboard.ts  the keys
```

Each state replaces the sidebar's markup, so a state never lands in the middle of something:

- **While the user is busy, a new state waits.** That covers renaming, an open menu, and a mouse button that's down: replacing the button being clicked would drop the click. The waiting state is shown when they finish.
- **A rename shows at once,** and stays over any state the extension built before it handled the rename, until a state has the new title (or 10 seconds pass).

The UI's own choices are kept in the webview's saved state, per window: collapsed sections and groups, minimized account cards (`card:<account>`), hidden per-model limits, the filter and the search.

**Bulk actions.** Sessions checked in the sidebar go to the extension as one `bulk` message: the action and up to 500 session IDs, each once, in the list's order. These rules keep a bulk action safe:

- **Only what's on screen.** A session the filter or the search hides is unchecked, so an action never reaches one the user can't see.
- **One session is not a bulk action.** It's turned into that session's own message (`singleOf`), so a lone copy is still named and opened.
- **One answer for all of them.** `services/bulk.ts` does each session in turn, and a failure doesn't stop the rest. `ui/commands/bulk.ts` asks once before deleting, or before opening more than 5 tabs, and reports once. A delete keeps sessions that are open, as a single delete would. Copies are named after their originals ("… (copy)", without a trailing "(fork)") and aren't opened, and the progress notification can stop them between copies.

**Tests:** the pure parts (`view.ts`, `menuItems.ts`, `checks.ts`, `renames.ts`, `format.ts`) have unit tests. `test/webview/` drives the whole sidebar in headless Chrome against `tools/preview`, whose stand-in extension answers like the real one. Both of the races above have a test that reproduces them on demand.

## Releases

See [RELEASING.md](RELEASING.md).
