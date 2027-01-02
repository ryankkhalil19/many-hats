# Contributing to Many Hats

Thanks for helping. Bug reports, fixes, native Windows support and translations are all welcome. Issues labelled [good first issue](https://github.com/ryankkhalil19/many-hats/labels/good%20first%20issue) are a good place to start.

## Set up

You need macOS or Linux, Node 24 (`.nvmrc`) and VS Code or another editor based on it.

```bash
nvm use
npm ci
npm run build
```

Open the folder in your editor and press **F5** ("Run Many Hats"). A second editor window opens with your working copy of the extension. That window uses your real `~/.many-hats` and Claude Code settings.

## Checks

`npm run check` runs the fast checks:

- `npm run typecheck`: strict TypeScript, for the extension, the webview and the tests;
- `npm run lint`: ESLint, including the rules that keep the layers apart;
- `npm run format:check`: Prettier;
- `npm run links`: every relative link and `#anchor` in the Markdown files (`npm run links -- --external` also checks links to other sites);
- `npm run test:coverage`: unit, contract, launcher and fault-injection tests, with coverage thresholds.

CI also runs:

- `npm run shellcheck`: the launcher (`brew install shellcheck`);
- `npm run package`: one `.vsix` per target, checked against a file allowlist and a size budget;
- `npm run test:webview`: the sidebar in headless Chrome, with real clicks and keys, against `tools/preview` (needs Google Chrome);
- `npm run test:integration`: Many Hats alone in VS Code 1.96, the oldest version it supports, with Claude Code turned off.

Before a release, also run:

- `npm run test:e2e`: Many Hats with the real Claude Code extension in the latest VS Code. It opens real Claude Code tabs, signed out, and checks which account each one started on;
- `npm run canary`: checks the latest Claude Code for everything Many Hats relies on. CI also runs it every night.

The editor tests use a throwaway home folder and editor profile, so they never touch your accounts or settings. Every test removes its temporary folders when it's done (`MANY_HATS_KEEP_TMP=1` keeps them); an editor test run that fails keeps its sandbox and prints where it is.

## How the code is organised

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains the layers, the data model and the invariants. In short:

```
ui → services → state, claude, platform, infra → core
```

- Only `src/ui` and `src/extension.ts` use the editor API.
- `src/claude` is the only code that knows Claude Code's private files.
- `src/platform` is where processes and logins differ by system. The Trash (`src/infra/linuxTrash.ts`) and editors' settings folders (`src/uninstall/editors.ts`) differ too.

Lint enforces this.

## Changes

- Add tests with every change. A bug fix starts with a test that fails without it.
- Anything that reads a new Claude Code file goes in `src/claude`:
  - it checks the shape of what it reads and reports to `Compat`;
  - it gets a fixture in `test/fixtures/claude-code-<version>/`.
- The launcher must never stop Claude from starting. Add a case to `test/launcher/faults.test.ts` for any new way it can fail.
- User-facing text is plain and direct. Say "Claude Code" only for the product Many Hats works with.
- Never add code that reads, logs or sends a login token.
- Add a line under "Unreleased" in [CHANGELOG.md](CHANGELOG.md).

## Pull requests

Keep each PR to one change, with a description of what it fixes and how you tested it. CI must pass.

## Brand and screenshots

- `npm run brand` rebuilds the icons and images from `brand/shapes.mjs` (needs `rsvg-convert`).
- `npm run screenshots` retakes the README screenshots from `tools/preview` (needs Google Chrome).
- `npm run demo` records the README's animated demo from `tools/preview` (needs Google Chrome and `ffmpeg`).

See [brand/README.md](brand/README.md).

## Code of conduct

Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).
