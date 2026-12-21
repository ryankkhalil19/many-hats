import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';
import { Compat } from '../../src/claude/compat';
import { cliEnv, cliEnvArgs, findClaudeBinary, LOGIN_OVERRIDE_VARS } from '../../src/claude/cli';
import { copyName } from '../../src/claude/fork';
import { folderOfSession, projectDir } from '../../src/claude/paths';
import { ownerNearEnd, TranscriptReader, transcriptShape } from '../../src/claude/transcripts';
import { AccountsService } from '../../src/services/accounts';
import {
  archiveMany,
  copiesToMove,
  copyMany,
  deleteMany,
  moveMany,
  openMany,
  type BulkTarget,
} from '../../src/services/bulk';
import { NO_FOLDER_KEY, PickService, type TerminalEnv } from '../../src/services/pick';
import { Scanner } from '../../src/services/scanner';
import { RECOVER_AFTER_MS, SessionService } from '../../src/services/sessions';
import { runCommand } from '../../src/cli/commands';
import { UsageRefresher } from '../../src/services/usageRefresh';
import { Archive } from '../../src/state/archive';
import { Assignments } from '../../src/state/assignments';
import { MovedLog } from '../../src/state/moved';
import { MoveJournal, type MoveRecord } from '../../src/state/moves';
import { NextTab } from '../../src/state/nextTab';
import { Picks } from '../../src/state/picks';
import { buildSidebarState } from '../../src/ui/sidebar/state';
import { Refusals, shownAccount, type Login } from '../../src/services/refusals';
import type { App } from '../../src/ui/app';
import { A, B, C, D, fakeHome, line, memoryLogger, tempDir } from '../helpers/home';
import { FakePlatform, FakeTabs, FakeTrash, noSleep } from '../helpers/fakes';

function memento() {
  const m = new Map<string, unknown>();
  return {
    get: (k: string) => m.get(k),
    update: (k: string, v: unknown) => (m.set(k, v), Promise.resolve()),
  };
}
function terminalEnv(): TerminalEnv & { vars: Map<string, string> } {
  const vars = new Map<string, string>();
  return {
    vars,
    persistent: false,
    description: undefined,
    replace: (k, v) => void vars.set(k, v),
    clear: () => vars.clear(),
  };
}

/** Everything wired as extension.ts does, against a fake home, platform and editor. */
function world(options: { wrapperIsOurs?: boolean; noCli?: boolean; keepFailedCopies?: boolean } = {}) {
  const h = fakeHome();
  h.addAccount('work', 'me@work.example');
  const log = memoryLogger();
  const compat = new Compat();
  const platform = new FakePlatform();
  const assignments = new Assignments(h.layout.assignmentsDir, (n) => h.store.usable(n));
  const picks = new Picks(h.layout.picksDir);
  const archive = new Archive(h.layout.archiveDir);
  const nextTab = new NextTab(h.layout.nextDir);
  const env: NodeJS.ProcessEnv = {};
  const term = terminalEnv();
  const pick = new PickService({
    store: h.store,
    picks,
    windowKey: '/code/app',
    memento: memento(),
    env,
    terminalEnv: term,
    log,
  });
  pick.init();
  const hostPid = 500;
  const wrapperIsOurs = (): boolean => options.wrapperIsOurs ?? true;
  const scanner = new Scanner({ platform, store: h.store, assignments, log, compat, hostPid, wrapperIsOurs });
  const tabs = new FakeTabs();
  const trash = new FakeTrash(path.join(h.home, '.Trash'));
  const alive = new Set<number>([process.pid]);
  /** Runs of Claude Code for copies, and what the fake one does: fork as Claude Code does. */
  const copyRuns: {
    file: string;
    args: readonly string[];
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    signal?: AbortSignal;
  }[] = [];
  const copies = { fork: fakeFork(h.claude), ids: [COPY, COPY2] };
  const moves = new MoveJournal(h.layout.movesDir);
  const moved = new MovedLog(h.layout.movedLog);
  const clock = { now: Date.UTC(2026, 11, 19, 12) };
  const sessions = new SessionService({
    store: h.store,
    assignments,
    archive,
    moves,
    moved,
    nextTab,
    scanner,
    platform,
    pick,
    tabs,
    trash,
    compat,
    log,
    hostPid,
    wrapperIsOurs,
    run: (file, args, o) => {
      copyRuns.push({ file, args, env: o?.env, cwd: o?.cwd, signal: o?.signal });
      return copies.fork(args, o?.cwd ?? '');
    },
    claudeBinary: () => (options.noCli ? undefined : '/x/claude'),
    env: { PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: 'leaked' },
    newId: () => copies.ids.shift() ?? COPY,
    sleep: noSleep,
    newTabTimeoutMs: 200,
    alive: (pid) => alive.has(pid),
    now: () => clock.now,
    ...(options.keepFailedCopies ? { failedCopiesDir: h.layout.failedCopiesDir } : {}),
  });
  const runs: { file: string; args: readonly string[]; env?: NodeJS.ProcessEnv }[] = [];
  const accounts = new AccountsService({
    store: h.store,
    sync: h.sync,
    picks,
    assignments,
    platform,
    trash,
    run: (file, args, o) => (runs.push({ file, args, env: o?.env }), Promise.resolve('')),
    log,
    claudeBinary: () => '/x/claude',
    env: { PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: 'leaked' },
  });
  /** A live Claude process for a session, as Claude Code records it. */
  const live = (pid: number, sessionId: string, configDir?: string, status = 'idle') => {
    alive.add(pid);
    platform.env(pid, { configDir });
    fs.writeFileSync(
      path.join(h.claude, 'sessions', `${pid}.json`),
      JSON.stringify({ pid, sessionId, status, cwd: '/code/app' }),
    );
  };
  /** A session's first message: Claude Code saves its transcript then. */
  const talk = (sessionId: string, cwd = '/code/app') => {
    const dir = projectDir(h.claude, cwd);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, `${sessionId}.jsonl`),
      `${JSON.stringify({ type: 'user', sessionId })}\n`,
    );
  };
  return {
    ...h,
    log,
    compat,
    platform,
    assignments,
    picks,
    archive,
    nextTab,
    env,
    term,
    pick,
    scanner,
    tabs,
    trash,
    sessions,
    moves,
    moved,
    clock,
    accounts,
    runs,
    copyRuns,
    copies,
    live,
    talk,
    alive,
    hostPid,
  };
}

const COPY = '44444444-4444-4444-8444-444444444444';
const COPY2 = '55555555-5555-4555-8555-555555555555';
const COPY3 = '66666666-6666-4666-8666-666666666666';

/**
 * What Claude Code's fork does with Many Hats' arguments (checked against the real one by the
 * canary): the conversation under the new session ID, the original's Remote Control link left
 * behind, and /rename's title at the end.
 */
/** @param owner the login running it, which Claude Code records as the copy's owner */
function fakeFork(claudeDir: string, owner?: string) {
  return (args: readonly string[], cwd: string): Promise<string> => {
    const arg = (flag: string): string => args[args.indexOf(flag) + 1] ?? '';
    const source = fs.readFileSync(arg('--resume'), 'utf8'); // the original's transcript file
    const copy = arg('--session-id');
    const name = arg('-p').replace(/^\/rename /, '');
    const lines = source
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((r) => r.type !== 'bridge-session' && r.type !== 'relocated')
      .map((r) => JSON.stringify({ ...r, sessionId: copy }));
    if (owner)
      lines.push(
        JSON.stringify({
          type: 'session-owner',
          accountUuid: owner,
          organizationUuid: ORG,
          via: 'login',
          sessionId: copy,
        }),
      );
    lines.push(JSON.stringify({ type: 'custom-title', customTitle: name, sessionId: copy }));
    // Claude Code writes into the project folder of the folder it runs in, by its real path.
    let real = cwd;
    try {
      real = fs.realpathSync(cwd);
    } catch {
      // a made-up folder: its path as given
    }
    const dir = projectDir(claudeDir, real);
    fs.mkdirSync(path.join(dir, copy), { recursive: true }); // its per-session folder
    fs.writeFileSync(path.join(dir, `${copy}.jsonl`), `${lines.join('\n')}\n`);
    return Promise.resolve(`Session renamed to: ${name}\n`);
  };
}

test('pick: new tabs and terminals follow the window’s account; saved per window', async () => {
  const w = world();
  assert.equal(w.pick.pick, undefined);
  assert.equal(w.env.CLAUDE_CONFIG_DIR, undefined);
  assert.equal(w.env.MANY_HATS_DEFAULT_DIR, '');
  await w.pick.set('work');
  assert.equal(w.env.CLAUDE_CONFIG_DIR, w.store.dir('work'));
  assert.equal(w.term.vars.get('CLAUDE_CONFIG_DIR'), w.store.dir('work'));
  assert.equal(w.picks.get('/code/app'), 'work');
  w.pick.pointTemporarilyAt(undefined);
  assert.equal(w.env.CLAUDE_CONFIG_DIR, undefined);
  w.pick.apply();
  assert.equal(w.env.CLAUDE_CONFIG_DIR, w.store.dir('work'), 'apply puts it back');
  await w.pick.set('default');
  assert.equal(w.env.CLAUDE_CONFIG_DIR, undefined);
  assert.equal(w.term.vars.size, 0);
  await assert.rejects(w.pick.set('nope'), /no account/);
});

test('pick: a saved account that was removed starts new tabs on default and says so; no-folder windows use their own storage', async () => {
  const w = world();
  w.picks.set('/code/app', 'gone');
  const pick = new PickService({
    store: w.store,
    picks: w.picks,
    windowKey: '/code/app',
    memento: memento(),
    env: {},
    log: w.log,
  });
  pick.init();
  assert.equal(pick.pick, undefined);
  assert.equal(pick.missing, 'gone');
  const m = memento();
  const noFolder = new PickService({
    store: w.store,
    picks: w.picks,
    windowKey: undefined,
    memento: m,
    env: {},
    log: w.log,
  });
  noFolder.init();
  await noFolder.set('work');
  assert.equal(m.get(NO_FOLDER_KEY), 'work');
  let changed = 0;
  noFolder.onDidChange(() => changed++);
  await noFolder.set(undefined);
  assert.equal(changed, 1);
});

test('scanner: tabs mapped to accounts; a session is adopted where it is first seen and never flips', async () => {
  const w = world();
  w.platform.children = [101, 102];
  w.live(101, A, w.store.dir('work'));
  w.live(102, B, undefined, 'busy');
  let changes = 0;
  w.scanner.onDidChange(() => changes++);
  await w.scanner.scan();
  assert.equal(w.assignments.get(A), undefined, 'a tab that was never used has nothing to reopen');
  assert.equal(w.assignments.get(B), undefined);
  w.talk(A);
  w.talk(B, '/somewhere/else'); // found even outside the folder its tab reports
  await w.scanner.scan();
  assert.deepEqual(
    w.scanner.running().map((r) => [r.pid, r.account, r.sessionId]),
    [
      [101, 'work', A],
      [102, 'default', B],
    ],
  );
  assert.equal(w.assignments.accountOf(A), 'work');
  assert.equal(w.assignments.accountOf(B), 'default');
  assert.match(w.log.lines.join('\n'), /belongs to work: first seen running there/);
  assert.equal(changes, 1);
  assert.ok(w.scanner.isHere(101));
  // Seen running elsewhere later: the record stays.
  w.platform.children = [103];
  w.live(103, A, undefined);
  await w.scanner.scan();
  assert.equal(w.assignments.accountOf(A), 'work');
  assert.equal(w.scanner.isHere(101), false, 'exited');
  assert.equal(w.scanner.pids().size, 1);
});

test('scanner: tabs that skip the launcher pause routing with a notice; ones running before Many Hats don’t count', async () => {
  const w = world();
  w.platform.children = [201];
  w.platform.env(201, { viaLauncher: false });
  for (let i = 0; i < 4; i++) await w.scanner.scan();
  assert.equal(w.compat.isDegraded('processWrapper'), false, 'it was already running at the first scan');
  w.platform.children = [201, 202];
  w.platform.env(202, { viaLauncher: false });
  for (let i = 0; i < 3; i++) await w.scanner.scan();
  assert.equal(w.compat.isDegraded('processWrapper'), true);
  w.platform.children = [201, 202, 203];
  w.platform.env(203, { viaLauncher: true });
  await w.scanner.scan();
  assert.equal(w.compat.isDegraded('processWrapper'), false, 'recovers when tabs come through it again');
});

test('scanner: Many Hats’ own background runs aren’t tabs and never count as skipping the launcher', async () => {
  const w = world();
  await w.scanner.scan(); // the first scan, before any of them start
  // A usage refresh on each account in turn, with no tab open: the 2026-11-13 false alarm.
  for (let i = 0; i < 5; i++) {
    const pid = 401 + i;
    w.platform.children = [pid];
    w.platform.env(pid, { viaLauncher: false, background: true, configDir: w.store.dir('work') });
    await w.scanner.scan();
    await w.scanner.scan();
  }
  assert.equal(w.compat.isDegraded('processWrapper'), false);
  assert.deepEqual(w.scanner.running(), [], 'not shown as a running tab');
  assert.equal(w.scanner.isHere(405), false);
});

