import assert from 'node:assert/strict';
import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';
import { newestClaudeExtension } from '../../src/claude/cli';
import { projectDir } from '../../src/claude/paths';
import { fileLogger } from '../../src/cli/log';
import { commandTrash } from '../../src/cli/trash';
import { compareVersions } from '../../src/core/versions';
import { cliShim, installCli } from '../../src/services/cliInstall';
import { layoutFor } from '../../src/state/layout';
import { MovedLog } from '../../src/state/moved';
import { MoveJournal } from '../../src/state/moves';
import { A, B, C, D, fakeHome, line, tempDir } from '../helpers/home';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

test('versions: compared by major, minor and patch, as numbers', () => {
  assert.equal(compareVersions('1.10.0', '1.9.9'), 1);
  assert.equal(compareVersions('1.4.1', '1.4.1'), 0);
  assert.equal(compareVersions('1.4.1-beta', '1.4.1'), 0);
  assert.equal(compareVersions('0.9.0', '1.0.0'), -1);
  assert.equal(compareVersions('junk', '0.0.0'), 0);
});

test('command line install: written once, kept up to date, never replaced by an older Many Hats or another editor’s at the same version unless it’s broken', () => {
  const home = tempDir();
  const layout = layoutFor(home);
  const vscode = path.join(home, 'Code Helper');
  const cursor = path.join(home, "Cursor's Helper");
  for (const f of [vscode, cursor]) fs.writeFileSync(f, '#!/bin/sh\n', { mode: 0o755 });
  const js = (version: string, body = ''): string => `// many-hats-cli ${version}\n${body}`;

  assert.equal(installCli(layout, js('1.6.0'), vscode, '1.6.0'), true);
  const shim = fs.readFileSync(layout.cli, 'utf8');
  assert.equal(shim, cliShim(layout, vscode, '1.6.0'));
  assert.match(shim, /^#!\/bin\/sh\n# many-hats-cli 1\.6\.0\n/);
  assert.match(
    shim,
    /exec \/usr\/bin\/env ELECTRON_RUN_AS_NODE=1 '.*\/Code Helper' '.*\/many-hats-cli\.js' "\$@"\n$/,
  );
  assert.equal(fs.statSync(layout.cli).mode & 0o777, 0o755);
  assert.equal(fs.readFileSync(layout.cliScript, 'utf8'), js('1.6.0'));
  assert.equal(installCli(layout, js('1.6.0'), vscode, '1.6.0'), false, 'nothing to do');
  assert.equal(installCli(layout, js('1.6.0'), cursor, '1.6.0'), false, 'the other editor’s runs it as well');
  assert.equal(installCli(layout, js('1.5.9'), cursor, '1.5.9'), false, 'an older one leaves it');
  assert.equal(installCli(layout, js('1.6.1'), cursor, '1.6.1'), true, 'a newer one replaces it');
  assert.match(fs.readFileSync(layout.cli, 'utf8'), /'.*\/Cursor'\\''s Helper'/, 'quoted for sh');
  assert.equal(fs.readFileSync(layout.cliScript, 'utf8'), js('1.6.1'));

  // Broken: an older one puts its own back.
  fs.rmSync(layout.cliScript);
  assert.equal(installCli(layout, js('1.6.0'), vscode, '1.6.0'), true, 'its script is gone');
  assert.equal(installCli(layout, js('1.6.0'), cursor, '1.6.0'), false);
  fs.writeFileSync(layout.cliScript, js('1.5.0'));
  assert.equal(installCli(layout, js('1.6.0'), vscode, '1.6.0'), true, 'its script is another version');
  fs.chmodSync(layout.cli, 0o644);
  assert.equal(installCli(layout, js('1.6.0'), vscode, '1.6.0'), true, 'it can’t be run');
  assert.equal(fs.statSync(layout.cli).mode & 0o777, 0o755);
  fs.writeFileSync(layout.cli, cliShim(layout, cursor, '1.7.0'));
  fs.writeFileSync(layout.cliScript, js('1.7.0'));
  fs.rmSync(cursor);
  assert.equal(installCli(layout, js('1.6.0'), vscode, '1.6.0'), true, 'its editor is gone');
  fs.writeFileSync(layout.cli, 'something else');
  assert.equal(installCli(layout, js('1.6.0'), vscode, '1.6.0'), true, 'not ours');
  assert.equal(fs.readFileSync(layout.cli, 'utf8'), cliShim(layout, vscode, '1.6.0'));

  // The shim really runs the script with the runtime it names, arguments and all.
  const node = tempDir();
  const runtime = path.join(node, 'node');
  fs.writeFileSync(runtime, `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
  installCli(
    layout,
    js(
      '9.0.0',
      'process.stdout.write(JSON.stringify([process.env.ELECTRON_RUN_AS_NODE, ...process.argv.slice(2)]))',
    ),
    runtime,
    '9.0.0',
  );
  const out = cp.execFileSync(layout.cli, ['move', 'a b', "it's"], {
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin' },
  });
  assert.deepEqual(JSON.parse(out), ['1', 'move', 'a b', "it's"]);
});

test('command line Trash: macOS’ trash command, checked: a failure that moved the file anyway is done, a success that left it isn’t', async () => {
  const dir = tempDir();
  const file = path.join(dir, 'x.jsonl');
  // A stand-in for macOS' command: the test never touches the real Trash.
  const command = path.join(dir, 'trash');
  fs.writeFileSync(command, '#!/bin/sh\n', { mode: 0o755 });
  const calls: string[][] = [];
  const gone = commandTrash((f, args) => {
    calls.push([f, ...args]);
    fs.rmSync(file);
    return Promise.resolve('');
  }, command);
  fs.writeFileSync(file, 'x');
  await gone.trash(file);
  assert.deepEqual(calls, [[command, file]]);

  fs.writeFileSync(file, 'x');
  await commandTrash(() => (fs.rmSync(file), Promise.reject(new Error('timed out'))), command).trash(file);

  fs.writeFileSync(file, 'x');
  await assert.rejects(
    commandTrash(() => Promise.reject(new Error('not permitted')), command).trash(file),
    /not permitted/,
  );
  await assert.rejects(commandTrash(() => Promise.resolve(''), command).trash(file), /is still there/);
  assert.ok(fs.existsSync(file));
  // Nothing to trash, or no command to do it: an error, and nothing is run.
  await assert.rejects(gone.trash(path.join(dir, 'nope.jsonl')), /isn’t there/);
  await assert.rejects(
    commandTrash(() => Promise.resolve(''), path.join(dir, 'missing')).trash(file),
    /macOS 15 and later\) isn’t on this Mac/,
  );
  assert.equal(calls.length, 1);
});

test('command line log: one line per event, redacted, kept to about its size', () => {
  const dir = tempDir();
  const file = path.join(dir, 'logs', 'cli.log');
  const log = fileLogger(file, 200, () => new Date(Date.UTC(2026, 11, 19)));
  log.info('moved for me@example.com');
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /^2026-12-19T00:00:00\.000Z info \[\d+\] moved for /);
  assert.ok(!text.includes('me@example.com'));
  for (let i = 0; i < 10; i++) log.warn(`event ${i}`);
  assert.ok(fs.statSync(file).size < 400);
  assert.ok(fs.existsSync(`${file}.1`));
  fileLogger(path.join(file, 'not-a-folder', 'x.log')).error('never thrown');
});

test('claude for the command line: the newest Claude Code extension in any editor that has its CLI', () => {
  const home = tempDir();
  const ext = (editor: string, name: string, binary: boolean | 'not executable' = true): string => {
    const dir = path.join(home, editor, 'extensions', name);
    fs.mkdirSync(path.join(dir, 'resources', 'native-binary'), { recursive: true });
    if (binary !== false)
      fs.writeFileSync(path.join(dir, 'resources', 'native-binary', 'claude'), '', {
        mode: binary === 'not executable' ? 0o644 : 0o755,
      });
    return dir;
  };
  assert.equal(newestClaudeExtension(home), undefined);
  ext('.vscode', 'anthropic.claude-code-2.1.9-darwin-arm64');
  const newest = ext('.cursor', 'anthropic.claude-code-2.1.10-darwin-arm64');
  ext('.vscode', 'anthropic.claude-code-2.2.0-darwin-arm64', false);
  ext('.vscode', 'anthropic.claude-code-2.3.0-darwin-arm64', 'not executable');
  ext('.vscode', 'someone.claude-code-9.0.0');
  assert.equal(newestClaudeExtension(home), newest);
});

test('moved log: one line per move, read by the ID it moved from; once full it starts again and keeps the lines before; one process renames it at a time', () => {
  const dir = tempDir();
  const log = new MovedLog(path.join(dir, 'moved.jsonl'), 200);
  const older = path.join(dir, 'moved.1.jsonl');
  const lock = path.join(dir, 'moved.lock');
  const E = 'eeeeeeee-0000-4000-8000-00000000000e';
  assert.deepEqual(log.read(), new Map(), 'nothing recorded yet');
  log.add({ from: A.toUpperCase(), to: B, account: 'work', at: 1 });
  fs.appendFileSync(log.file, 'not json\n{"from":"x"}\n');
  assert.deepEqual(
    [...log.read()],
    [[A, { from: A, to: B, account: 'work', at: 1 }]],
    'anything else skipped',
  );
  assert.equal(fs.statSync(log.file).mode & 0o777, 0o600);
  log.add({ from: A, to: C, account: 'default', at: 2 });
  assert.equal(log.read().get(A)?.to, C, 'the latest of one ID');

  // Past 200 bytes: renamed before the next line, and both are read.
  log.add({ from: B, to: D, account: 'work', at: 3 });
  assert.ok(fs.existsSync(older));
  assert.equal(fs.readFileSync(log.file, 'utf8').split('\n').length, 2, 'one line in the new file');
  assert.deepEqual([...log.read().keys()].sort(), [A, B].sort());

  // Another process holds the lock: no rename, and the line still goes in.
  log.add({ from: C, to: D, account: 'work', at: 4 });
  const kept = fs.readFileSync(older, 'utf8');
  fs.writeFileSync(lock, '');
  log.add({ from: D, to: E, account: 'work', at: 5 });
  assert.equal(fs.readFileSync(older, 'utf8'), kept, 'the lines before are still kept');
  assert.equal(log.read().get(D)?.to, E);
  assert.ok(fs.existsSync(lock), 'not ours to remove');
  // One left by a process that died holding it is cleared, and a later line renames the file.
  fs.utimesSync(lock, 0, 0);
  log.add({ from: E, to: A, account: 'work', at: 6 });
  assert.equal(fs.existsSync(lock), false);
  log.add({ from: B, to: C, account: 'work', at: 7 });
  assert.notEqual(fs.readFileSync(older, 'utf8'), kept, 'renamed again');
  assert.equal(log.read().get(B)?.to, C);

  // A line cut short (a full disk) doesn't swallow the next one.
  fs.appendFileSync(log.file, '{"from":"' + A);
  log.add({ from: C, to: A, account: 'work', at: 8 });
  assert.equal(log.read().get(C)?.to, A);
  // A move undone after its line was written points back to itself, and that's the one that counts.
  log.add({ from: C, to: C, account: 'work', at: 9 });
  assert.equal(log.read().get(C)?.to, C);

  fs.chmodSync(log.file, 0o000);
  try {
    assert.throws(() => log.read(), /EACCES/, 'a record that can’t be read isn’t an empty one');
  } finally {
    fs.chmodSync(log.file, 0o600);
  }
});

test('moves journal: one record per move, read back as written; anything else is skipped', () => {
  const dir = tempDir();
  const moves = new MoveJournal(dir);
  const r = {
    original: A,
    copy: B,
    account: 'work',
    folder: '/code/app',
    configDir: null,
    pid: 7,
    startedAt: 1,
  };
  moves.start(r);
  assert.deepEqual(moves.list(), [r]);
  const made = moves.made(r, { size: 10, mtimeMs: 2 });
  assert.deepEqual(moves.list(), [made]);
  const odd: [string, string][] = [
    ['x.json', JSON.stringify(r)],
    [`${A}.json`, JSON.stringify(r)], // not under its copy's ID
    [`${'1'.repeat(8)}-1111-4111-8111-111111111112.json`, '{ not json'],
    [
      `${'1'.repeat(8)}-1111-4111-8111-111111111113.json`,
      JSON.stringify({ ...r, copy: `${'1'.repeat(8)}-1111-4111-8111-111111111113`, folder: 'relative' }),
    ],
    [
      `${'1'.repeat(8)}-1111-4111-8111-111111111114.json`,
      JSON.stringify({ ...r, copy: `${'1'.repeat(8)}-1111-4111-8111-111111111114`, pid: 'x' }),
    ],
  ];
  for (const [name, body] of odd) fs.writeFileSync(path.join(dir, name), body);
  assert.deepEqual(moves.list(), [made]);
  moves.finish(B);
  moves.finish(B);
  assert.deepEqual(moves.list(), []);
});

test('command line: runs outside an editor, prints one line of JSON, and a SIGTERM to its process group while Claude Code copies undoes the move once Claude Code has exited', async () => {
  const h = fakeHome();
  h.addAccount('work');
  fs.writeFileSync(
    h.store.configFile('work'),
    JSON.stringify({
      oauthAccount: { emailAddress: 'w@example.com', accountUuid: 'cccccccc-0000-4000-8000-000000000002' },
    }),
  );
  const folder = tempDir();
  const dir = projectDir(h.claude, folder);
  fs.mkdirSync(dir, { recursive: true });
  const original = path.join(dir, `${A}.jsonl`);
  fs.writeFileSync(
    original,
    [
      { type: 'session-owner', accountUuid: 'bbbbbbbb-0000-4000-8000-000000000001', via: 'login' },
      { type: 'user', message: { role: 'user', content: 'hi' } },
      { type: 'assistant', message: { model: 'claude-x', role: 'assistant', content: 'ok' } },
    ]
      .map((r) => line({ ...r, sessionId: A }))
      .join(''),
  );
  // A Claude Code that takes its time, says when it started, and writes its copy only as it stops.
  const started = path.join(h.home, 'claude-started');
  const claude = path.join(h.home, 'slow-claude');
  fs.writeFileSync(
    claude,
    [
      '#!/bin/sh',
      'id=""',
      'while [ $# -gt 0 ]; do [ "$1" = "--session-id" ] && id="$2"; shift; done',
      `trap 'sleep 1; echo "{}" > "${dir}/$id.jsonl"; exit 143' TERM`,
      `touch "${started}"`,
      'sleep 30 &',
      'wait',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  // A stand-in for macOS' trash command: the test never touches the real Trash.
  const trashDir = path.join(h.home, 'Trash');
  const trash = path.join(h.home, 'fake-trash');
  fs.writeFileSync(trash, `#!/bin/sh\nmkdir -p "${trashDir}" && mv "$1" "${trashDir}/"\n`, { mode: 0o755 });
  const env = {
    PATH: '/usr/bin:/bin',
    HOME: h.home,
    MANY_HATS_HOME: h.home,
    MANY_HATS_CLAUDE: claude,
    MANY_HATS_TRASH: trash,
  };
  const main = path.join(ROOT, 'src', 'cli', 'main.ts');
  const oneLine = (stdout: string): unknown => {
    assert.match(stdout, /^[^\n]+\n$/, 'one line of JSON');
    return JSON.parse(stdout) as unknown;
  };
  const run = (...args: string[]): { status: number | null; out: unknown } => {
    const r = cp.spawnSync(process.execPath, ['--import', 'tsx', main, ...args], {
      cwd: ROOT,
      env,
      encoding: 'utf8',
    });
    return { status: r.status, out: oneLine(r.stdout) };
  };
  assert.deepEqual(run('owner', A, folder), {
    status: 0,
    out: { ok: true, id: A, hasOwner: true, owner: null, assigned: null },
  });
  assert.equal(run('nonsense').status, 2);

  // Its own process group, as the rotator's launchd job runs it.
  const child = cp.spawn(process.execPath, ['--import', 'tsx', main, 'move', A, 'work', folder], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let stdout = '';
  child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
  const exit = new Promise<number | null>((resolve) => child.on('exit', resolve));
  for (let i = 0; i < 200 && !fs.existsSync(started); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(fs.existsSync(started), 'Claude Code was started');
  const [record] = new MoveJournal(h.layout.movesDir).list();
  assert.ok(record, 'the move is recorded while it goes');
  process.kill(-(child.pid ?? 0), 'SIGTERM');
  assert.equal(await exit, 1);
  assert.deepEqual(oneLine(stdout), {
    ok: false,
    reason: 'Stopped while Claude Code was copying the session. Nothing changed.',
  });
  assert.ok(fs.existsSync(original));
  assert.equal(
    fs.existsSync(path.join(dir, `${record.copy}.jsonl`)),
    false,
    'the copy written as it stopped',
  );
  assert.deepEqual(fs.readdirSync(trashDir), [`${record.copy}.jsonl`], 'went to the Trash');
  assert.deepEqual(new MoveJournal(h.layout.movesDir).list(), []);
  assert.deepEqual(
    fs.readdirSync(h.layout.assignmentsDir).filter((n) => !n.startsWith('.')),
    [],
    'the copy’s account was let go',
  );
  assert.match(fs.readFileSync(h.layout.cliLog, 'utf8'), /SIGTERM: stopping/);
  assert.deepEqual(run('resolve', A), {
    status: 0,
    out: { ok: true, ids: { [A]: { current: A, account: null, exists: true, pending: false } } },
  });
});
