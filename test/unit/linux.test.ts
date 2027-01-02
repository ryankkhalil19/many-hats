import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import test from 'node:test';
import { linuxTrash, systemTrash } from '../../src/cli/trash';
import { linuxTrashDir, trashOnLinux } from '../../src/infra/linuxTrash';
import { platformFor } from '../../src/platform';
import { LinuxPlatform, isGone, parseStat, processEnvOf } from '../../src/platform/linux';
import { settingsDirsOf, userSettingsDir } from '../../src/uninstall/editors';
import { runUninstallHook } from '../../src/uninstall';
import { layoutFor } from '../../src/state/layout';
import { otherDisk, tempDir } from '../helpers/home';

/** The module itself, which mocks can change; `fs` above is a fixed view of it. */
const realFs = createRequire(__filename)('node:fs') as typeof fs;

const SESSION = ['/x/claude', '--input-format', 'stream-json', '--resume', 'abc'];

/** A stand-in for /proc. */
function fakeProc(): {
  dir: string;
  add(
    pid: number,
    p: { name?: string; state?: string; ppid?: number; args?: string[]; env?: string[]; start?: number },
  ): void;
} {
  const dir = tempDir();
  fs.mkdirSync(path.join(dir, 'sys', 'kernel', 'random'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'sys', 'kernel', 'random', 'boot_id'), 'boot-1\n');
  fs.writeFileSync(path.join(dir, 'uptime'), '1 1');
  return {
    dir,
    add(
      pid,
      { name = 'claude', state = 'S', ppid = 1, args = ['claude'], env = ['A=1'], start = 100 + pid },
    ) {
      const d = path.join(dir, String(pid));
      fs.mkdirSync(d, { recursive: true });
      const middle = Array.from({ length: 17 }, () => '0').join(' '); // fields 5 to 21
      fs.writeFileSync(path.join(d, 'stat'), `${pid} (${name}) ${state} ${ppid} ${middle} ${start} 0 0\n`);
      fs.writeFileSync(path.join(d, 'cmdline'), args.map((a) => `${a}\0`).join(''));
      fs.writeFileSync(path.join(d, 'environ'), env.map((a) => `${a}\0`).join(''));
    },
  };
}

test('Linux: /proc/<pid>/stat, whatever the process is called', () => {
  const tail = Array.from({ length: 17 }, (_, i) => String(i)).join(' ');
  assert.deepEqual(parseStat(`7 (a) b (c)) S 3 ${tail} 4242 9`), {
    name: 'a) b (c)',
    state: 'S',
    ppid: 3,
    startTime: '4242',
  });
  for (const bad of ['', '7', '7 (a)', '7 (a) S', '7 (a) S 1 2 3', '7 (a) S x 1'])
    assert.equal(parseStat(bad), undefined, bad);
});

test('Linux: the variables that decide an account, never a token’s value', () => {
  assert.deepEqual(processEnvOf(['/x/claude'], []), {
    configDir: undefined,
    viaLauncher: false,
    background: false,
    tab: false,
    tokenAuth: false,
    tokenAccountUuid: undefined,
  });
  const env = processEnvOf(SESSION, [
    'CLAUDE_CONFIG_DIR=/home/me/with space A=1/work',
    'MANY_HATS_LAUNCHER=1',
    'MANY_HATS_BACKGROUND=1',
    'CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-secret',
    'CLAUDE_CODE_ACCOUNT_UUID=ABCDEF01-0000-4000-8000-000000000001',
  ]);
  assert.deepEqual(env, {
    configDir: '/home/me/with space A=1/work',
    viaLauncher: true,
    background: true,
    tab: true,
    tokenAuth: true,
    tokenAccountUuid: 'abcdef01-0000-4000-8000-000000000001',
  });
  assert.equal(JSON.stringify(env).includes('secret'), false);
  const probe = (v: string): boolean => processEnvOf(SESSION, [`CLAUDE_CODE_CONFIG_PROBE=${v}`]).tab;
  assert.equal(probe('1'), false, 'Claude Code’s config probe isn’t a tab');
  for (const off of ['', '0', 'false', 'no', 'off']) assert.equal(probe(off), true, off);
  assert.equal(processEnvOf(['claude', '--input-format=stream-json'], []).tab, true);
  assert.equal(processEnvOf(['claude', '--output-format', 'stream-json'], []).tab, false);
  assert.equal(processEnvOf(['claude'], ['CLAUDE_CODE_OAUTH_TOKEN=', 'CLAUDE_CONFIG_DIR=']).tokenAuth, false);
  assert.equal(processEnvOf(['claude'], ['CLAUDE_CONFIG_DIR=']).configDir, undefined);
  // An argument is never taken for a variable, nor one variable for another.
  assert.equal(
    processEnvOf(['claude', 'CLAUDE_CONFIG_DIR=/x'], ['X_CLAUDE_CONFIG_DIR=/y']).configDir,
    undefined,
  );
});