test('scanner: a failing process list is logged once it repeats, never thrown', async () => {
  const w = world();
  w.platform.claudeChildren = () => Promise.reject(new Error('ps failed'));
  await w.scanner.scan();
  assert.equal(w.log.lines.length, 0);
  await w.scanner.scan();
  assert.match(
    w.log.lines.join('\n'),
    /couldn't list this window's Claude processes \(2 times in a row\): ps failed/,
  );
  w.scanner.start();
  w.scanner.setInteractive(true);
  w.scanner.dispose();
});

test('new session on another account: a one-shot record for exactly the next tab', async () => {
  const w = world();
  w.tabs.onOpen = () => {
    // The launcher claims the record and the tab starts on that account.
    fs.rmSync(w.nextTab.file(w.hostPid), { force: true });
    w.platform.children.push(301);
    w.platform.env(301, { configDir: w.store.dir('work') });
  };
  const out = await w.sessions.newSession('work');
  assert.deepEqual(out, { expected: 'work', started: true, startedOn: 'work' });
  assert.equal(w.env.CLAUDE_CONFIG_DIR, undefined, 'the window’s account for new tabs never changed');
  assert.equal(w.nextTab.isArmed(w.hostPid), false);
});

test('new session: another Claude process starting at the same moment isn’t taken for the tab', async () => {
  const w = world();
  let polls = 0;
  w.tabs.onOpen = () => {
    // Claude Code starts something else on the window's account first…
    w.platform.children.push(310);
    w.platform.env(310, {});
    fs.rmSync(w.nextTab.file(w.hostPid), { force: true });
  };
  const list = w.platform.claudeChildren.bind(w.platform);
  w.platform.claudeChildren = () => {
    // …and the tab's own process, on the account asked for, shows up a moment later.
    if (++polls === 3) {
      w.platform.children.push(311);
      w.platform.env(311, { configDir: w.store.dir('work') });
    }
    return list();
  };
  const out = await w.sessions.newSession('work');
  assert.deepEqual(out, { expected: 'work', started: true, startedOn: 'work' });
  assert.match(w.log.lines.join('\n'), /new tab \(pid 311\) started on work/);
});

test('new session: when only a process on another account starts, that’s what is reported', async () => {
  const w = world();
  w.tabs.onOpen = () => {
    w.platform.children.push(320);
    w.platform.env(320, {});
  };
  const out = await w.sessions.newSession('work');
  assert.deepEqual(out, { expected: 'work', started: true, startedOn: 'default' });
});

test('new session: a usage refresh starting at the same moment isn’t taken for the tab', async () => {
  const w = world();
  w.tabs.onOpen = () => {
    w.platform.children.push(330);
    w.platform.env(330, { viaLauncher: false, background: true, configDir: w.store.dir('work') });
  };
  const out = await w.sessions.newSession('work');
  assert.deepEqual(out, { expected: 'work', started: false });
});

test('new session: Claude Code’s folder-trust check just before the tab isn’t taken for it', async () => {
  const w = world();
  w.tabs.onOpen = () => {
    // The trust check starts first, on the account asked for (where the launcher used to put it).
    w.platform.children.push(340, 341);
    w.platform.env(340, { tab: false, configDir: w.store.dir('work') });
    w.platform.env(341, { configDir: w.store.dir('work') });
  };
  const out = await w.sessions.newSession('work');
  assert.deepEqual(out, { expected: 'work', started: true, startedOn: 'work' });
  assert.match(w.log.lines.join('\n'), /new tab \(pid 341\) started on work/);
});

test('new session: unclaimed record is withdrawn; nothing started is reported; on the pick it just opens', async () => {
  const w = world();
  const none = await w.sessions.newSession('work');
  assert.deepEqual(none, { expected: 'work', started: false });
  assert.equal(w.nextTab.isArmed(w.hostPid), false, 'withdrawn after the timeout');
  assert.match(w.log.lines.join('\n'), /no tab claimed the request to open on work/);
  await w.pick.set('work');
  const same = await w.sessions.newSession('work');
  assert.deepEqual(same, { expected: 'work', started: true, startedOn: 'work' });
  await assert.rejects(w.sessions.newSession('nope'), /no account/);
});

test('new session with someone else’s process wrapper: new tabs point at the account until it starts', async () => {
  const w = world({ wrapperIsOurs: false });
  let seen: string | undefined;
  w.tabs.onOpen = () => {
    seen = w.env.CLAUDE_CONFIG_DIR;
    w.platform.children.push(302);
    w.platform.env(302, { configDir: w.store.dir('work') });
  };
  const out = await w.sessions.newSession('work');
  assert.equal(seen, w.store.dir('work'));
  assert.equal(out.startedOn, 'work');
  assert.equal(w.env.CLAUDE_CONFIG_DIR, undefined, 'back to the window’s account');
});

test('open and move: a closed session opens on its account; one open here comes forward; one open elsewhere is left there', async () => {
  const w = world();
  assert.deepEqual(await w.sessions.openSession(A), { kind: 'opened' });
  assert.deepEqual(w.tabs.opened, [A]);
  assert.equal(w.assignments.get(A), undefined, 'opening never changes a session’s account');
  // Open in this window on default: brought forward; moving it applies when it restarts.
  w.platform.children = [401];
  w.live(401, B, undefined);
  await w.scanner.scan();
  assert.deepEqual(await w.sessions.openSession(B), { kind: 'focused' });
  assert.deepEqual(await w.sessions.moveSession(B, 'work'), {
    changed: true,
    running: 'here',
    runsThere: false,
    signedIn: true,
  });
  // Open in another window: not one of this window's processes.
  w.live(9999, C, undefined);
  assert.deepEqual(await w.sessions.openSession(C), { kind: 'elsewhere' });
  const m = await w.sessions.moveSession(C, 'work');
  assert.equal(m.running, 'elsewhere');
  await assert.rejects(w.sessions.moveSession(A, 'nope'), /no account/);
});

test('copy: Claude Code forks the session on the account it’s for; the copy belongs there, named, and the original is untouched', async () => {
  const w = world();
  w.talk(A);
  const original = path.join(projectDir(w.claude, '/code/app'), `${A}.jsonl`);
  fs.appendFileSync(original, line({ type: 'bridge-session', sessionId: A, bridgeSessionId: 'cse_x' }));
  const before = fs.readFileSync(original, 'utf8');
  const real = fakeFork(w.claude);
  let during: string | undefined;
  w.copies.fork = (args, cwd) => {
    during = w.assignments.get(COPY)?.source; // the scanner could see the fork's process meanwhile
    return real(args, cwd);
  };
  const out = await w.sessions.copySession(A, 'work', '  My\n copy  ', '/code/app');
  assert.deepEqual(out, { id: COPY, name: 'My copy', signedIn: true });
  assert.equal(during, 'copied', 'it belongs to its account before Claude Code makes it');
  assert.equal(w.copyRuns.length, 1);
  const r = w.copyRuns[0];
  assert.equal(r?.file, '/x/claude');
  assert.deepEqual(r?.args, [
    '-p',
    '/rename My copy',
    '--resume',
    original,
    '--fork-session',
    '--session-id',
    COPY,
    '--strict-mcp-config',
    '--settings',
    '{"disableAllHooks":true}',
  ]);
  assert.equal(r?.cwd, '/code/app', 'run in the session’s folder, where its transcript is');
  assert.equal(r?.env?.CLAUDE_CONFIG_DIR, w.store.dir('work'), 'on the account the copy is for');
  assert.equal(r?.env?.CLAUDE_CODE_OAUTH_TOKEN, undefined, 'no inherited login');
  assert.equal(r?.env?.DISABLE_AUTOUPDATER, '1');
  assert.deepEqual(
    { ...w.assignments.get(COPY), at: undefined },
    { account: 'work', source: 'copied', at: undefined },
  );
  assert.equal(fs.readFileSync(original, 'utf8'), before, 'the original is only read');
  assert.equal(w.assignments.get(A), undefined, 'the original keeps its account');
  assert.match(w.log.lines.join('\n'), new RegExp(`session ${A} copied to work as ${COPY}`));
  // A duplicate on the default account: no CLAUDE_CONFIG_DIR, so Claude Code uses ~/.claude.
  const dup = await w.sessions.copySession(A, 'default', 'Twin', '/code/app');
  assert.equal(dup.id, COPY2);
  assert.equal(w.copyRuns[1]?.env?.CLAUDE_CONFIG_DIR, undefined);
  assert.equal(w.assignments.accountOf(COPY2), 'default');
});

test('copy: an account that isn’t signed in still gets the copy, and the outcome says so', async () => {
  const w = world();
  w.addAccount('spare');
  w.talk(A);
  const out = await w.sessions.copySession(A, 'spare', 'For later', '/code/app');
  assert.equal(out.signedIn, false);
  assert.equal(w.assignments.accountOf(COPY), 'spare');
});

test('copy: refused with a reason, and nothing left behind, when it can’t be made', async () => {
  const w = world();
  const dir = projectDir(w.claude, '/code/app');
  await assert.rejects(w.sessions.copySession(A, 'work', 'x', '/code/app'), /isn’t saved in this folder/);
  w.talk(A);
  await assert.rejects(w.sessions.copySession(A, 'nope', 'x', '/code/app'), /no account "nope"/);
  await assert.rejects(w.sessions.copySession(A, 'work', ' \n ', '/code/app'), /Give the copy a name/);
  // Claude Code fails halfway: its partial file and folder go to the Trash, and its own error is shown.
  w.copies.fork = (args) => {
    const id = args[args.indexOf('--session-id') + 1] ?? '';
    fs.writeFileSync(path.join(dir, `${id}.jsonl`), '{"type":"us');
    fs.mkdirSync(path.join(dir, id));
    const e = Object.assign(
      new Error('Command failed: /x/claude -p /rename x\nError: No conversation found'),
      {
        code: 1,
      },
    );
    return Promise.reject(e);
  };
  await assert.rejects(
    w.sessions.copySession(A, 'work', 'x', '/code/app'),
    /couldn’t copy the session: Error: No conversation found\.$/,
  );
  assert.equal(fs.existsSync(path.join(dir, `${COPY}.jsonl`)), false);
  assert.deepEqual(w.trash.trashed, [path.join(dir, `${COPY}.jsonl`), path.join(dir, COPY)]);
  assert.equal(w.assignments.get(COPY), undefined, 'its account, given before the run, is let go');
  assert.match(
    w.log.lines.join('\n'),
    /copying session \S+ to work failed: Command failed: [^\n]*\nError: No conversation found/,
    'all of it logged, every line of Claude Code’s error',
  );
  // Stopped after the time allowed.
  w.copies.fork = () => Promise.reject(Object.assign(new Error('Command failed'), { killed: true }));
  await assert.rejects(w.sessions.copySession(A, 'work', 'x', '/code/app'), /took too long/);
  // It ran but wrote the original's ID: not a copy, so it's refused and trashed.
  w.copies.ids = [COPY];
  w.copies.fork = () => {
    fs.writeFileSync(path.join(dir, `${COPY}.jsonl`), line({ type: 'user', sessionId: A }));
    return Promise.resolve('');
  };
  await assert.rejects(
    w.sessions.copySession(A, 'work', 'x', '/code/app'),
    /didn’t make the copy \(the copy still carries the original’s session ID\)/,
  );
  assert.equal(fs.existsSync(path.join(dir, `${COPY}.jsonl`)), false);
  // No CLI at all.
  const bare = world({ noCli: true });
  bare.talk(A);
  await assert.rejects(bare.sessions.copySession(A, 'work', 'x', '/code/app'), /CLI wasn’t found/);
});

test('copy: for a folder opened through a symlink, the copy is moved next to the original', async () => {
  const w = world();
  const base = tempDir();
  const realFolder = path.join(base, 'real-app');
  const link = path.join(base, 'linked-app');
  fs.mkdirSync(realFolder);
  fs.symlinkSync(realFolder, link);
  w.talk(A, link); // listed, and found by Claude Code, under the path the window opened
  const home = projectDir(w.claude, link);
  const out = await w.sessions.copySession(A, 'work', 'Linked', link);
  assert.ok(fs.existsSync(path.join(home, `${out.id}.jsonl`)), 'next to the original');
  assert.ok(fs.existsSync(path.join(home, out.id)), 'with its folder');
  const written = projectDir(w.claude, fs.realpathSync(realFolder));
  assert.notEqual(written, home);
  assert.equal(
    fs.existsSync(path.join(written, `${out.id}.jsonl`)),
    false,
    'nothing left where it was written',
  );
  assert.match(w.log.lines.join('\n'), new RegExp(`moved the copy ${out.id} next to its original`));
  assert.equal(w.assignments.get(out.id)?.source, 'copied');
});

