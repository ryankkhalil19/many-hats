import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';
import { Compat } from '../../src/claude/compat';
import { diagnosticsReport, tailLines } from '../../src/services/diagnostics';
import { checkHealth, repairAll, type HealthDeps, type WrapperSetting } from '../../src/services/health';
import { installLauncher } from '../../src/services/launcher';
import { housekeeping } from '../../src/services/maintenance';
import { Archive } from '../../src/state/archive';
import { Assignments } from '../../src/state/assignments';
import { ensureLayout, isOwnWrapper, isStaleLauncher, layoutFor, wrapperPlan } from '../../src/state/layout';
import { NextTab } from '../../src/state/nextTab';
import { Picks } from '../../src/state/picks';
import { A, B, DAY, age, memoryLogger, tempDir } from '../helpers/home';
import { FakePlatform } from '../helpers/fakes';

const SCRIPT = '#!/bin/sh\nexec "$@"\n';

function deps(o: Partial<HealthDeps> = {}) {
  const home = tempDir();
  const layout = layoutFor(home);
  ensureLayout(layout);
  installLauncher(layout, SCRIPT);
  const wrapper: WrapperSetting = {
    global: layout.launcher,
    workspace: undefined,
    workspaceFolder: undefined,
  };
  const d: HealthDeps = {
    layout,
    launcherScript: SCRIPT,
    platform: new FakePlatform(),
    compat: new Compat(),
    wrapper: () => wrapper,
    setWrapper: (v) => {
      wrapper.global = v;
      return Promise.resolve();
    },
    claudeExtensionInstalled: () => true,
    claudeBinary: () => '/x/claude',
    ...o,
  };
  return { d, layout, wrapper };
}

test('health: all good says nothing', () => {
  assert.deepEqual(checkHealth(deps().d), []);
});

test('health: a missing launcher, an unset wrapper and loose permissions are repaired', async () => {
  const { d, layout, wrapper } = deps();
  fs.rmSync(layout.launcher);
  wrapper.global = undefined;
  fs.chmodSync(layout.root, 0o755);
  const checks = checkHealth(d);
  assert.deepEqual(
    checks.map((c) => [c.id, c.level]),
    [
      ['permissions', 'warning'],
      ['launcher', 'error'],
      ['wrapper-unset', 'error'],
    ],
  );
  const repaired = await repairAll(checks);
  assert.equal(repaired.length, 3);
  assert.deepEqual(checkHealth(d), []);
  assert.equal(wrapper.global, layout.launcher);
});

test('health: someone else’s wrapper, a workspace override, a missing Claude Code, paused features', () => {
  const compat = new Compat();
  const { d, wrapper } = deps({ compat, claudeExtensionInstalled: () => false });
  wrapper.global = '/usr/local/bin/their-wrapper';
  wrapper.workspace = '/elsewhere';
  for (let i = 0; i < 3; i++) compat.observe('liveSessions', 0, 1, 'no session id');
  const checks = checkHealth(d);
  assert.deepEqual(
    checks.map((c) => c.id),
    ['wrapper-foreign', 'wrapper-override', 'claude-extension', 'compat-liveSessions'],
  );
  assert.equal(checks.find((c) => c.id === 'wrapper-foreign')?.repair, undefined, 'never overwritten');
  assert.equal(checks.find((c) => c.id === 'claude-extension')?.action?.command, 'manyHats.showClaudeCode');
  assert.match(checks.find((c) => c.id === 'compat-liveSessions')?.title ?? '', /which sessions are open/);
  const noCli = deps({ claudeBinary: () => undefined });
  assert.deepEqual(
    checkHealth(noCli.d).map((c) => c.id),
    ['claude-cli'],
  );
  const linux = deps({ platform: Object.assign(new FakePlatform(), { supported: false, name: 'linux' }) });
  assert.deepEqual(
    checkHealth(linux.d).map((c) => c.id),
    ['platform'],
  );
});