test('LinuxPlatform: this window’s claude processes, and who uses an account', async () => {
  const proc = fakeProc();
  proc.add(20, { ppid: 500, args: SESSION, env: ['CLAUDE_CONFIG_DIR=/acc/work', 'MANY_HATS_LAUNCHER=1'] });
  proc.add(21, { ppid: 500, name: 'zsh', args: ['/bin/zsh'] });
  proc.add(22, { ppid: 999, env: ['CLAUDE_CONFIG_DIR=/acc/work/'] });
  proc.add(23, { ppid: 500, name: 'claude-helper', args: ['/x/claude-helper'] });
  proc.add(24, { ppid: 500, state: 'Z', args: [], env: [] });
  proc.add(25, { ppid: 500, name: 'Main', args: ['/x/native-binary/claude'] }); // its thread renamed itself
  const p = new LinuxPlatform(proc.dir);
  assert.deepEqual(await p.claudeChildren(500), [20, 25]);
  assert.equal(await p.processesUsing('/acc/work'), 2);
  assert.equal((await p.processEnv(20))?.tab, true);

  proc.add(20, { ppid: 500, env: ['CLAUDE_CONFIG_DIR=/acc/other'] });
  assert.equal((await p.processEnv(20))?.configDir, '/acc/work', 'read once per process');
  p.forgetEnv(20);
  assert.equal((await p.processEnv(20))?.configDir, '/acc/other');
  p.pruneEnvCache(new Set());
  proc.add(20, { ppid: 500, env: ['CLAUDE_CONFIG_DIR=/acc/third'] });
  assert.equal((await p.processEnv(20))?.configDir, '/acc/third', 'pruned');

  proc.add(30, { env: [], args: [] });
  assert.equal(await p.processEnv(30), undefined, 'still being started: not known yet');
  proc.add(30, { env: ['CLAUDE_CONFIG_DIR=/acc/late'] });
  assert.equal((await p.processEnv(30))?.configDir, '/acc/late', 'and not remembered as unknown');
  assert.equal(await p.processEnv(99), undefined, 'exited');

  const many = new LinuxPlatform(proc.dir);
  for (let pid = 1000; pid < 1502; pid++) {
    proc.add(pid, {});
    await many.processEnv(pid);
  }
  proc.add(1000, { env: ['CLAUDE_CONFIG_DIR=/new'] });
  assert.equal((await many.processEnv(1000))?.configDir, '/new', 'the oldest was let go');
  assert.deepEqual(await new LinuxPlatform(path.join(proc.dir, 'none')).claudeChildren(1), []);
});