test('folderOfSession: the window’s folder whose project folder holds the session', () => {
  const claude = tempDir();
  fs.mkdirSync(projectDir(claude, '/code/b'), { recursive: true });
  fs.writeFileSync(path.join(projectDir(claude, '/code/b'), `${A}.jsonl`), '');
  assert.equal(folderOfSession(claude, ['/code/a', '/code/b'], A), '/code/b');
  assert.equal(folderOfSession(claude, ['/code/a'], A), undefined);
  assert.equal(folderOfSession(claude, [], A), undefined);
});

test('copy: if /rename didn’t name it, Many Hats does; copies run one at a time', async () => {
  const w = world();
  const dir = projectDir(w.claude, '/code/app');
  w.talk(A);
  // A Claude Code whose /rename wrote no title: the copy is still good, and gets its name.
  w.copies.fork = (args) => {
    const id = args[args.indexOf('--session-id') + 1] ?? '';
    fs.writeFileSync(path.join(dir, `${id}.jsonl`), line({ type: 'user', sessionId: id }));
    return Promise.resolve('');
  };
  await w.sessions.copySession(A, 'work', 'Named after', '/code/app');
  assert.match(fs.readFileSync(path.join(dir, `${COPY}.jsonl`), 'utf8'), /"customTitle":"Named after"/);
  // Two at once: the second starts when the first is done.
  const order: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const real = fakeFork(w.claude);
  w.copies.fork = async (args, cwd) => {
    const id = args[args.indexOf('--session-id') + 1] ?? '';
    order.push(`start ${id}`);
    if (id === COPY2) await gate;
    const out = await real(args, cwd);
    order.push(`end ${id}`);
    return out;
  };
  w.copies.ids = [COPY2, COPY3];
  const first = w.sessions.copySession(A, 'work', 'One', '/code/app');
  const second = w.sessions.copySession(A, 'work', 'Two', '/code/app');
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(order, [`start ${COPY2}`], 'the second waits for the first');
  release();
  await Promise.all([first, second]);
  assert.deepEqual(order, [`start ${COPY2}`, `end ${COPY2}`, `start ${COPY3}`, `end ${COPY3}`]);
});

const OTHER_LOGIN = 'bbbbbbbb-0000-4000-8000-000000000001';
const WORK_LOGIN = 'cccccccc-0000-4000-8000-000000000002';
const ORG = 'dddddddd-0000-4000-8000-000000000003';
const WORK: Login = { account: 'work', accountUuid: WORK_LOGIN, orgUuid: ORG };
const E = '77777777-7777-4777-8777-777777777777';
const F = '88888888-8888-4888-8888-888888888888';

/** A saved conversation that belongs to a login: its owner record, a prompt and the model's replies. */
function owned(w: ReturnType<typeof world>, id: string, title: string, owner = OTHER_LOGIN): string {
  const dir = projectDir(w.claude, '/code/app');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  const said = { type: 'assistant', message: { model: 'claude-x', role: 'assistant', content: 'ok' } };
  fs.writeFileSync(
    file,
    [
      { type: 'session-owner', accountUuid: owner, organizationUuid: ORG, via: 'login' },
      { type: 'user', message: { role: 'user', content: 'hi' } },
      said,
      said,
      { type: 'assistant', message: { model: '<synthetic>', content: [] }, apiError: 'stored_login_refused' },
      { type: 'ai-title', aiTitle: title },
    ]
      .map((r) => line({ ...r, sessionId: id }))
      .join(''),
  );
  return file;
}

test('move as a copy: copied to the account under its own name, then the original’s conversation goes to the Trash and its other files stay', async () => {
  const w = world();
  const long = `${'Plan the launch '.repeat(8)}and the rest`;
  const original = owned(w, A, long);
  const dir = path.dirname(original);
  fs.mkdirSync(path.join(dir, A, 'tool-results'), { recursive: true });
  fs.writeFileSync(path.join(dir, A, 'tool-results', 'big.txt'), 'output');
  fs.mkdirSync(path.join(w.claude, 'file-history', A), { recursive: true });
  w.sessions.setArchived(A, true);
  w.assignments.set(A, 'default', 'observed');
  w.copies.fork = fakeFork(w.claude, WORK_LOGIN);

  const out = await w.sessions.replaceSession(A, 'work', '/code/app', WORK);
  assert.deepEqual(out, { id: COPY, name: copyName(long), signedIn: true, compacted: false });
  assert.equal(w.copyRuns[0]?.args[1], `/rename ${copyName(long)}`, 'its own name, without "(copy)"');
  assert.equal(w.copyRuns[0]?.env?.CLAUDE_CONFIG_DIR, w.store.dir('work'), 'made on the account');
  assert.deepEqual(w.trash.trashed, [original], 'only its conversation');
  assert.deepEqual(
    [...w.moved.read().values()],
    [{ from: A, to: COPY, account: 'work', at: w.clock.now }],
    'recorded for scripts that keep its ID',
  );
  assert.ok(fs.existsSync(path.join(dir, A, 'tool-results', 'big.txt')), 'the copy still points at it');
  assert.ok(fs.existsSync(path.join(w.claude, 'file-history', A)), 'the copy may rewind with it');
  assert.ok(fs.existsSync(path.join(dir, `${COPY}.jsonl`)));
  assert.equal(w.assignments.get(A), undefined);
  assert.equal(w.assignments.accountOf(COPY), 'work');
  assert.equal(w.archive.has(COPY), true, 'archived, as the original was');
  assert.equal(w.archive.has(A), false);
  assert.match(w.log.lines.join('\n'), new RegExp(`session ${A} moved to work as the copy ${COPY}`));
});

test('move as a copy: a session named as a fork is copied without the " (fork)" Claude added to it', async () => {
  const w = world();
  owned(w, A, 'Fix the bug (fork) (fork)');
  w.copies.fork = fakeFork(w.claude, WORK_LOGIN);

  const out = await w.sessions.replaceSession(A, 'work', '/code/app', WORK);
  assert.equal(out.name, 'Fix the bug');
  assert.equal(w.copyRuns[0]?.args[1], '/rename Fix the bug');

  const v = world();
  const long = `${'🎬'.repeat(57)} (fork)`;
  owned(v, A, long);
  v.copies.fork = fakeFork(v.claude, WORK_LOGIN);
  const moved = await v.sessions.replaceSession(A, 'work', '/code/app', WORK);
  assert.equal(moved.name, '🎬'.repeat(57), 'from the whole name, not the shortened one the sidebar shows');
});

test('move as a copy: never while open; the copy is thrown away if the original is opened meanwhile or the copy lacks replies; a Trash that fails keeps both', async () => {
  const w = world();
  const original = owned(w, A, 'Work');
  const copyOf = (id: string): string => path.join(path.dirname(original), `${id}.jsonl`);
  w.live(401, A, undefined);
  await assert.rejects(w.sessions.replaceSession(A, 'work', '/code/app', WORK), /open/);
  assert.equal(w.copyRuns.length, 0, 'nothing was copied');
  fs.rmSync(path.join(w.claude, 'sessions', '401.json'));

  const real = fakeFork(w.claude, WORK_LOGIN);
  w.copies.fork = (args, cwd) => {
    w.live(402, A, undefined); // opened while Claude Code copies it
    return real(args, cwd);
  };
  await assert.rejects(
    w.sessions.replaceSession(A, 'work', '/code/app', WORK),
    /That session is open.*Nothing changed/,
  );
  assert.ok(fs.existsSync(original));
  assert.equal(fs.existsSync(copyOf(COPY)), false, 'the copy went to the Trash');
  assert.equal(w.assignments.get(COPY), undefined);
  fs.rmSync(path.join(w.claude, 'sessions', '402.json'));

  w.copies.fork = async (args, cwd) => {
    const said = await real(args, cwd);
    const file = copyOf(args[args.indexOf('--session-id') + 1] ?? '');
    const kept = fs.readFileSync(file, 'utf8').split('\n');
    fs.writeFileSync(file, kept.filter((l) => !l.includes('claude-x')).join('\n'));
    return said;
  };
  await assert.rejects(
    w.sessions.replaceSession(A, 'work', '/code/app', WORK),
    /copy is missing messages.*\(0 of 2 replies, 1 of 1 user lines\).*Nothing changed/,
  );
  assert.ok(fs.existsSync(original));
  assert.equal(fs.existsSync(copyOf(COPY2)), false);

  // The copy must belong to the account's login, or it would be refused just the same.
  w.copies.ids = [COPY3, F];
  w.copies.fork = fakeFork(w.claude);
  await assert.rejects(
    w.sessions.replaceSession(A, 'work', '/code/app', WORK),
    /^UserError: Claude Code made the copy for a login that isn’t signed in here, not "me@work\.example", so Claude Code could refuse it there\. Nothing changed\.$/,
  );
  assert.ok(fs.existsSync(original));
  assert.equal(fs.existsSync(copyOf(COPY3)), false);
  w.copies.ids = [COPY3, F];
  w.copies.fork = async (args, cwd) => {
    const said = await real(args, cwd);
    const file = copyOf(args[args.indexOf('--session-id') + 1] ?? '');
    const kept = fs.readFileSync(file, 'utf8').split('\n');
    fs.writeFileSync(file, kept.filter((l) => !l.includes('session-owner')).join('\n'));
    return said;
  };
  await assert.rejects(
    w.sessions.replaceSession(A, 'work', '/code/app', WORK),
    /^UserError: Claude Code didn’t record a login as the copy’s owner\. Sign in to "me@work\.example" again, then move the session again\. Nothing changed\.$/,
    'no owner at all is no better',
  );

  // Written to meanwhile, by a tab no registry here shows: a reply the copy doesn't have.
  w.copies.fork = async (args, cwd) => {
    const said = await real(args, cwd);
    fs.appendFileSync(
      original,
      line({
        type: 'assistant',
        message: { model: 'claude-x', role: 'assistant', content: 'more' },
        sessionId: A,
      }),
    );
    return said;
  };
  await assert.rejects(
    w.sessions.replaceSession(A, 'work', '/code/app', WORK),
    /changed while it was being copied.*Nothing changed/,
  );
  assert.ok(fs.existsSync(original));

  w.copies.ids = [E];
  w.copies.fork = real;
  w.trash.trash = () => Promise.reject(new Error('the Trash is full'));
  const out = await w.sessions.replaceSession(A, 'work', '/code/app', WORK);
  assert.equal(out.kept, 'the Trash is full');
  assert.ok(fs.existsSync(original), 'still there, and the outcome says so');
  assert.equal(w.moved.read().size, 0, 'no move undone, or that left both, is recorded');
  assert.equal(w.assignments.accountOf(out.id), 'work');
  await assert.rejects(w.sessions.replaceSession(B, 'work', '/code/app', WORK), /isn’t saved/);
});

