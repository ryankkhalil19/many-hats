# How to run work and personal Claude Code accounts side by side in VS Code

Claude Code is signed in to one account at a time. Sign in to your work account and your personal one is signed out, in the terminal and in VS Code alike. This guide shows how to keep both signed in and use them at the same time: in a terminal, in VS Code by hand, and in VS Code with an extension. It also covers what breaks, which most write-ups leave out.

_Checked in January 2027 with Claude Code 2.1.358 on macOS. I'm the author of Many Hats, the extension in the last section. Everything before it works without it._

**In short**

- Claude Code keeps one login per config folder, `~/.claude` by default. Give each account its own folder with the `CLAUDE_CONFIG_DIR` environment variable, and both stay signed in.
- In a terminal, that takes one alias.
- In VS Code, it works per editor instance, not per tab, unless an extension does it for you.
- Each folder has its own history and settings. Sharing them is possible, but a conversation belongs to the login it began on, and Claude Code can refuse to continue it on another.

## In a terminal

Add an alias for the second account to `~/.zshrc` or `~/.bashrc`:

```bash
alias claude-work='CLAUDE_CONFIG_DIR="$HOME/.claude-work" claude'
```

Open a new terminal, run `claude-work` and sign in with your work account. `claude` is still your personal account. Both can run at once, in two terminals, and both stay signed in. Anthropic's documentation [gives the same example](https://code.claude.com/docs/en/env-vars).

To check which account is which:

```bash
claude auth status
CLAUDE_CONFIG_DIR="$HOME/.claude-work" claude auth status
```

The logins don't overwrite each other. On Linux, each is a `.credentials.json` file in its own folder. On macOS, each is a Keychain entry [tied to its folder](https://code.claude.com/docs/en/authentication).

## In VS Code, by hand

The Claude Code extension uses the `CLAUDE_CONFIG_DIR` the editor itself was started with. So run a second, separate VS Code for work:

```bash
CLAUDE_CONFIG_DIR="$HOME/.claude-work" code --user-data-dir "$HOME/.vscode-work"
```

`--user-data-dir` matters. Without it, VS Code hands the folder to the copy that's already running, which may keep its own environment. The second VS Code has its own settings and open windows, and shares your installed extensions.

### The setting that looks easier

Claude Code also has a setting, `claudeCode.environmentVariables`:

```json
"claudeCode.environmentVariables": [
  { "name": "CLAUDE_CONFIG_DIR", "value": "/Users/you/.claude-work" }
]
```

Three things to know before you use it:

- **It doesn't work per project.** You'll find advice to put it in a folder's `.vscode/settings.json`. Current versions read it from your user settings only, and ignore the workspace's. A different [VS Code profile](https://code.visualstudio.com/docs/configure/profiles) per account does work, because each profile has its own user settings.
- **The path must be absolute.** `~` isn't expanded, and a relative path is [ignored](https://code.claude.com/docs/en/vs-code-settings).
- **It covers the Claude process, not the whole extension.** The extension's own code still reads the editor's environment, so some of its panels can show the other account. Starting VS Code with the variable, as above, avoids that.

## What breaks

**Your history splits.** Conversations, settings, `CLAUDE.md`, skills and plugins all live in the config folder, so the work account starts with none of them. You can link the ones you want to share. For example, before you first use the work account:

```bash
mkdir -p ~/.claude-work
ln -s ~/.claude/CLAUDE.md ~/.claude-work/CLAUDE.md
ln -s ~/.claude/skills ~/.claude-work/skills
```

Never link `.credentials.json` or `.claude.json`: they hold the login.

**A shared conversation still has an owner.** If you link `projects` too, both accounts list the same conversations. But Claude Code records the login a conversation began on, in a `session-owner` line of its transcript, and can refuse to continue it on another one:

> Nothing was sent: this session can't continue on your current sign-in.

This one is confusing, for three reasons I found while debugging it:

- **Signing in again doesn't help.** The login is fine. It's the wrong one for that conversation.
- **It comes and goes.** I first saw it on 18 December 2026, and it was off again hours later with no update to Claude Code. A conversation that works on the other account today may not tomorrow.
- **Editing the transcript isn't the way out.** Make a copy the way Claude Code allows, with its own fork, run in the conversation's project folder, on the account you want to continue on:

```bash
CLAUDE_CONFIG_DIR="$HOME/.claude-work" claude --resume <session-id> --fork-session
```

The copy has a new ID and belongs to the work account. The original stays where it is. This needs `projects` linked, or the work account can't find the conversation. After a compaction, the copy starts from its summary.

**Folder trust is per account.** Each account asks "Do you trust this folder?" for itself.

**The Claude desktop app can override all of it.** Programs it starts get its own login in `CLAUDE_CODE_OAUTH_TOKEN`, and that wins over `CLAUDE_CONFIG_DIR`. If a terminal is on the wrong account, run `env | grep -c CLAUDE_CODE_OAUTH_TOKEN`: anything but `0` is why.

## In VS Code, per tab

[Many Hats](https://github.com/ryankkhalil19/many-hats) is a free, open source extension that does the above for you, per tab: a work tab next to a personal one, in the same window.

- Each account gets its own config folder, with your history, settings, `CLAUDE.md`, skills and plugins linked in.
- Each conversation reopens on the account it belongs to. Moving one to another login uses Claude Code's own fork, so it isn't refused there.
- The sidebar shows every account's usage.
- It never reads or stores a login token, and has no telemetry.

It runs on macOS, and on Linux since 1.8. Install it from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=ryankkhalil19.many-hats) or [Open VSX](https://open-vsx.org/extension/ryankkhalil19/many-hats) (Cursor, Windsurf, VSCodium). Other extensions make different trade-offs, such as separate histories or native Windows support: see [the comparison](https://github.com/ryankkhalil19/many-hats#how-it-compares).

## Is it allowed?

Anthropic documents running several accounts side by side this way, and separate work and personal accounts are the normal reason to. Its [terms](https://www.anthropic.com/legal/consumer-terms) still apply to each account: don't share a login with anyone, and don't use extra accounts to get around a restriction. Check your employer's rules too.

## Common questions

**Do I get more usage?** No. Each account has its own plan and limits.

**Can one window use two accounts without an extension?** Not in Claude Code's own tabs. You can run `claude-work` in VS Code's terminal while the Claude Code tab stays on your other account.

**Does this work in Cursor and Windsurf?** Yes. They run the same Claude Code extension. To do it by hand, use `cursor` or `windsurf` in place of `code`.

**Does it work on Windows?** The variable does: set `CLAUDE_CONFIG_DIR` before you start `claude` or `code`. The commands here are for macOS, Linux and WSL.

_Something wrong or out of date? [Open an issue](https://github.com/ryankkhalil19/many-hats/issues)._