test('LinuxPlatform: a process’s start tells it from a later one with its pid, and from one before a restart', async () => {
  const proc = fakeProc();
  proc.add(7, { start: 50 });
  proc.add(8, { state: 'Z' });
  const p = new LinuxPlatform(proc.dir);
  assert.equal(await p.processStart(7), 'boot-1 50');
  assert.equal(await p.processStart(8), undefined, 'ended, its parent hasn’t noticed');
  assert.equal(await p.processStart(9), undefined);
  proc.add(7, { start: 51 });
  assert.equal(await p.processStart(7), 'boot-1 51');
  fs.writeFileSync(path.join(proc.dir, 'sys', 'kernel', 'random', 'boot_id'), 'boot-2\n');
  assert.equal(await p.processStart(7), 'boot-2 51');
});

test('Linux: a record’s process is gone when its pid is a zombie’s or a later program’s', () => {
  const proc = fakeProc();
  const boot = 1_800_000_000; // in seconds
  fs.writeFileSync(path.join(proc.dir, 'stat'), `cpu 1 2\nbtime ${boot}\nprocesses 9\n`);
  const at = (seconds: number): number => (boot + seconds) * 1000;
  proc.add(10, { name: 'bash', args: ['bash'], start: 500 * 100 }); // 500 s after the system started
  assert.equal(isGone(10, at(100), proc.dir), true, 'started long after the record');
  assert.equal(isGone(10, at(501), proc.dir), false, 'the record is its own');
  assert.equal(isGone(10, at(470), proc.dir), false, 'a clock that was adjusted a little');
  assert.equal(isGone(10, undefined, proc.dir), false, 'no time to go by');
  proc.add(11, { start: 500 * 100 });
  assert.equal(isGone(11, at(100), proc.dir), false, 'a claude process is never taken for another program');
  proc.add(12, { state: 'Z' });
  assert.equal(isGone(12, undefined, proc.dir), true);
  assert.equal(isGone(99, at(100), proc.dir), false, 'unreadable: not known to be gone');
});

test('LinuxPlatform: a stored login is its config folder’s .credentials.json', async () => {
  const dir = tempDir();
  const file = path.join(dir, '.credentials.json');
  fs.writeFileSync(file, '{}');
  fs.writeFileSync(path.join(dir, 'settings.json'), '{}');
  const p = platformFor('linux', () => Promise.reject(new Error('must not run')));
  assert.equal(p.supported, true);
  await p.deleteStoredLogin(dir);
  assert.deepEqual(fs.readdirSync(dir), ['settings.json']);
  await p.deleteStoredLogin(dir); // missing is fine
});

test('LinuxPlatform on a real /proc', { skip: process.platform !== 'linux' }, async () => {
  const dir = tempDir();
  const fake = path.join(dir, 'claude');
  fs.symlinkSync(process.execPath, fake); // the process takes the link's name
  const account = path.join(dir, 'my account');
  const child = spawn(fake, ['-e', 'setTimeout(() => {}, 30_000)'], {
    env: { CLAUDE_CONFIG_DIR: account, MANY_HATS_LAUNCHER: '1' },
  });
  try {
    await new Promise((resolve, reject) => child.once('spawn', resolve).once('error', reject));
    const pid = child.pid as number;
    const p = new LinuxPlatform();
    assert.deepEqual(await p.claudeChildren(process.pid), [pid]);
    assert.equal(await p.processesUsing(account), 1);
    const env = await p.processEnv(pid);
    assert.equal(env?.configDir, account);
    assert.equal(env?.viaLauncher, true);
    const start = await p.processStart(pid);
    assert.match(start ?? '', /^[0-9a-f-]{36} \d+$/);
    assert.equal(await new LinuxPlatform().processStart(pid), start);
    const closed = new Promise((resolve) => child.once('close', resolve));
    child.kill();
    await closed;
    assert.equal(await p.processStart(pid), undefined);
    assert.deepEqual(await p.claudeChildren(process.pid), []);
  } finally {
    child.kill();
  }
});