test('move as a copy: open on another account, or open sessions can’t be read: never; a compacted one needs the compaction in the copy, and says so', async () => {
  const w = world();
  const original = owned(w, A, 'Work');
  w.copies.fork = fakeFork(w.claude, WORK_LOGIN);
  // Open on an account whose sessions folder is its own.
  const theirs = path.join(w.store.dir('work'), 'sessions');
  if (fs.lstatSync(theirs, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(theirs);
  fs.mkdirSync(theirs, { recursive: true });
  assert.notEqual(fs.realpathSync(theirs), fs.realpathSync(path.join(w.claude, 'sessions')));
  w.alive.add(403);
  fs.writeFileSync(
    path.join(theirs, '403.json'),
    JSON.stringify({ pid: 403, sessionId: A, cwd: '/code/app' }),
  );
  await assert.rejects(w.sessions.replaceSession(A, 'work', '/code/app', WORK), /That session is open/);
  fs.rmSync(path.join(theirs, '403.json'));
  // A record of an open session that can't be read might be this one.
  w.alive.add(404);
  fs.writeFileSync(path.join(theirs, '404.json'), '{"pid":404,"session');
  await assert.rejects(
    w.sessions.replaceSession(A, 'work', '/code/app', WORK),
    /can’t tell whether that session is open/,
  );
  fs.rmSync(path.join(theirs, '404.json'));
  for (let i = 0; i < 10; i++) w.compat.observe('liveSessions', 0, 1, 'unreadable');
  await assert.rejects(
    w.sessions.replaceSession(A, 'work', '/code/app', WORK),
    /can’t tell whether that session is open/,
  );
  assert.equal(w.copyRuns.length, 0);
  w.compat.observe('liveSessions', 1, 0);

  const boundary = line({ type: 'system', subtype: 'compact_boundary', sessionId: A });
  const said = line({
    type: 'assistant',
    message: { model: 'claude-x', role: 'assistant', content: 'ok' },
    sessionId: A,
  });
  fs.appendFileSync(original, boundary + said);
  const real = fakeFork(w.claude, WORK_LOGIN);
  w.copies.fork = async (args, cwd) => {
    const r = await real(args, cwd);
    const file = path.join(path.dirname(original), `${args[args.indexOf('--session-id') + 1] ?? ''}.jsonl`);
    const all = fs.readFileSync(file, 'utf8').split('\n');
    fs.writeFileSync(file, all.filter((l) => !l.includes('compact_boundary')).join('\n'));
    return r;
  };
  await assert.rejects(
    w.sessions.replaceSession(A, 'work', '/code/app', WORK),
    /copy doesn’t start at the original’s last compaction/,
  );
  w.copies.fork = real;
  const out = await w.sessions.replaceSession(A, 'work', '/code/app', WORK);
  assert.equal(out.compacted, true);
  assert.equal(fs.existsSync(original), false);

  // No reply of the model's yet (only Claude Code's refusal): its prompt has to be in the copy.
  const dir = path.dirname(original);
  fs.writeFileSync(
    path.join(dir, `${B}.jsonl`),
    [
      { type: 'session-owner', accountUuid: OTHER_LOGIN, organizationUuid: ORG, via: 'login' },
      { type: 'user', message: { role: 'user', content: 'hi' } },
      { type: 'assistant', message: { model: '<synthetic>', content: [] }, apiError: 'stored_login_refused' },
    ]
      .map((r) => line({ ...r, sessionId: B }))
      .join(''),
  );
  w.copies.fork = (args) => {
    const id = args[args.indexOf('--session-id') + 1] ?? '';
    fs.writeFileSync(
      path.join(dir, `${id}.jsonl`),
      [
        { type: 'session-owner', accountUuid: WORK_LOGIN, organizationUuid: ORG, via: 'login' },
        { type: 'custom-title', customTitle: 'x' },
      ]
        .map((r) => line({ ...r, sessionId: id }))
        .join(''),
    );
    return Promise.resolve('');
  };
  await assert.rejects(
    w.sessions.replaceSession(B, 'work', '/code/app', WORK),
    /missing messages.*0 of 1 user lines/,
  );
  assert.ok(fs.existsSync(path.join(dir, `${B}.jsonl`)));
});

test('bulk move: assigned when a session belongs to the account’s login or none; otherwise a copy, open ones left as they are, and it can stop between copies', async () => {
  const w = world();
  w.copies.fork = fakeFork(w.claude, WORK_LOGIN);
  const dir = projectDir(w.claude, '/code/app');
  w.talk(A); // no owner yet
  owned(w, B, 'Theirs');
  owned(w, C, 'Open one');
  owned(w, E, 'Mine', WORK_LOGIN);
  const t = (id: string, title: string, running = false): BulkTarget => {
    const facts = new TranscriptReader().facts(path.join(dir, `${id}.jsonl`));
    return {
      id,
      title,
      folder: '/code/app',
      projectFolder: dir,
      running,
      owner: facts.owner,
      ownerOrg: facts.ownerOrg,
    };
  };
  const all = [t(A, 'No owner'), t(B, 'Theirs'), t(C, 'Open one', true), t(E, 'Mine')];
  assert.equal(copiesToMove(all, WORK), 1);
  const seen: string[] = [];
  const out = await moveMany(w.sessions, all, 'work', WORK, {
    before: (x, i) => seen.push(`${i}:${x.title}`),
  });
  assert.deepEqual(out, {
    moved: 2,
    here: [],
    elsewhere: [],
    copied: ['Theirs'],
    compacted: [],
    kept: [],
    open: ['Open one'],
    stopped: false,
    signedIn: true,
    failed: [],
  });
  assert.deepEqual(seen, ['0:Theirs'], 'told before each copy only');
  assert.equal(w.assignments.accountOf(A), 'work');
  assert.equal(w.assignments.accountOf(E), 'work');
  assert.equal(fs.existsSync(path.join(dir, `${B}.jsonl`)), false, 'its original went to the Trash');
  assert.equal(w.assignments.accountOf(COPY), 'work');
  assert.equal(w.assignments.get(C), undefined, 'the open one is untouched');

  const unsigned = await moveMany(w.sessions, [t(C, 'Open one')], 'work', undefined);
  assert.equal(unsigned.signedIn, false);
  assert.match(unsigned.failed[0]?.why ?? '', /sign in to "work" first/);

  owned(w, B, 'Again');
  let asked = 0;
  const stopped = await moveMany(w.sessions, [t(B, 'Again'), t(C, 'Open one')], 'work', WORK, {
    stop: () => asked++ > 0,
  });
  assert.deepEqual([stopped.copied, stopped.stopped], [['Again'], true], 'stopped before the second copy');
  assert.ok(fs.existsSync(path.join(dir, `${C}.jsonl`)));
});

test('rename, archive and delete (to the Trash, never while open)', async () => {
  const w = world();
  const dir = projectDir(w.claude, '/code/app');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${A}.jsonl`);
  fs.writeFileSync(file, line({ type: 'ai-title', aiTitle: 'Old', sessionId: A }));
  assert.equal(await w.sessions.rename(file, A, 'New'), 'New');
  assert.equal(w.sessions.setArchived(A, true), true);
  w.assignments.set(A, 'work', 'moved');
  fs.mkdirSync(path.join(w.claude, 'file-history', A), { recursive: true });
  assert.equal(await w.sessions.deleteSession(A, dir), 2);
  assert.equal(fs.existsSync(file), false);
  assert.equal(w.archive.has(A), false);
  assert.equal(w.assignments.get(A), undefined);
  w.live(process.pid, B, undefined);
  await assert.rejects(w.sessions.deleteSession(B, dir), /open/);
});

test('bulk: several sessions opened, archived, moved and deleted at once; open ones are kept from a delete; one failure doesn’t stop the rest', async () => {
  const w = world();
  const dir = projectDir(w.claude, '/code/app');
  for (const id of [A, B, C]) w.talk(id);
  const t = (id: string, title: string, running = false): BulkTarget => ({
    id,
    title,
    folder: '/code/app',
    projectFolder: dir,
    running,
  });
  // B is open in this window.
  w.platform.children = [401];
  w.live(401, B, undefined);
  await w.scanner.scan();
  const all = [t(A, 'a'), t(B, 'b', true), t(C, 'c')];

  assert.equal(archiveMany(w.sessions, all, true), 3);
  assert.equal(archiveMany(w.sessions, all, true), 0, 'already archived: nothing changes');
  assert.equal(archiveMany(w.sessions, [t(C, 'c')], false), 1);

  assert.deepEqual(await openMany(w.sessions, all), { opened: 3, elsewhere: [], failed: [] });
  assert.deepEqual(w.tabs.opened, [A, B, C], 'one after another, in the order given');

  assert.deepEqual(await moveMany(w.sessions, all, 'work', undefined), {
    moved: 3,
    here: ['b'],
    elsewhere: [],
    copied: [],
    compacted: [],
    kept: [],
    open: [],
    stopped: false,
    signedIn: true,
    failed: [],
  });
  for (const id of [A, B, C]) assert.equal(w.assignments.accountOf(id), 'work');
  const nowhere = await moveMany(w.sessions, all, 'nope', undefined);
  assert.equal(nowhere.moved, 0);
  assert.deepEqual(
    nowhere.failed.map((f) => f.title),
    ['a', 'b', 'c'],
    'each failure is reported, and none stops the next',
  );
  assert.match(nowhere.failed[0]?.why ?? '', /no account "nope"/);

  // B is listed as closed here, but it's open: Many Hats still won't delete it.
  const out = await deleteMany(w.sessions, [t(A, 'a'), t(B, 'b'), t(C, 'c', true)]);
  assert.deepEqual(out.deleted, ['a']);
  assert.deepEqual(out.open, ['c'], 'open: kept, never tried');
  assert.deepEqual(
    out.failed.map((f) => f.title),
    ['b'],
  );
  assert.equal(fs.existsSync(path.join(dir, `${A}.jsonl`)), false, 'to the Trash');
  assert.equal(fs.existsSync(path.join(dir, `${C}.jsonl`)), true);
});

test('bulk copy: each named after its original, one at a time, and it can stop between them', async () => {
  const w = world();
  w.talk(A);
  w.talk(B);
  const dir = projectDir(w.claude, '/code/app');
  const t = (id: string, title: string): BulkTarget => ({
    id,
    title,
    folder: '/code/app',
    projectFolder: dir,
    running: false,
  });
  const seen: string[] = [];
  const out = await copyMany(w.sessions, [t(A, 'Fix the bug'), t(B, 'Spike')], 'work', {
    before: (x, i) => seen.push(`${i}:${x.title}`),
  });
  assert.deepEqual(seen, ['0:Fix the bug', '1:Spike']);
  assert.deepEqual(
    out.copies.map((c) => c.name),
    ['Fix the bug (copy)', 'Spike (copy)'],
  );
  assert.equal(out.stopped, false);
  assert.equal(w.copyRuns.length, 2);
  for (const c of out.copies) assert.equal(w.assignments.accountOf(c.id), 'work');

  let asked = 0;
  const stopped = await copyMany(w.sessions, [t(A, 'One'), t(B, 'Two')], 'work', { stop: () => asked++ > 0 });
  assert.equal(stopped.copies.length, 1, 'stopped before the second');
  assert.equal(stopped.stopped, true);
  const missing = await copyMany(w.sessions, [t(C, 'Never saved'), t(A, 'Saved')], 'work');
  assert.deepEqual(
    missing.failed.map((f) => f.title),
    ['Never saved'],
  );
  assert.equal(missing.copies.length, 1, 'and the next one is still copied');
});

test('accounts: create links and remembers the email; sign-in runs claude auth login for exactly that folder', () => {
  const w = world();
  const made = w.accounts.create('client-a', 'me@client.example');
  assert.equal(w.store.exists('client-a'), true);
  assert.ok(made.report.linked.includes('CLAUDE.md'));
  assert.equal(w.store.expectedEmail('client-a'), 'me@client.example');
  const t = w.accounts.signInTerminal('client-a');
  assert.equal(t.shellPath, '/usr/bin/env');
  assert.deepEqual(t.shellArgs.slice(-6), [
    `CLAUDE_CONFIG_DIR=${w.store.dir('client-a')}`,
    '/x/claude',
    'auth',
    'login',
    '--email',
    'me@client.example',
  ]);
  for (const v of LOGIN_OVERRIDE_VARS)
    assert.ok(t.shellArgs.join(' ').includes(`-u ${v}`), `${v} is unset first`);
  const main = w.accounts.signInTerminal(undefined);
  assert.ok(
    main.shellArgs.includes('-u') && main.shellArgs.includes('CLAUDE_CONFIG_DIR'),
    'the default login: CLAUDE_CONFIG_DIR unset',
  );
  assert.equal(main.email, 'me@example.com');
  w.accounts.dispose();
});

test('accounts: remove signs out, trashes only its own files, and forgets it everywhere', async () => {
  const w = world();
  w.assignments.set(A, 'work', 'moved');
  w.talk(A);
  w.assignments.set(B, 'work', 'observed'); // a tab that was never used: not a conversation
  w.picks.set('/code/other', 'work');
  w.accounts.startWatching();
  assert.deepEqual(w.accounts.removalImpact('work'), { conversations: 1, windows: 1 });
  assert.deepEqual(w.accounts.removalImpact('default'), { conversations: 0, windows: 0 });
  const dir = w.store.dir('work');
  const out = await w.accounts.remove('work');
  assert.deepEqual(out, { conversations: 1, windowsReset: 1 });
  assert.equal(w.assignments.get(B), undefined, 'every record of it goes');
  assert.match(
    w.log.lines.join('\n'),
    /removed account work; 1 conversation\(s\) no longer belong to it, 1 window\(s\)/,
  );
  assert.equal(w.store.exists('work'), false);
  assert.deepEqual(w.trash.trashed, [dir]);
  const trashed = fs.readdirSync(path.join(w.home, '.Trash', '0-work'));
  assert.deepEqual(trashed.sort(), ['.claude.json'], 'the links to ~/.claude were removed first');
  assert.ok(fs.existsSync(path.join(w.claude, 'CLAUDE.md')), 'shared data untouched');
  const logout = w.runs.find((r) => r.args.join(' ') === 'auth logout');
  assert.equal(logout?.env?.CLAUDE_CONFIG_DIR, dir);
  assert.equal(
    logout?.env?.CLAUDE_CODE_OAUTH_TOKEN,
    undefined,
    'a leaked token can’t sign out the wrong login',
  );
  assert.deepEqual(w.platform.deletedLogins, [dir]);
  await assert.rejects(w.accounts.remove('work'), /no account/);
  assert.equal(await w.accounts.usersOf('missing'), 0);
  w.accounts.dispose();
});

test('cli: a binary is found where Claude Code and installers put it; environments never carry a token', () => {
  const home = tempDir();
  assert.equal(findClaudeBinary(home), undefined);
  const local = path.join(home, '.local', 'bin', 'claude');
  fs.mkdirSync(path.dirname(local), { recursive: true });
  fs.writeFileSync(local, '#!/bin/sh\n', { mode: 0o755 });
  assert.equal(findClaudeBinary(home), local);
  const ext = path.join(home, 'ext');
  const bundled = path.join(ext, 'resources', 'native-binary', 'claude');
  fs.mkdirSync(path.dirname(bundled), { recursive: true });
  fs.writeFileSync(bundled, '#!/bin/sh\n', { mode: 0o755 });
  assert.equal(findClaudeBinary(home, ext), bundled, 'the one bundled with Claude Code first');
  const env = cliEnv({ A: '1', CLAUDE_CODE_OAUTH_TOKEN: 't', CLAUDE_CONFIG_DIR: '/old' }, undefined);
  assert.deepEqual(env, { A: '1' });
  assert.deepEqual(cliEnvArgs('/c', '/d', ['x']).slice(-3), ['CLAUDE_CONFIG_DIR=/d', '/c', 'x']);
});

test('sidebar state: accounts with usage, sessions by account, notices', async () => {
  const w = world();
  const folder = '/code/app';
  const dir = projectDir(w.claude, folder);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `${A}.jsonl`),
    line({ type: 'ai-title', aiTitle: 'Running on work', sessionId: A }),
  );
  fs.writeFileSync(
    path.join(dir, `${B}.jsonl`),
    line({ type: 'ai-title', aiTitle: 'Closed, moved to work', sessionId: B }),
  );
  fs.writeFileSync(
    path.join(dir, `${C}.jsonl`),
    line({ type: 'ai-title', aiTitle: 'Never seen', sessionId: C }),
  );
  w.live(process.pid, A, w.store.dir('work'), 'busy');
  w.assignments.set(B, 'work', 'moved');
  w.archive.set(C, true);
  w.platform.children = [process.pid];
  await w.scanner.scan();
  // Usage: work's refresh failed; the default's is under way.
  let release = (): void => undefined;
  const usage = new UsageRefresher({
    layout: w.store.layout,
    store: w.store,
    run: (_file, _args, options) =>
      options?.env?.CLAUDE_CONFIG_DIR
        ? Promise.reject(Object.assign(new Error('Command failed'), { code: 1 }))
        : new Promise<string>((resolve) => (release = () => resolve(''))),
    claudeBinary: () => '/fake/claude',
    env: {},
    log: w.log,
    onChange: () => undefined,
  });
  await usage.refresh('work');
  const underWay = usage.refresh('default');
  const app = {
    usage,
    store: w.store,
    assignments: w.assignments,
    archive: w.archive,
    scanner: w.scanner,
    platform: w.platform,
    compat: w.compat,
    transcripts: new TranscriptReader(),
    refusals: new Refusals(),
    log: w.log,
    pick: w.pick,
  } as unknown as App;
  const { state, known } = await buildSidebarState(
    app,
    [folder],
    [
      {
        id: 'launcher',
        level: 'error',
        title: 'The Many Hats launcher is missing.',
        repair: () => Promise.resolve(),
      },
    ],
  );
  assert.deepEqual(
    state.accounts.map((a) => [a.name, a.email, a.openHere]),
    [
      ['default', 'me@example.com', 0],
      ['work', 'me@work.example', 1],
    ],
  );
  const byId = Object.fromEntries(state.sessions.map((s) => [s.id, s]));
  assert.deepEqual([byId[A]?.account, byId[A]?.running], ['work', { status: 'busy', here: true }]);
  assert.equal(byId[B]?.account, 'work');
  assert.equal(byId[C]?.account, null);
  assert.equal(byId[C]?.archived, true);
  assert.equal(known.get(A)?.running, true);
  assert.deepEqual(state.notices, [
    {
      id: 'launcher',
      level: 'error',
      text: 'The Many Hats launcher is missing.',
      action: { label: 'Repair', command: 'manyHats.repair' },
    },
  ]);
  assert.equal(state.pick, 'default');
  assert.deepEqual(state.folders, ['app']);
  const [mine, work] = state.accounts;
  assert.equal(mine?.usageRefreshing, true);
  assert.equal(work?.usageRefreshing, undefined);
  assert.equal(work?.usageError, 'Claude Code’s CLI failed (exit code 1).');
  release();
  await underWay;
});

test('sidebar state: a session Claude Code refused on its account now gets a notice to move it back', async () => {
  const w = world();
  const folder = '/code/app';
  const dir = projectDir(w.claude, folder);
  fs.mkdirSync(dir, { recursive: true });
  const WORK = 'bbbbbbbb-0000-4000-8000-000000000002';
  fs.writeFileSync(
    w.store.configFile('work'),
    JSON.stringify({ oauthAccount: { emailAddress: 'me@work.example', accountUuid: WORK } }),
  );
  const DEFAULT = 'aaaaaaaa-0000-4000-8000-000000000001'; // the default login's, in lower case
  const refused = (id: string, title: string, owner: string): string =>
    [
      line({ type: 'session-owner', accountUuid: owner, via: 'login', sessionId: id }),
      line({ type: 'ai-title', aiTitle: title, sessionId: id }),
      line({
        isSidechain: false,
        type: 'assistant',
        timestamp: '2026-12-18T23:36:19.670Z',
        message: {
          model: '<synthetic>',
          role: 'assistant',
          content: [{ type: 'text', text: 'Nothing was sent' }],
        },
        apiError: 'stored_login_refused',
        apiErrorParams: { refusal: 'session_owner_profile' },
        isApiErrorMessage: true,
        sessionId: id,
      }),
    ].join('');
  fs.writeFileSync(path.join(dir, `${A}.jsonl`), refused(A, 'Began on default, moved to work', DEFAULT));
  fs.writeFileSync(path.join(dir, `${B}.jsonl`), refused(B, 'Refused on its own account', WORK));
  fs.writeFileSync(path.join(dir, `${C}.jsonl`), refused(C, 'Already moved back', DEFAULT));
  fs.writeFileSync(
    path.join(dir, `${D}.jsonl`),
    refused(D, 'Began on a stranger', 'ffffffff-0000-4000-8000-000000000009'),
  );
  const t0 = Date.now() / 1000;
  [A, B, C, D].forEach((id, i) => fs.utimesSync(path.join(dir, `${id}.jsonl`), t0 - i, t0 - i)); // A newest
  w.assignments.set(A, 'work', 'moved');
  w.assignments.set(B, 'work', 'moved');
  w.assignments.set(C, 'default', 'moved');
  w.assignments.set(D, 'work', 'moved');
  const E = '55555555-5555-4555-8555-555555555555';
  fs.writeFileSync(path.join(dir, `${E}.jsonl`), refused(E, 'Archived', DEFAULT));
  w.assignments.set(E, 'work', 'moved');
  w.archive.set(E, true);
  const refusals = new Refusals();
  const app = {
    usage: { isRefreshing: () => false, lastError: () => undefined },
    store: w.store,
    assignments: w.assignments,
    archive: w.archive,
    scanner: w.scanner,
    platform: w.platform,
    compat: w.compat,
    transcripts: new TranscriptReader(),
    refusals,
    log: w.log,
    pick: w.pick,
  } as unknown as App;
  // The checks passed in carry what the last build found; this build's findings replace them.
  const stale = { id: `refused-${C}`, level: 'error' as const, title: 'stale' };
  const { state } = await buildSidebarState(app, [folder], [stale]);
  assert.deepEqual(state.notices, [
    {
      id: `refused-${A}`,
      level: 'error',
      text: 'Claude Code won’t continue “Began on default, moved to work” on work. It began on default.',
      action: { label: 'Move Back', command: 'manyHats.moveBack', session: A },
    },
    {
      id: `refused-${D}`,
      level: 'error',
      text: 'Claude Code won’t continue “Began on a stranger” on work.',
    },
  ]);
  assert.deepEqual(
    refusals.list().map((r) => [r.id, r.on, r.owner]),
    [
      [A, 'work', 'default'],
      [D, 'work', undefined],
    ],
  );
});

test('move as a copy: a copy Claude Code made for the wrong login is kept for a report, with what went with it', async () => {
  const w = world({ keepFailedCopies: true });
  fs.writeFileSync(
    w.store.configFile(undefined),
    JSON.stringify({
      oauthAccount: { emailAddress: 'me@home.example', accountUuid: OTHER_LOGIN, organizationUuid: ORG },
    }),
  );
  const original = owned(w, A, 'Auto pipeline');
  const dir = path.dirname(original);
  // Another session open now under the same name, as Claude Code's records show it.
  w.alive.add(480);
  fs.writeFileSync(
    path.join(w.claude, 'sessions', '480.json'),
    JSON.stringify({ pid: 480, sessionId: B, status: 'busy', cwd: '/code/app', name: 'Auto pipeline' }),
  );
  const real = fakeFork(w.claude, OTHER_LOGIN);
  w.copies.fork = async (args, cwd) => {
    await real(args, cwd);
    return 'Session renamed to: Auto pipeline-lucky-otter ("Auto pipeline" is held by another live session)\n';
  };
  await assert.rejects(
    w.sessions.replaceSession(A, 'work', '/code/app', WORK),
    /^UserError: Claude Code made the copy for "me@home\.example", not "me@work\.example", so Claude Code could refuse it there\. Nothing changed\. Many Hats kept that copy in ~\/\.many-hats\/failed-copies and logged what it held: please report this, with the log line that says “isn’t that login’s”\.$/,
  );
  assert.ok(fs.existsSync(original));
  const kept = path.join(w.layout.failedCopiesDir, COPY);
  assert.ok(fs.existsSync(path.join(kept, `${COPY}.jsonl`)), 'kept, out of Claude Code’s folders');
  assert.ok(fs.existsSync(path.join(kept, COPY)), 'with its folder');
  assert.equal(fs.existsSync(path.join(dir, `${COPY}.jsonl`)), false, 'so it isn’t listed');
  assert.equal(w.assignments.get(COPY), undefined);
  assert.deepEqual(w.moves.list(), []);
  assert.deepEqual(w.trash.trashed, []);
  assert.equal(w.moved.read().size, 0, 'a kept copy isn’t a move');
  const said = w.log.lines.join('\n');
  assert.match(
    said,
    new RegExp(
      `moving session ${A} to work: the copy ${COPY} isn’t that login’s: owner records: default, default; it starts: session-owner, user, assistant, assistant, assistant, ai-title, session-owner, custom-title; Remote Control records: 0; open now: pid 480, named like it, busy; Claude Code printed: "Session renamed to: <name>-lucky-otter \\("<name>" is held by another live session\\)"`,
    ),
  );
  assert.ok(!said.includes('Auto pipeline'), 'no session name in the log');

  // No owner at all: kept the same way, and signing in again is the advice.
  w.copies.ids = [COPY2];
  w.copies.fork = fakeFork(w.claude);
  const bare = owned(w, C, 'Bare', OTHER_LOGIN);
  fs.writeFileSync(
    bare,
    fs
      .readFileSync(bare, 'utf8')
      .split('\n')
      .filter((l) => !l.includes('session-owner'))
      .join('\n'),
  );
  await assert.rejects(
    w.sessions.replaceSession(C, 'work', '/code/app', WORK),
    /didn’t record a login as the copy’s owner\. Sign in to "me@work\.example" again, then move the session again\. Nothing changed\. Many Hats kept that copy/,
  );
  assert.ok(fs.existsSync(path.join(w.layout.failedCopiesDir, COPY2, `${COPY2}.jsonl`)));
  assert.match(
    w.log.lines.join('\n'),
    new RegExp(`the copy ${COPY2} isn’t that login’s: owner records: none;`),
  );

  // Only the newest two are kept.
  fs.utimesSync(path.join(w.layout.failedCopiesDir, COPY), 2000, 2000);
  fs.utimesSync(path.join(w.layout.failedCopiesDir, COPY2), 3000, 3000);
  for (let i = 0; i < 6; i++) {
    const old = path.join(w.layout.failedCopiesDir, `0000000${i}-0000-4000-8000-000000000000`);
    fs.mkdirSync(old, { recursive: true });
    fs.utimesSync(old, 1000 + i, 1000 + i);
  }
  w.copies.ids = [COPY3];
  w.copies.fork = real;
  const third = owned(w, D, 'Third');
  await assert.rejects(w.sessions.replaceSession(D, 'work', '/code/app', WORK), /kept that copy/);
  assert.ok(fs.existsSync(third));
  assert.deepEqual(fs.readdirSync(w.layout.failedCopiesDir).sort(), [COPY2, COPY3].sort());

  // A name longer than Claude Code takes is hidden as given to it, and whole.
  w.copies.ids = [E];
  const long = `Secret merger with Acme ${'x'.repeat(120)}`;
  owned(w, F, long);
  w.copies.fork = async (args, cwd) => {
    const said = await real(args, cwd);
    return `${said}(“${long}” is held by another live session)\n`;
  };
  await assert.rejects(w.sessions.replaceSession(F, 'work', '/code/app', WORK), /kept that copy/);
  const logged = w.log.lines.join('\n');
  assert.ok(!logged.includes('Secret merger'), 'neither the name nor the shortened one');
  assert.match(
    logged,
    /Claude Code printed: "Session renamed to: <name> \(“<name>” is held by another live session\)"/,
  );

  // An old kept copy that can't be removed doesn't fail the move or leave it in progress.
  const stuck = path.join(w.layout.failedCopiesDir, '00000009-0000-4000-8000-000000000000');
  fs.mkdirSync(path.join(stuck, 'inside'), { recursive: true });
  fs.utimesSync(stuck, 1000, 1000);
  fs.chmodSync(stuck, 0o500);
  try {
    w.copies.ids = ['a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1'];
    w.copies.fork = real;
    const fourth = 'b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2';
    owned(w, fourth, 'Fourth');
    await assert.rejects(w.sessions.replaceSession(fourth, 'work', '/code/app', WORK), /kept that copy/);
    assert.deepEqual(w.moves.list(), []);
    assert.match(w.log.lines.join('\n'), /couldn't remove an old kept copy/);
  } finally {
    fs.chmodSync(stuck, 0o700);
  }
});

test('transcriptShape: the whole of a large transcript, read in pieces, without its messages', () => {
  const dir = tempDir();
  const file = path.join(dir, 'big.jsonl');
  const records = [
    { type: 'progress', data: 'p'.repeat(3 << 20) }, // longer than a piece, and than a fact
    { type: 'system', subtype: 'compact_boundary' },
    { type: 'session-owner', accountUuid: OTHER_LOGIN.toUpperCase(), organizationUuid: ORG },
    { type: 'bridge-session', bridgeSessionId: 'b' },
    { type: 'user', message: { role: 'user', content: 'x'.repeat(2 << 20) } },
    { type: 'session-owner', accountUuid: WORK_LOGIN, organizationUuid: ORG },
  ];
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n'));
  assert.deepEqual(transcriptShape(file, 4), {
    head: ['progress', 'system/compact_boundary', 'session-owner', 'bridge-session'],
    owners: [OTHER_LOGIN, WORK_LOGIN],
    bridges: 1,
  });
});

test('ownerNearEnd: the latest owner from the end of a transcript, whole lines only; none there leaves it to a full read', () => {
  const dir = tempDir();
  const file = path.join(dir, 't.jsonl');
  const owner = (uuid: string, org?: string): string =>
    JSON.stringify({ type: 'session-owner', accountUuid: uuid, ...(org ? { organizationUuid: org } : {}) });
  fs.writeFileSync(
    file,
    [
      owner(OTHER_LOGIN, ORG),
      JSON.stringify({ type: 'user', message: { content: 'session-owner '.repeat(10) } }),
      owner(WORK_LOGIN.toUpperCase(), ORG.toUpperCase()),
      JSON.stringify({ type: 'assistant', message: { content: 'x'.repeat(5000) } }),
      '',
    ].join('\n'),
  );
  assert.deepEqual(ownerNearEnd(file), { owner: WORK_LOGIN, ownerOrg: ORG });
  assert.equal(
    ownerNearEnd(file, 4000),
    undefined,
    'not in the last 4,000 bytes, a part of a line not counted',
  );
  const facts = new TranscriptReader().facts(file);
  assert.deepEqual({ owner: facts.owner, ownerOrg: facts.ownerOrg }, { owner: WORK_LOGIN, ownerOrg: ORG });
  fs.appendFileSync(file, `${owner(OTHER_LOGIN)}\n`);
  assert.deepEqual(ownerNearEnd(file), { owner: OTHER_LOGIN }, 'one with no organization');
});

test('shownAccount: an account by its email, and by its name too when another has that email', () => {
  const w = world();
  assert.equal(shownAccount(w.store, 'work'), 'me@work.example');
  assert.equal(shownAccount(w.store, 'default'), 'me@example.com');
  assert.equal(shownAccount(w.store, 'gone'), 'gone', 'not signed in: its name');
  fs.writeFileSync(
    w.store.configFile(undefined),
    JSON.stringify({ oauthAccount: { emailAddress: 'me@work.example', accountUuid: OTHER_LOGIN } }),
  );
  assert.equal(shownAccount(w.store, 'work'), 'me@work.example (work)');
  assert.equal(shownAccount(w.store, 'default'), 'me@work.example (default)');
});

const G = '99999999-9999-4999-8999-999999999999';
const H = 'abababab-abab-4bab-8bab-abababababab';
const I = 'cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd';
const J = 'efefefef-efef-4fef-8fef-efefefefefef';
const K = '13131313-1313-4313-8313-131313131313';
const L = '14141414-1414-4414-8414-141414141414';

/** Sign "work" in to WORK's login. */
function signInWork(w: ReturnType<typeof world>): void {
  fs.writeFileSync(
    w.store.configFile('work'),
    JSON.stringify({
      oauthAccount: { emailAddress: 'me@work.example', accountUuid: WORK_LOGIN, organizationUuid: ORG },
    }),
  );
}

test('move as a copy: recorded while it goes; stopped, it’s undone before the original goes to the Trash; for scripts, a Trash that fails throws the copy away too', async () => {
  const w = world();
  const original = owned(w, A, 'Work');
  const real = fakeFork(w.claude, WORK_LOGIN);
  let during: MoveRecord[] = [];
  w.copies.fork = (args, cwd) => {
    during = w.moves.list();
    return real(args, cwd);
  };
  const stop = new AbortController();
  await w.sessions.replaceSession(A, 'work', '/code/app', WORK, { signal: stop.signal });
  assert.deepEqual(
    during.map((r) => [r.original, r.copy, r.account, r.folder, r.configDir, r.pid, r.pidStart, r.made]),
    [[A, COPY, 'work', '/code/app', w.store.dir('work'), process.pid, `pid ${process.pid}`, undefined]],
    'recorded before Claude Code makes the copy',
  );
  assert.equal(w.copyRuns[0]?.signal, stop.signal, 'stopping it stops Claude Code too');
  assert.deepEqual(w.moves.list(), [], 'cleared once done');
  assert.ok(!fs.existsSync(original));

  // Stopped while Claude Code copies it: the run fails, and the copy is thrown away.
  const v = world();
  const kept = owned(v, A, 'Work');
  const dir = path.dirname(kept);
  const halt = new AbortController();
  v.copies.fork = async (args, cwd) => {
    await fakeFork(v.claude, WORK_LOGIN)(args, cwd);
    halt.abort();
    throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
  };
  await assert.rejects(
    v.sessions.replaceSession(A, 'work', '/code/app', WORK, { signal: halt.signal }),
    /^UserError: Stopped while Claude Code was copying the session\. Nothing changed\.$/,
  );
  assert.ok(fs.existsSync(kept));
  assert.equal(fs.existsSync(path.join(dir, `${COPY}.jsonl`)), false);
  assert.equal(v.assignments.get(COPY), undefined);
  assert.deepEqual(v.moves.list(), []);

  // Stopped after Claude Code made the copy: undone before the original goes to the Trash.
  const after = new AbortController();
  v.copies.fork = async (args, cwd) => {
    const said = await fakeFork(v.claude, WORK_LOGIN)(args, cwd);
    after.abort();
    return said;
  };
  await assert.rejects(
    v.sessions.replaceSession(A, 'work', '/code/app', WORK, { signal: after.signal }),
    /Stopped before the original went to the Trash\. Nothing changed/,
  );
  assert.ok(fs.existsSync(kept));
  assert.equal(fs.existsSync(path.join(dir, `${COPY2}.jsonl`)), false);
  assert.deepEqual(v.trash.trashed, [
    path.join(dir, `${COPY}.jsonl`),
    path.join(dir, COPY),
    path.join(dir, `${COPY2}.jsonl`),
    path.join(dir, COPY2),
  ]);
  assert.deepEqual(v.moves.list(), []);

  // Stopped before it began: nothing is copied.
  const runs = v.copyRuns.length;
  await assert.rejects(
    v.sessions.replaceSession(A, 'work', '/code/app', WORK, { signal: AbortSignal.abort() }),
    /Stopped before the session was copied\. Nothing changed/,
  );
  assert.equal(v.copyRuns.length, runs);

  // A script can't ask which to delete: when the original can't go to the Trash, neither stays
  // twice. The copy is deleted when the Trash refuses it as well: it has nothing the original lacks.
  const u = world();
  const theirs = owned(u, A, 'Work');
  u.copies.fork = fakeFork(u.claude, WORK_LOGIN);
  u.trash.trash = () => Promise.reject(new Error('the Trash is full'));
  await assert.rejects(
    u.sessions.replaceSession(A, 'work', '/code/app', WORK, { undoIfKept: true }),
    /The original couldn’t go to the Trash \(the Trash is full\)\. Nothing changed/,
  );
  assert.ok(fs.existsSync(theirs));
  assert.equal(fs.existsSync(path.join(path.dirname(theirs), `${COPY}.jsonl`)), false);
  assert.equal(fs.existsSync(path.join(path.dirname(theirs), COPY)), false);
  assert.equal(u.assignments.get(COPY), undefined);
  assert.deepEqual(u.moves.list(), []);
  assert.match(u.log.lines.join('\n'), /couldn't go to the Trash: the Trash is full\nwarn so it was deleted/);

  // Neither the Trash nor a delete takes the copy: its record stays, to be cleared up later.
  const t = world();
  const stuck = owned(t, A, 'Work');
  const tdir = path.dirname(stuck);
  t.copies.fork = fakeFork(t.claude, WORK_LOGIN);
  t.trash.trash = () => (fs.chmodSync(tdir, 0o555), Promise.reject(new Error('the Trash is full')));
  try {
    await assert.rejects(
      t.sessions.replaceSession(A, 'work', '/code/app', WORK, { undoIfKept: true }),
      /The original couldn’t go to the Trash \(the Trash is full\)\. The original is as it was; its copy couldn’t be thrown away yet, and Many Hats will try again\./,
    );
  } finally {
    fs.chmodSync(tdir, 0o755);
  }
  assert.ok(fs.existsSync(stuck));
  assert.ok(fs.existsSync(path.join(tdir, `${COPY}.jsonl`)));
  assert.deepEqual(
    t.moves.list().map((r) => r.copy),
    [COPY],
  );
  assert.equal(t.assignments.accountOf(COPY), 'work', 'still its account until it’s gone');

  // The same when Claude Code's run fails and what it wrote can't be removed.
  const s2 = world();
  const kept2 = owned(s2, A, 'Work');
  const s2dir = path.dirname(kept2);
  s2.copies.fork = async (args, cwd) => {
    await fakeFork(s2.claude, WORK_LOGIN)(args, cwd);
    throw new Error('Command failed: claude -p\nboom');
  };
  s2.trash.trash = () => (fs.chmodSync(s2dir, 0o555), Promise.reject(new Error('the Trash is full')));
  try {
    await assert.rejects(
      s2.sessions.replaceSession(A, 'work', '/code/app', WORK),
      /^UserError: Claude Code couldn’t copy the session: boom\. What Claude Code had copied couldn’t be removed, so it may be listed\. The original is as it was, and Many Hats will try again to remove the copy\.$/,
    );
    fs.chmodSync(s2dir, 0o755);
    await assert.rejects(
      s2.sessions.copySession(A, 'work', 'Again', '/code/app'),
      /^UserError: Claude Code couldn’t copy the session: boom\. What Claude Code had copied couldn’t be removed, so it may be listed\.$/,
    );
  } finally {
    fs.chmodSync(s2dir, 0o755);
  }
  assert.deepEqual(
    s2.moves.list().map((r) => r.copy),
    [COPY],
  );

  // Waiting behind another copy: its time starts when Claude Code starts on it.
  const q = world();
  owned(q, A, 'Work');
  owned(q, B, 'Other');
  const forkQ = fakeFork(q.claude, WORK_LOGIN);
  const seen: number[] = [];
  q.copies.fork = async (args, cwd) => {
    const r = q.moves.list()[0];
    if (r) seen.push(r.startedAt);
    const said = await forkQ(args, cwd);
    q.clock.now += 5 * 60_000;
    return said;
  };
  const begun = q.clock.now;
  await Promise.all([
    q.sessions.copySession(B, 'work', 'Other', '/code/app'),
    q.sessions.replaceSession(A, 'work', '/code/app', WORK),
  ]);
  assert.equal(seen.at(-1), begun + 5 * 60_000);

  // Its record cleared up by another process while Claude Code copied: it doesn't go on.
  const x = world();
  const mine = owned(x, A, 'Work');
  x.copies.fork = async (args, cwd) => {
    const said = await fakeFork(x.claude, WORK_LOGIN)(args, cwd);
    x.moves.finish(COPY);
    return said;
  };
  await assert.rejects(
    x.sessions.replaceSession(A, 'work', '/code/app', WORK),
    /^UserError: Another process cleared up this move meanwhile\. Nothing changed\.$/,
  );
  assert.ok(fs.existsSync(mine));
  assert.equal(fs.existsSync(path.join(path.dirname(mine), `${COPY}.jsonl`)), false);
  assert.deepEqual(x.moves.list(), []);
});

test('move as a copy: refused while another process moves it, even one that started first and slept; one stopped partway is cleared up first, once its Claude Code run must be over', async () => {
  const w = world();
  const original = owned(w, A, 'Work');
  const dir = path.dirname(original);
  const earlier: MoveRecord = {
    original: A,
    copy: E,
    account: 'work',
    folder: '/code/app',
    configDir: w.store.dir('work'),
    pid: 777,
    startedAt: w.clock.now - 1000,
  };
  w.alive.add(777);
  w.moves.start(earlier);
  await assert.rejects(w.sessions.replaceSession(A, 'work', '/code/app', WORK), /already being moved/);

  // Its process was killed while Claude Code wrote the copy.
  w.alive.delete(777);
  fs.writeFileSync(path.join(dir, `${E}.jsonl`), 'half a copy');
  const then = earlier.startedAt / 1000 + 10;
  fs.utimesSync(path.join(dir, `${E}.jsonl`), then, then);
  w.assignments.set(E, 'work', 'copied');
  await assert.rejects(
    w.sessions.replaceSession(A, 'work', '/code/app', WORK),
    /stopped partway a few minutes ago/,
  );
  assert.equal(w.copyRuns.length, 0);
  assert.deepEqual(await w.sessions.recoverMoves(), [], 'too soon for housekeeping too');

  w.clock.now += RECOVER_AFTER_MS;
  w.copies.fork = fakeFork(w.claude, WORK_LOGIN);
  const out = await w.sessions.replaceSession(A, 'work', '/code/app', WORK);
  assert.equal(out.id, COPY);
  assert.equal(fs.existsSync(path.join(dir, `${E}.jsonl`)), false, 'the half copy went to the Trash');
  assert.equal(w.assignments.get(E), undefined);
  assert.deepEqual(w.moves.list(), []);

  // Its pid is alive, but that process started later: another process now.
  const v = world();
  owned(v, A, 'Work');
  v.alive.add(778);
  v.moves.start({ ...earlier, configDir: null, pid: 778, pidStart: 'an earlier process' });
  v.clock.now += RECOVER_AFTER_MS;
  v.copies.fork = fakeFork(v.claude, WORK_LOGIN);
  assert.equal((await v.sessions.replaceSession(A, 'work', '/code/app', WORK)).id, COPY);

  // The same process, hours later (the Mac slept): still moving it, however long ago it began.
  const u = world();
  owned(u, A, 'Work');
  u.alive.add(779);
  u.moves.start({ ...earlier, pid: 779, pidStart: 'pid 779', startedAt: u.clock.now - 2 * 3600e3 });
  await assert.rejects(u.sessions.replaceSession(A, 'work', '/code/app', WORK), /already being moved/);
  assert.deepEqual(await u.sessions.recoverMoves(), []);
  assert.equal(u.moves.list().length, 1);

  // Another process records its move of it just after this one looked: only one goes on.
  const t = world();
  owned(t, A, 'Work');
  t.alive.add(780);
  t.copies.ids = Object.assign([COPY], {
    shift(): string {
      t.moves.start({ ...earlier, copy: E, pid: 780, pidStart: 'pid 780' });
      return COPY;
    },
  });
  await assert.rejects(t.sessions.replaceSession(A, 'work', '/code/app', WORK), /already being moved/);
  assert.equal(t.copyRuns.length, 0);
  assert.deepEqual(
    t.moves.list().map((r) => r.copy),
    [E],
    'its own record is gone, the other’s stays',
  );
});

test('recover moves and the record for scripts: a move recorded then undone points back to its original; one whose copy is gone too isn’t recorded; one that couldn’t be recorded stays until it is', async () => {
  const w = world();
  const dir = projectDir(w.claude, '/code/app');
  const made = (id: string): { size: number; mtimeMs: number } => {
    fs.writeFileSync(path.join(dir, `${id}.jsonl`), 'copy\n');
    const st = fs.statSync(path.join(dir, `${id}.jsonl`));
    return { size: st.size, mtimeMs: st.mtimeMs };
  };
  const record = (original: string, copy: string, more: Partial<MoveRecord> = {}): void =>
    w.moves.start({
      original,
      copy,
      account: 'work',
      folder: '/code/app',
      configDir: null,
      pid: 999,
      startedAt: w.clock.now - RECOVER_AFTER_MS,
      ...more,
    });
  // Killed after its line was written; the original was put back from the Trash since.
  owned(w, A, 'Put back');
  record(A, E, { made: made(E) });
  w.moved.add({ from: A, to: E, account: 'work', at: 1 });
  // Killed after the Trash, and its copy is gone as well: nothing went anywhere to record.
  record(B, F, { made: { size: 5, mtimeMs: 1 } });
  const done = await w.sessions.recoverMoves();
  assert.deepEqual(
    done.map((d) => [d.original, d.outcome]),
    [
      [A, 'undone'],
      [B, 'left'],
    ],
  );
  assert.match(done[1]?.text ?? '', /both it and its copy .* are gone: left as it is/);
  assert.deepEqual(
    [...w.moved.read().values()].map((m) => [m.from, m.to]),
    [[A, A]],
    'A stands again, and B isn’t recorded',
  );

  // A move whose line couldn't be written keeps its record, so it's recorded later.
  const v = world();
  signInWork(v);
  owned(v, C, 'Full disk');
  v.copies.fork = fakeFork(v.claude, WORK_LOGIN);
  fs.mkdirSync(v.layout.movedLog, { recursive: true }); // can't be appended to
  const out = await v.sessions.replaceSession(C, 'work', '/code/app', WORK);
  assert.equal(out.id, COPY);
  const [left] = v.moves.list();
  assert.equal(left?.copy, COPY, 'its record stays');
  assert.match(v.log.lines.join('\n'), /couldn’t be recorded for scripts yet/);
  fs.rmdirSync(v.layout.movedLog);
  if (left) v.moves.start({ ...left, pid: 999 }); // its window closed since
  assert.deepEqual(
    (await v.sessions.recoverMoves()).map((d) => d.outcome),
    ['finished'],
  );
  assert.equal(v.moved.read().get(C)?.to, COPY);
  assert.deepEqual(v.moves.list(), []);
});

test('recover moves: one stopped before the original went to the Trash is undone, unless its copy was used; one stopped after is finished; running or recent ones wait', async () => {
  const w = world();
  const dir = projectDir(w.claude, '/code/app');
  const copy = (id: string, body = 'copy'): { size: number; mtimeMs: number } => {
    fs.writeFileSync(path.join(dir, `${id}.jsonl`), `${body}\n`);
    w.assignments.set(id, 'work', 'copied');
    const st = fs.statSync(path.join(dir, `${id}.jsonl`));
    return { size: st.size, mtimeMs: st.mtimeMs };
  };
  const record = (original: string, id: string, more: Partial<MoveRecord> = {}): void =>
    w.moves.start({
      original,
      copy: id,
      account: 'work',
      folder: '/code/app',
      configDir: null,
      pid: 999,
      startedAt: w.clock.now - RECOVER_AFTER_MS,
      ...more,
    });
  // Stopped before the Trash, copy as Claude Code made it: undone.
  owned(w, A, 'One');
  record(A, E, { made: copy(E) });
  // Stopped before the Trash, copy written to since: both stay.
  owned(w, B, 'Two');
  const made = copy(F);
  fs.appendFileSync(path.join(dir, `${F}.jsonl`), 'a new message\n');
  record(B, F, { made });
  // Stopped after the original went to the Trash: the records are finished.
  w.archive.set(C, true);
  w.assignments.set(C, 'default', 'observed');
  record(C, COPY3, { made: copy(COPY3) });
  // Stopped before the copy was made, and the original is gone anyway: left as it is.
  record(J, G);
  // Its copy is open: both stay.
  owned(w, H, 'Three');
  record(H, I, { made: copy(I) });
  w.live(450, I);
  // Still going, and stopped too recently: left alone.
  w.alive.add(451);
  owned(w, K, 'Four');
  record(K, COPY2, { pid: 451 });
  record(L, '12121212-1212-4212-8212-121212121212', { startedAt: w.clock.now - 1000 });

  const done = (await w.sessions.recoverMoves()).map((d) => d.text).join('\n');
  assert.equal(done.split('\n').length, 5);
  assert.match(done, new RegExp(`undid the move of session ${A}.*${E} went to the Trash`));
  assert.equal(fs.existsSync(path.join(dir, `${E}.jsonl`)), false);
  assert.equal(w.assignments.get(E), undefined);
  assert.ok(fs.existsSync(path.join(dir, `${A}.jsonl`)));
  assert.match(done, new RegExp(`${F} has been used since: both stay`));
  assert.ok(fs.existsSync(path.join(dir, `${F}.jsonl`)));
  assert.match(done, new RegExp(`finished the move of session ${C} to work as ${COPY3}`));
  assert.deepEqual(
    [...w.moved.read().values()].map((m) => [m.from, m.to]),
    [[C, COPY3]],
    'only the finished one is recorded',
  );
  assert.equal(w.archive.has(COPY3), true);
  assert.equal(w.archive.has(C), false);
  assert.equal(w.assignments.get(C), undefined);
  assert.equal(w.assignments.accountOf(COPY3), 'work');
  assert.match(done, new RegExp(`${J} to work stopped before its copy ${G} was made`));
  assert.match(done, new RegExp(`${I} has been used since: both stay`));
  assert.ok(fs.existsSync(path.join(dir, `${I}.jsonl`)));
  assert.deepEqual(
    w.moves
      .list()
      .map((r) => r.original)
      .sort(),
    [K, L].sort(),
  );

  // Whether its copy is open can't be told: left for later.
  const v = world();
  const vdir = projectDir(v.claude, '/code/app');
  owned(v, A, 'One');
  fs.writeFileSync(path.join(vdir, `${E}.jsonl`), 'copy\n');
  // Written while Claude Code made it, by the test's clock, not the real one.
  const madeAt = (v.clock.now - RECOVER_AFTER_MS) / 1000 + 10;
  fs.utimesSync(path.join(vdir, `${E}.jsonl`), madeAt, madeAt);
  v.moves.start({
    original: A,
    copy: E,
    account: 'work',
    folder: '/code/app',
    configDir: null,
    pid: 999,
    startedAt: v.clock.now - RECOVER_AFTER_MS,
  });
  v.alive.add(460);
  fs.writeFileSync(path.join(v.claude, 'sessions', '460.json'), '{ not json');
  assert.deepEqual(await v.sessions.recoverMoves(), []);
  assert.equal(v.moves.list().length, 1);
  assert.ok(fs.existsSync(path.join(vdir, `${E}.jsonl`)));
  await assert.rejects(
    v.sessions.replaceSession(A, 'work', '/code/app', WORK),
    /can’t tell whether that session is open/,
  );
  fs.rmSync(path.join(v.claude, 'sessions', '460.json'));
  v.copies.fork = fakeFork(v.claude, WORK_LOGIN);
  assert.equal(
    (await v.sessions.replaceSession(A, 'work', '/code/app', WORK)).id,
    COPY,
    'cleared up, then moved',
  );
  assert.equal(fs.existsSync(path.join(vdir, `${E}.jsonl`)), false);

  // Killed before its copy was recorded: a copy written after Claude Code's run must have ended
  // was used. A copy only in the account's own project folder counts. Once the copy was recorded,
  // its process gone, it's cleared up at once.
  const x = world();
  const xdir = projectDir(x.claude, '/code/app');
  const theirDir = projectDir(x.store.dir('work'), '/code/app');
  fs.mkdirSync(theirDir, { recursive: true });
  const start = x.clock.now - RECOVER_AFTER_MS;
  const at = (file: string, ms: number): void => fs.utimesSync(file, ms / 1000, ms / 1000);
  const rec = (original: string, id: string, more: Partial<MoveRecord> = {}): void =>
    x.moves.start({
      original,
      copy: id,
      account: 'work',
      folder: '/code/app',
      configDir: x.store.dir('work'),
      pid: 999,
      startedAt: start,
      ...more,
    });
  owned(x, A, 'One');
  fs.writeFileSync(path.join(xdir, `${E}.jsonl`), 'as made\n');
  at(path.join(xdir, `${E}.jsonl`), start + 60_000);
  rec(A, E);
  owned(x, B, 'Two');
  fs.writeFileSync(path.join(xdir, `${F}.jsonl`), 'used later\n');
  at(path.join(xdir, `${F}.jsonl`), start + RECOVER_AFTER_MS + 1000);
  rec(B, F);
  owned(x, C, 'Three');
  fs.writeFileSync(path.join(theirDir, `${G}.jsonl`), 'made\n');
  const g = fs.statSync(path.join(theirDir, `${G}.jsonl`));
  fs.appendFileSync(path.join(theirDir, `${G}.jsonl`), 'and used\n');
  rec(C, G, { made: { size: g.size, mtimeMs: g.mtimeMs } });
  owned(x, H, 'Four');
  fs.writeFileSync(path.join(xdir, `${I}.jsonl`), 'made\n');
  const i = fs.statSync(path.join(xdir, `${I}.jsonl`));
  rec(H, I, { made: { size: i.size, mtimeMs: i.mtimeMs }, startedAt: x.clock.now - 1000 });
  const outcomes = Object.fromEntries((await x.sessions.recoverMoves()).map((d) => [d.copy, d.outcome]));
  assert.deepEqual(outcomes, { [E]: 'undone', [F]: 'kept', [G]: 'kept', [I]: 'undone' });
  assert.equal(fs.existsSync(path.join(xdir, `${E}.jsonl`)), false);
  assert.ok(fs.existsSync(path.join(xdir, `${F}.jsonl`)));
  assert.ok(fs.existsSync(path.join(theirDir, `${G}.jsonl`)));
  assert.deepEqual(x.moves.list(), []);

  // Recovery never deletes: a copy the Trash refuses stays, and so does its record. Nor is a
  // folder that can't be read taken for one that's gone.
  const y = world();
  const ydir = projectDir(y.claude, '/code/app');
  owned(y, A, 'One');
  fs.writeFileSync(path.join(ydir, `${E}.jsonl`), 'made\n');
  const e = fs.statSync(path.join(ydir, `${E}.jsonl`));
  y.moves.start({
    original: A,
    copy: E,
    account: 'work',
    folder: '/code/app',
    configDir: null,
    pid: 999,
    startedAt: y.clock.now,
    made: { size: e.size, mtimeMs: e.mtimeMs },
  });
  y.trash.trash = () => Promise.reject(new Error('the Trash is full'));
  assert.deepEqual(await y.sessions.recoverMoves(), []);
  assert.ok(fs.existsSync(path.join(ydir, `${E}.jsonl`)));
  assert.equal(y.moves.list().length, 1);
  assert.match(y.log.lines.join('\n'), new RegExp(`its copy ${E} couldn’t go to the Trash`));
  fs.chmodSync(ydir, 0o600);
  try {
    assert.deepEqual(await y.sessions.recoverMoves(), []);
  } finally {
    fs.chmodSync(ydir, 0o755);
  }
  assert.equal(y.moves.list().length, 1);
  assert.match(y.log.lines.join('\n'), /EACCES/);
});

test('command line: move does what the sidebar does and says so in one line of JSON; anything it can’t do is refused with nothing changed', async () => {
  const w = world();
  signInWork(w);
  const cli = (...argv: string[]) =>
    runCommand(argv, {
      store: w.store,
      assignments: w.assignments,
      sessions: w.sessions,
      transcripts: new TranscriptReader(),
      moves: w.moves,
      moved: w.moved,
      log: w.log,
      version: '9.9.9',
    });
  assert.deepEqual(await cli('version'), { code: 0, out: { ok: true, version: '9.9.9' } });
  for (const argv of [
    [],
    ['frobnicate'],
    ['move', A],
    ['move', 'nope', 'work', '/code/app'],
    ['move', A, 'work', 'code/app'],
    ['owner', A, '/code/app', 'more'],
  ]) {
    const r = await cli(...argv);
    assert.equal(r.code, 2, argv.join(' '));
    assert.equal(r.out.ok, false);
    assert.ok(Array.isArray(r.out.usage));
  }

  // Its owner is the account's login: assigned, same ID.
  owned(w, A, 'Mine', WORK_LOGIN);
  assert.deepEqual(await cli('move', A, 'work', '/code/app'), {
    code: 0,
    out: { ok: true, kind: 'moved', oldId: A, newId: A, changed: true },
  });
  assert.equal(w.assignments.accountOf(A), 'work');
  assert.deepEqual((await cli('move', A, 'work', '/code/app/')).out.changed, false, 'already there');

  // Another login's: Claude Code copies it there, and the original goes to the Trash.
  const theirs = owned(w, B, 'Theirs');
  w.copies.fork = fakeFork(w.claude, WORK_LOGIN);
  assert.deepEqual(await cli('move', B, 'work', '/code/app'), {
    code: 0,
    out: { ok: true, kind: 'copied', oldId: B, newId: COPY, name: 'Theirs', compacted: false },
  });
  assert.ok(!fs.existsSync(theirs));

  const refused = async (argv: string[], reason: RegExp): Promise<void> => {
    const r = await cli(...argv);
    assert.equal(r.code, 1, argv.join(' '));
    assert.equal(r.out.ok, false);
    assert.match(String(r.out.reason), reason);
  };
  await refused(['move', C, 'work', '/code/app'], /isn’t saved in \/code\/app’s project folder/);
  const open = owned(w, C, 'Open');
  w.live(470, C);
  await refused(['move', C, 'work', '/code/app'], /That session is open/);
  fs.rmSync(path.join(w.claude, 'sessions', '470.json'));
  await refused(['move', C, 'nope', '/code/app'], /There is no account "nope"/);
  w.addAccount('idle');
  await refused(['move', C, 'idle', '/code/app'], /"idle" isn’t signed in\. Nothing changed/);
  w.copies.ids = [COPY2];
  w.copies.fork = () => Promise.reject(new Error('Command failed: claude -p\nboom'));
  await refused(
    ['move', C, 'work', '/code/app'],
    /Claude Code couldn’t copy the session: boom\. Nothing changed/,
  );
  w.copies.ids = [COPY3];
  w.copies.fork = fakeFork(w.claude, WORK_LOGIN);
  const trash = w.trash.trash.bind(w.trash);
  w.trash.trash = (p) => (p === open ? Promise.reject(new Error('no Trash here')) : trash(p));
  await refused(
    ['move', C, 'work', '/code/app'],
    /The original couldn’t go to the Trash \(no Trash here\)\. Nothing changed/,
  );
  assert.ok(fs.existsSync(open));
  assert.equal(fs.existsSync(path.join(path.dirname(open), `${COPY3}.jsonl`)), false);
  assert.deepEqual(w.moves.list(), []);
  assert.match(w.log.lines.join('\n'), /move .* nope \/code\/app: There is no account "nope"/);

  // Killed after the original went to the Trash: the next move of it finishes that one, and says so.
  const K2 = '16161616-1616-4616-8616-161616161616';
  const killed = owned(w, K2, 'Killed');
  w.moves.start({
    original: K2,
    copy: COPY2,
    account: 'work',
    folder: '/code/app',
    configDir: w.store.dir('work'),
    pid: 999,
    startedAt: w.clock.now,
    made: { size: 1, mtimeMs: 1 },
  });
  fs.copyFileSync(killed, path.join(path.dirname(killed), `${COPY2}.jsonl`)); // its copy, made
  fs.rmSync(killed);
  w.assignments.set(K2, 'default', 'observed');
  assert.deepEqual(await cli('move', K2, 'work', '/code/app'), {
    code: 0,
    out: { ok: true, kind: 'copied', oldId: K2, newId: COPY2, recovered: true },
  });
  assert.equal(w.moved.read().get(K2)?.to, COPY2, 'recorded for scripts once finished');
  assert.equal(w.assignments.get(K2), undefined);
  await refused(['move', K2, 'work', '/code/app'], /isn’t saved/);

  // Who it belongs to, and whether Claude Code refused it: read only.
  assert.deepEqual(await cli('owner', A), {
    code: 0,
    out: { ok: true, id: A, hasOwner: true, owner: 'work', assigned: 'work' },
  });
  assert.deepEqual((await cli('owner', C, '/code/app')).out, {
    ok: true,
    id: C,
    hasOwner: true,
    owner: null,
    assigned: null,
  });
  assert.equal((await cli('refused', C)).out.refused, true);
  w.talk(J);
  assert.deepEqual(await cli('refused', J), {
    code: 0,
    out: { ok: true, id: J, refused: false, reason: null, at: null },
  });
  const M = '15151515-1515-4515-8515-151515151515';
  await refused(['owner', M], /isn’t saved in any project folder/);
  await refused(['owner', M, '/code/app'], /isn’t saved in \/code\/app’s project folder/);
  // One file through a symlinked project folder is one session; two files are ambiguous.
  const projects = path.join(w.claude, 'projects');
  fs.symlinkSync(path.dirname(open), path.join(projects, '-code'));
  assert.equal((await cli('owner', C)).code, 0);
  fs.mkdirSync(path.join(projects, '-elsewhere'));
  fs.copyFileSync(open, path.join(projects, '-elsewhere', `${C}.jsonl`));
  await refused(['owner', C], /more than one project folder: give its folder/);
});

test('command line: resolve follows each session through its moves to where it is now: whose it is, whether it exists, whether a move of it is unfinished', async () => {
  const w = world();
  signInWork(w);
  const cli = (...argv: string[]) =>
    runCommand(argv, {
      store: w.store,
      assignments: w.assignments,
      sessions: w.sessions,
      transcripts: new TranscriptReader(),
      moves: w.moves,
      moved: w.moved,
      log: w.log,
      version: '9.9.9',
    });
  owned(w, A, 'Moved');
  owned(w, B, 'Never moved');
  w.copies.fork = fakeFork(w.claude, WORK_LOGIN);
  await w.sessions.replaceSession(A, 'work', '/code/app', WORK);
  // Moved twice, the second time to a copy since deleted; and two that point at each other.
  w.moved.add({ from: COPY, to: E, account: 'default', at: 2 });
  w.moved.add({ from: F, to: COPY3, account: 'work', at: 3 });
  w.moved.add({ from: COPY3, to: F, account: 'work', at: 4 });
  // A move of C going on now.
  w.moves.start({
    original: C,
    copy: COPY2,
    account: 'work',
    folder: '/code/app',
    configDir: null,
    pid: 4242,
    startedAt: w.clock.now,
  });
  const NEVER = '5a5a5a5a-5a5a-4a5a-8a5a-5a5a5a5a5a5a';
  const r = await cli('resolve', A.toUpperCase(), B, COPY, NEVER, F, C, COPY2);
  assert.deepEqual(r, {
    code: 0,
    out: {
      ok: true,
      ids: {
        [A]: { current: E, account: null, exists: false, pending: false },
        [B]: { current: B, account: null, exists: true, pending: false },
        [COPY]: { current: E, account: null, exists: false, pending: false },
        [NEVER]: { current: NEVER, account: null, exists: false, pending: false },
        [F]: { current: COPY3, account: null, exists: false, pending: false },
        [C]: { current: C, account: null, exists: false, pending: true },
        [COPY2]: { current: COPY2, account: null, exists: false, pending: true },
      },
    },
  });
  // Before the second move: the copy, on the login that owns it.
  fs.writeFileSync(w.layout.movedLog, fs.readFileSync(w.layout.movedLog, 'utf8').split('\n')[0] + '\n');
  assert.deepEqual((await cli('resolve', A)).out, {
    ok: true,
    ids: { [A]: { current: COPY, account: 'work', exists: true, pending: false } },
  });

  // The end of its chain being moved now: pending too.
  w.moves.start({
    original: COPY,
    copy: D,
    account: 'default',
    folder: '/code/app',
    configDir: null,
    pid: 4243,
    startedAt: w.clock.now,
  });
  assert.equal(((await cli('resolve', A)).out.ids as Record<string, { pending: boolean }>)[A]?.pending, true);

  // Reached through a symlinked project folder as well: one transcript, the same answer.
  fs.symlinkSync(projectDir(w.claude, '/code/app'), path.join(w.claude, 'projects', '-elsewhere'));
  assert.deepEqual(((await cli('resolve', B)).out.ids as Record<string, unknown>)[B], {
    current: B,
    account: null,
    exists: true,
    pending: false,
  });

  assert.equal((await cli('resolve')).code, 2);
  assert.equal((await cli('resolve', 'not-an-id')).code, 2);
  // What can't be read fails it, rather than answer "not there" or "no owner".
  const projects = path.join(w.claude, 'projects');
  fs.chmodSync(projects, 0o000);
  try {
    const r2 = await cli('resolve', B);
    assert.equal(r2.code, 1);
    assert.match(
      String(r2.out.reason),
      /Whether session .* is saved can’t be told: .*projects couldn’t be read/,
    );
  } finally {
    fs.chmodSync(projects, 0o755);
  }
  const bFile = path.join(projectDir(w.claude, '/code/app'), `${B}.jsonl`);
  fs.chmodSync(bFile, 0o000);
  try {
    const r3 = await cli('resolve', B);
    assert.equal(r3.code, 1);
    assert.match(String(r3.out.reason), /conversation couldn’t be read/);
  } finally {
    fs.chmodSync(bFile, 0o600);
  }
  fs.chmodSync(w.layout.movedLog, 0o000);
  try {
    const failed = await cli('resolve', A);
    assert.equal(failed.code, 1);
    assert.match(String(failed.out.reason), /^The record of moved sessions couldn’t be read \(.*EACCES/);
  } finally {
    fs.chmodSync(w.layout.movedLog, 0o600);
  }
});
