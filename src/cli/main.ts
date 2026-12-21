/**
 * The command line's entry point (dist/cli.js; the extension installs it as ~/.many-hats/bin/many-hats,
 * services/cliInstall.ts). It builds the services a window builds, minus the window, runs one
 * command (commands.ts) and prints its result as one line of JSON on stdout.
 *
 * It needs no editor running and no terminal: it reads nothing from its input, and a script can
 * run it from launchd. SIGTERM, SIGINT or SIGHUP stops a move, which is then undone.
 */
import * as os from 'node:os';
import { Compat } from '../claude/compat';
import { findClaudeBinary, newestClaudeExtension } from '../claude/cli';
import { TranscriptReader } from '../claude/transcripts';
import { errorText, UserError } from '../core/errors';
import { run } from '../infra/exec';
import { platformFor } from '../platform';
import { SessionService } from '../services/sessions';
import { AccountStore } from '../state/accounts';
import { Archive } from '../state/archive';
import { Assignments } from '../state/assignments';
import { ensureLayout, layoutFor } from '../state/layout';
import { MovedLog } from '../state/moved';
import { MoveJournal } from '../state/moves';
import { runCommand, type CliResult } from './commands';
import { fileLogger } from './log';
import { commandTrash } from './trash';

declare const MANY_HATS_VERSION: string;

/** What a window has and the command line doesn't: its tabs. */
function noWindow(): Pick<
  ConstructorParameters<typeof SessionService>[0],
  'tabs' | 'pick' | 'nextTab' | 'scanner' | 'hostPid' | 'wrapperIsOurs'
> {
  const none = (): never => {
    throw new UserError('The command line has no editor window to open tabs in.');
  };
  return {
    tabs: {
      open: () => Promise.reject(new UserError('The command line has no editor window to open tabs in.')),
    },
    pick: { pick: undefined, pointTemporarilyAt: none, apply: () => undefined },
    nextTab: { arm: none, disarm: () => false },
    scanner: { running: () => [], isHere: () => false, scan: () => Promise.resolve() },
    hostPid: process.pid,
    wrapperIsOurs: () => true,
  };
}

async function main(argv: readonly string[]): Promise<CliResult> {
  const version = typeof MANY_HATS_VERSION === 'string' ? MANY_HATS_VERSION : '0.0.0';
  // MANY_HATS_HOME exists for tests, as in the extension.
  const home = process.env.MANY_HATS_HOME || os.homedir();
  const layout = layoutFor(home);
  const log = fileLogger(layout.cliLog);
  const controller = new AbortController();
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const)
    process.on(sig, () => {
      log.warn(`${sig}: stopping`);
      controller.abort();
    });
  try {
    ensureLayout(layout);
    const compat = new Compat();
    // As in a window: a CLAUDE_CONFIG_DIR inside ~/.many-hats/accounts is ignored (AccountStore).
    const store = new AccountStore({
      layout,
      inheritedConfigDir: process.env.CLAUDE_CONFIG_DIR || undefined,
      compat,
    });
    const assignments = new Assignments(layout.assignmentsDir, (n) => store.usable(n));
    const override = process.env.MANY_HATS_CLAUDE;
    const claudeBinary = (): string | undefined =>
      override || findClaudeBinary(home, newestClaudeExtension(home));
    const moves = new MoveJournal(layout.movesDir);
    const moved = new MovedLog(layout.movedLog);
    const sessions = new SessionService({
      ...noWindow(),
      store,
      assignments,
      archive: new Archive(layout.archiveDir),
      moves,
      failedCopiesDir: layout.failedCopiesDir,
      moved,
      platform: platformFor(process.platform, run),
      // MANY_HATS_TRASH exists for tests: a stand-in for macOS' trash command.
      trash: process.env.MANY_HATS_TRASH ? commandTrash(run, process.env.MANY_HATS_TRASH) : commandTrash(run),
      compat,
      log,
      run,
      claudeBinary,
      env: process.env,
    });
    log.info(`many-hats ${version}: ${argv.join(' ')}`);
    return await runCommand(argv, {
      store,
      assignments,
      sessions,
      transcripts: new TranscriptReader(compat),
      moves,
      moved,
      log,
      version,
      signal: controller.signal,
    });
  } catch (e) {
    const reason = e instanceof UserError ? e.message : `Something went wrong: ${errorText(e)}`;
    log.error(reason);
    return { code: 1, out: { ok: false, reason } };
  }
}

void main(process.argv.slice(2)).then((r) => {
  process.stdout.write(`${JSON.stringify(r.out)}\n`, () => process.exit(r.code));
});