test('Linux Trash: where it is', () => {
  const home = '/home/me';
  const usual = '/home/me/.local/share/Trash';
  assert.equal(linuxTrashDir(home, {}), usual);
  assert.equal(linuxTrashDir(home, { XDG_DATA_HOME: '/data' }), '/data/Trash');
  assert.equal(linuxTrashDir(home, { XDG_DATA_HOME: 'relative' }), usual);
  assert.equal(
    linuxTrashDir(home, { XDG_DATA_HOME: '/home/me/snap/code/1/.local/share' }),
    usual,
    'a snap’s own',
  );
});

test('Linux Trash: files, folders and links go there with a note of where they were', async () => {
  const home = tempDir();
  const bin = linuxTrashDir(home, {});
  const trash = linuxTrash(home, {});
  const files = path.join(bin, 'files');
  const info = path.join(bin, 'info');
  const file = path.join(home, 'my notes é%.jsonl');
  fs.writeFileSync(file, 'one');
  trashOnLinux(file, bin, new Date(2027, 0, 2, 3, 4, 5));
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.readFileSync(path.join(files, 'my notes é%.jsonl'), 'utf8'), 'one');
  assert.equal(
    fs.readFileSync(path.join(info, 'my notes é%.jsonl.trashinfo'), 'utf8'),
    `[Trash Info]\nPath=${home}/my%20notes%20%C3%A9%25.jsonl\nDeletionDate=2027-01-02T03:04:05\n`,
  );
  // The same name again: both are kept.
  fs.writeFileSync(file, 'two');
  await trash.trash(file);
  assert.equal(fs.readFileSync(path.join(files, 'my notes é%.2.jsonl'), 'utf8'), 'two');
  assert.ok(fs.existsSync(path.join(info, 'my notes é%.2.jsonl.trashinfo')));
  // A note left without its file holds the name.
  fs.writeFileSync(path.join(info, 'left.trashinfo'), '');
  const shared = path.join(home, 'shared');
  const folder = path.join(home, 'left');
  fs.mkdirSync(shared);
  fs.writeFileSync(path.join(shared, 'keep'), 'keep');
  fs.mkdirSync(folder);
  fs.symlinkSync(shared, path.join(folder, 'link'));
  await trash.trash(folder);
  assert.equal(fs.readlinkSync(path.join(files, 'left.2', 'link')), shared);
  fs.symlinkSync(shared, folder);
  await trash.trash(folder);
  assert.equal(fs.readFileSync(path.join(shared, 'keep'), 'utf8'), 'keep', 'never what a link points to');
  await assert.rejects(trash.trash(path.join(home, 'nope')), /isn’t there/);
});

test('Linux Trash: a move that fails leaves the file and no note; another disk gets a copy first', async (t) => {
  const home = tempDir();
  const bin = linuxTrashDir(home, {});
  const trash = linuxTrash(home, {});
  const folder = path.join(home, 'session');
  fs.mkdirSync(path.join(folder, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'sub', 'a'), 'a');
  fs.symlinkSync('/nowhere', path.join(folder, 'link'));
  const fail = (code: string) => (): never => {
    throw Object.assign(new Error(code), { code });
  };
  const rename = t.mock.method(realFs, 'renameSync', fail('EACCES'));
  await assert.rejects(trash.trash(folder), /EACCES/);
  assert.ok(fs.existsSync(path.join(folder, 'sub', 'a')));
  assert.deepEqual(fs.readdirSync(path.join(bin, 'info')), []);

  rename.mock.restore();
  otherDisk(t, bin);
  const copy = t.mock.method(realFs, 'cpSync', (_from: fs.PathLike, to: fs.PathLike) => {
    fs.mkdirSync(to);
    throw new Error('disk full');
  });
  await assert.rejects(trash.trash(folder), /disk full/);
  assert.ok(fs.existsSync(path.join(folder, 'sub', 'a')), 'never removed before it’s copied whole');
  assert.deepEqual(fs.readdirSync(path.join(bin, 'files')), [], 'the partial copy is gone');
  copy.mock.mockImplementation((from: fs.PathLike, to: fs.PathLike) => {
    fs.mkdirSync(to);
    fs.appendFileSync(path.join(String(from), 'sub', 'a'), ', and more');
  });
  await assert.rejects(trash.trash(folder), /changed while it was being moved/);
  assert.equal(
    fs.readFileSync(path.join(folder, 'sub', 'a'), 'utf8'),
    'a, and more',
    'nothing written is lost',
  );
  assert.deepEqual(fs.readdirSync(path.join(bin, 'files')), []);
  assert.deepEqual(fs.readdirSync(path.join(bin, 'info')), []);
  fs.writeFileSync(path.join(folder, 'sub', 'a'), 'a');
  copy.mock.restore();
  await trash.trash(folder);
  assert.equal(fs.existsSync(folder), false);
  assert.equal(fs.readFileSync(path.join(bin, 'files', 'session', 'sub', 'a'), 'utf8'), 'a');
  assert.equal(fs.readlinkSync(path.join(bin, 'files', 'session', 'link')), '/nowhere');
});