test('health: a Many Hats launcher that’s gone is Many Hats’ own to repair; one still there isn’t', async () => {
  const { d, layout, wrapper } = deps();
  // The home folder was renamed (a new macOS account name) or the data moved to another Mac.
  const gone = path.join(tempDir(), 'old-name', '.many-hats', 'bin', 'launcher');
  wrapper.global = gone;
  const checks = checkHealth(d);
  assert.deepEqual(
    checks.map((c) => [c.id, c.level]),
    [['wrapper-stale', 'error']],
  );
  assert.ok(
    !checks[0]?.detail?.includes('old-name'),
    'the old home folder (an account name) stays out of reports',
  );
  assert.deepEqual(await repairAll(checks), [checks[0]?.title]);
  assert.equal(wrapper.global, layout.launcher);
  assert.deepEqual(checkHealth(d), []);

  // Another Many Hats launcher that's still there (a test sandbox's) is left alone like any other.
  const other = layoutFor(tempDir());
  ensureLayout(other);
  installLauncher(other, SCRIPT);
  wrapper.global = other.launcher;
  const foreign = checkHealth(d);
  assert.deepEqual(
    foreign.map((c) => c.id),
    ['wrapper-foreign'],
  );
  assert.equal(foreign[0]?.repair, undefined);
});

test('isStaleLauncher and wrapperPlan: an old path to this launcher, never another program', () => {
  const layout = layoutFor(tempDir());
  ensureLayout(layout);
  installLauncher(layout, SCRIPT);
  const gone = path.join(tempDir(), 'gone');
  assert.equal(isStaleLauncher(`${gone}/.many-hats/bin/launcher`, layout), true);
  assert.equal(isStaleLauncher(`${gone}//.many-hats/./bin/launcher`, layout), true, 'normalized');
  assert.equal(isStaleLauncher(layout.launcher, layout), false, 'this one');
  for (const notOurs of [
    '.many-hats/bin/launcher',
    `${gone}/many-hats/bin/launcher`,
    `${gone}/.many-hats/bin/launcher.sh`,
    `${gone}/.many-hats/launcher`,
    `${gone}/.many-hats/bin/launcher/`,
    '/usr/local/bin/their-wrapper',
  ])
    assert.equal(isStaleLauncher(notOurs, layout), false, notOurs);
  // This launcher by another path: a link left from a renamed home folder, or any link to the file.
  const oldHome = path.join(tempDir(), 'old-home');
  fs.symlinkSync(layout.home, oldHome);
  assert.equal(isStaleLauncher(`${oldHome}/.many-hats/bin/launcher`, layout), true, 'linked home');
  const linked = path.join(tempDir(), 'launcher-link');
  fs.symlinkSync(layout.launcher, linked);
  assert.equal(isStaleLauncher(linked, layout), true, 'linked file');
  // Another Many Hats launcher that's still there (a test sandbox's) isn't this one's.
  const other = layoutFor(tempDir());
  ensureLayout(other);
  installLauncher(other, SCRIPT);
  assert.equal(isStaleLauncher(other.launcher, layout), false, 'another, still there');
  assert.equal(isOwnWrapper(layout.launcher, layout), true);
  assert.equal(isOwnWrapper(`${gone}/.many-hats/bin/launcher`, layout), true);
  assert.equal(isOwnWrapper('/usr/local/bin/their-wrapper', layout), false);

  // At start-up: set it when unset or stale, never touch another program's.
  assert.equal(wrapperPlan(layout.launcher, layout), 'ours');
  assert.equal(wrapperPlan(undefined, layout), 'set');
  assert.equal(wrapperPlan(`${gone}/.many-hats/bin/launcher`, layout), 'set');
  assert.equal(wrapperPlan(linked, layout), 'set');
  assert.equal(wrapperPlan('/usr/local/bin/their-wrapper', layout), 'foreign');
  assert.equal(wrapperPlan(other.launcher, layout), 'foreign');
});