test('the command line uses each system’s own Trash, or a test’s', async () => {
  const home = tempDir();
  const file = path.join(home, 'f');
  const never = (): Promise<string> => Promise.reject(new Error('must not run'));
  fs.writeFileSync(file, '');
  await systemTrash('linux', never, home).trash(file);
  assert.equal(fs.existsSync(file), false);
  fs.writeFileSync(file, '');
  await assert.rejects(
    systemTrash('darwin', never, home, path.join(home, 'missing')).trash(file),
    /trash command/,
  );
});

test('uninstalling on Linux: an editor’s settings, and an editor server’s', () => {
  const home = '/home/me';
  assert.equal(userSettingsDir('Code', home, 'linux', {}), '/home/me/.config/Code/User');
  assert.equal(userSettingsDir('Code', home, 'linux', { XDG_CONFIG_HOME: '/c' }), '/c/Code/User');
  const dirs = (f: string): string[] => settingsDirsOf(path.join(home, f), home, 'linux', {});
  assert.deepEqual(dirs('.cursor/extensions/x/dist'), ['/home/me/.config/Cursor/User']);
  assert.deepEqual(dirs('.vscode-oss/extensions/x/dist'), [
    '/home/me/.config/VSCodium/User',
    '/home/me/.config/Code - OSS/User',
  ]);
  assert.deepEqual(dirs('.other-server/extensions/x'), [], 'no server settings there');

  const real = tempDir();
  const elsewhere = path.join(real, 'opt', '.vscode-server');
  fs.mkdirSync(path.join(elsewhere, 'data', 'Machine'), { recursive: true });
  const installed = path.join(elsewhere, 'extensions', 'x', 'dist');
  assert.deepEqual(settingsDirsOf(installed, home), [path.join(elsewhere, 'data', 'Machine')]);
  assert.deepEqual(settingsDirsOf(path.join(elsewhere, 'bin', 'x'), home), []);

  const machine = path.join(real, '.vscode-server', 'data', 'Machine');
  fs.mkdirSync(machine, { recursive: true });
  // Kept in a dotfiles folder, and linked: it stays a link.
  const settings = path.join(real, 'dotfiles.json');
  fs.symlinkSync(settings, path.join(machine, 'settings.json'));
  fs.writeFileSync(
    settings,
    JSON.stringify({ 'claudeCode.claudeProcessWrapper': layoutFor(real).launcher, x: 1 }),
  );
  const out = runUninstallHook(path.join(real, '.vscode-server', 'extensions', 'many-hats', 'dist'), real);
  assert.equal(out.length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, 'utf8')), { x: 1 });
  assert.ok(fs.lstatSync(path.join(machine, 'settings.json')).isSymbolicLink());
});