test('diagnostics: versions, checks and launcher decisions, with no emails, tokens, home or account names', () => {
  const home = '/Users/someone';
  const report = diagnosticsReport(
    {
      extensionVersion: '0.9.0',
      editor: { name: 'Cursor', version: '1.105.0' },
      os: { platform: 'darwin', release: '27.2.0', arch: 'arm64' },
      claudeExtensionVersion: '2.1.319',
      cliVersion: '2.1.319 (Claude Code)',
      layoutVersion: 1,
      wrapper: { global: `${home}/.many-hats/bin/launcher`, workspace: '/their', workspaceFolder: undefined },
      launcherPath: `${home}/.many-hats/bin/launcher`,
      accounts: { names: ['acme-client', 'personal'], signedIn: 2 },
      assignments: 12,
      runningTabs: 3,
      health: [
        { id: 'x', level: 'warning', title: 'Something for me@example.com', detail: `at ${home}/.many-hats` },
      ],
      compat: [{ feature: 'usage', detail: 'no usage windows', since: 0 }],
      launcherLog: [
        `2026-11-06T22:00:00Z pid=1 session=${A} account=acme-client via=assignment`,
        'removed=CLAUDE_CODE_OAUTH_TOKEN token=sk-ant-oat01-abcdefgh',
      ],
    },
    home,
  );
  assert.match(report, /Many Hats: 0\.9\.0/);
  assert.match(report, /global Many Hats launcher, workspace another program, folder unset/);
  assert.match(report, /account=account-1 via=assignment/);
  assert.doesNotMatch(report, /acme-client|me@example\.com|sk-ant-oat01-abcdefgh|\/Users\/someone/);
  assert.match(report, /usage: no usage windows/);
  const empty = diagnosticsReport({
    extensionVersion: '1',
    editor: { name: 'Code', version: '1' },
    os: { platform: 'darwin', release: '1', arch: 'x64' },
    claudeExtensionVersion: undefined,
    cliVersion: undefined,
    layoutVersion: undefined,
    wrapper: { global: undefined, workspace: undefined, workspaceFolder: undefined },
    launcherPath: '/l',
    accounts: { names: [], signedIn: 0 },
    assignments: 0,
    runningTabs: 0,
    health: [],
    compat: [],
    launcherLog: [],
  });
  assert.match(empty, /all checks pass[\s\S]*no issues[\s\S]*\(none\)/);
  const stale = diagnosticsReport({
    extensionVersion: '1',
    editor: { name: 'Code', version: '1' },
    os: { platform: 'darwin', release: '1', arch: 'x64' },
    claudeExtensionVersion: undefined,
    cliVersion: undefined,
    layoutVersion: undefined,
    wrapper: {
      global: '/Users/old/.many-hats/bin/launcher',
      workspace: undefined,
      workspaceFolder: undefined,
    },
    launcherPath: '/l',
    accounts: { names: [], signedIn: 0 },
    assignments: 0,
    runningTabs: 0,
    health: [{ id: 'wrapper-stale', level: 'error', title: 'gone' }],
    compat: [],
    launcherLog: [],
  });
  assert.match(stale, /global an old Many Hats launcher path, workspace unset/);
  assert.doesNotMatch(stale, /\/Users\/old/);
});

test('tailLines: the last lines of a big log, without a cut first line', () => {
  const dir = tempDir();
  const file = path.join(dir, 'log');
  fs.writeFileSync(file, Array.from({ length: 5000 }, (_, i) => `line ${i}`).join('\n') + '\n');
  assert.deepEqual(tailLines(file, 3), ['line 4997', 'line 4998', 'line 4999']);
  assert.deepEqual(tailLines(path.join(dir, 'missing'), 3), []);
});

test('housekeeping: forgets records of sessions that are gone, sweeps what crashes left', () => {
  const home = tempDir();
  const layout = layoutFor(home);
  const claudeDir = path.join(home, '.claude');
  fs.mkdirSync(path.join(claudeDir, 'projects', 'x'), { recursive: true });
  fs.writeFileSync(path.join(claudeDir, 'projects', 'x', `${B}.jsonl`), '');
  const assignments = new Assignments(layout.assignmentsDir, () => true);
  const archive = new Archive(layout.archiveDir);
  const nextTab = new NextTab(layout.nextDir);
  const picks = new Picks(layout.picksDir);
  assignments.set(A, 'default', 'observed');
  assignments.set(B, 'default', 'observed');
  age(path.join(layout.assignmentsDir, A), 10 * DAY);
  archive.set(A, true);
  nextTab.arm(1, 'default');
  age(nextTab.file(1), DAY);
  const log = memoryLogger();
  housekeeping({ claudeDir, assignments, archive, nextTab, picks, log });
  assert.deepEqual([...assignments.list().keys()], [B]);
  assert.equal(archive.list().size, 0);
  assert.equal(nextTab.isArmed(1), false);
  assert.match(log.lines.join('\n'), /forgot the accounts of 1 session/);
  // Can't read the projects folder: forget nothing.
  fs.rmSync(path.join(claudeDir, 'projects'), { recursive: true });
  age(path.join(layout.assignmentsDir, B), 10 * DAY);
  housekeeping({ claudeDir, assignments, archive, nextTab, picks, log });
  assert.deepEqual([...assignments.list().keys()], [B]);
});
