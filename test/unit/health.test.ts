import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';
import { Compat } from '../../src/claude/compat';
import { diagnosticsReport, tailLines } from '../../src/services/diagnostics';
import {
  checkHealth,
  isRefusalCheck,
  repairAll,
  type HealthDeps,
  type WrapperSetting,
} from '../../src/services/health';
import { moveKind, ownerAccount, Refusals, refusalOf, type Login } from '../../src/services/refusals';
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
  const windows = deps({ platform: Object.assign(new FakePlatform(), { supported: false, name: 'win32' }) });
  const unsupported = checkHealth(windows.d);
  assert.deepEqual(
    unsupported.map((c) => c.id),
    ['platform'],
  );
  assert.match(unsupported[0]?.detail ?? '', /WSL/);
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

test('refusals: a session Claude Code refused needs attention only where moving it back can help', () => {
  const accountOf: Login[] = [{ account: 'build', accountUuid: 'aaaaaaaa-0000-4000-8000-000000000001' }];
  const s = {
    id: A,
    title: 'UI audit',
    owner: 'aaaaaaaa-0000-4000-8000-000000000001',
    refusal: { at: '2026-12-18T23:36:19.670Z', reason: 'session_owner_profile' },
  };
  assert.equal(
    refusalOf({ ...s, refusal: undefined }, { assigned: 'dev', fallback: 'default' }, accountOf),
    undefined,
  );
  assert.deepEqual(refusalOf(s, { assigned: 'dev', fallback: 'default' }, accountOf), {
    id: A,
    title: 'UI audit',
    on: 'dev',
    owner: 'build',
    reason: 'session_owner_profile',
    at: '2026-12-18T23:36:19.670Z',
  });
  assert.equal(
    refusalOf(s, { running: 'dev', assigned: 'dev', fallback: 'default' }, accountOf)?.on,
    'dev',
    'open and refused where it runs',
  );
  assert.equal(
    refusalOf(s, { running: 'dev', assigned: 'build', fallback: 'default' }, accountOf),
    undefined,
    'already moved back: it goes there when its tab restarts',
  );
  assert.equal(
    refusalOf(s, { assigned: 'build', fallback: 'default' }, accountOf),
    undefined,
    'on the account it began on: a move can’t help',
  );
  assert.equal(refusalOf(s, { fallback: 'dev' }, accountOf)?.on, 'dev', 'unassigned: where it would start');
  const stranger = refusalOf(
    { ...s, owner: 'ffffffff-0000-4000-8000-000000000009' },
    { assigned: 'dev', fallback: 'default' },
    accountOf,
  );
  assert.equal(stranger?.owner, undefined, 'it began on a sign-in that isn’t one of these accounts');
  assert.equal(stranger?.on, 'dev');
  const unowned = refusalOf(
    { id: A, title: 'x', refusal: {} },
    { assigned: 'dev', fallback: 'default' },
    accountOf,
  );
  assert.deepEqual(unowned, { id: A, title: 'x', on: 'dev' });
  const book = new Refusals();
  assert.deepEqual(book.list(), []);
  assert.ok(unowned);
  let changes = 0;
  const stop = book.onChange(() => changes++);
  book.set([unowned]);
  assert.deepEqual(book.list(), [unowned]);
  book.set([{ ...unowned }]);
  assert.equal(changes, 1, 'told only when the list changes');
  book.set([]);
  assert.equal(changes, 2);
  stop();
  book.set([unowned]);
  assert.equal(changes, 2, 'not after it stops listening');
});

test('refusals: the owner is the account signed in to that login, in that organization', () => {
  const U = 'aaaaaaaa-0000-4000-8000-000000000001';
  const personal = 'dddddddd-0000-4000-8000-000000000001';
  const team = 'eeeeeeee-0000-4000-8000-000000000002';
  const both: Login[] = [
    { account: 'default', accountUuid: U, orgUuid: personal },
    { account: 'work', accountUuid: U, orgUuid: team },
    { account: 'other', accountUuid: 'ffffffff-0000-4000-8000-000000000003' },
  ];
  assert.equal(ownerAccount(both, U, team), 'work', 'one login, two organizations: the one it began in');
  assert.equal(ownerAccount(both, U, personal), 'default');
  assert.equal(ownerAccount(both, U), undefined, 'the transcript doesn’t say which: ambiguous');
  assert.equal(
    ownerAccount(both, U, 'cccccccc-0000-4000-8000-000000000009'),
    undefined,
    'neither organization',
  );
  assert.equal(
    ownerAccount(both, 'ffffffff-0000-4000-8000-000000000003', team),
    'other',
    'that account’s organization unknown',
  );
  assert.equal(ownerAccount([{ account: 'work', accountUuid: U }], U, team), 'work');
  assert.equal(ownerAccount([], U, team), undefined);
  const refused = { id: A, title: 'x', owner: U, ownerOrg: team, refusal: {} };
  assert.equal(
    refusalOf(refused, { assigned: 'default', fallback: 'default' }, both)?.owner,
    'work',
    'refused on the same login’s other organization: move it back to the one it began in',
  );
  assert.equal(refusalOf(refused, { assigned: 'work', fallback: 'default' }, both), undefined);
});

test('moves: assigned only to the login a session belongs to, or when it has no owner; otherwise a copy', () => {
  const U = 'aaaaaaaa-0000-4000-8000-000000000001';
  const team = 'eeeeeeee-0000-4000-8000-000000000002';
  const work: Login = { account: 'work', accountUuid: U, orgUuid: team };
  assert.equal(moveKind({}, work), 'assign', 'no owner yet: nothing for Claude Code to refuse');
  assert.equal(moveKind({}, undefined), 'assign', 'and the account needn’t be signed in');
  assert.equal(moveKind({ owner: U, ownerOrg: team }, work), 'assign', 'its own login: same session');
  assert.equal(moveKind({ owner: U }, work), 'assign', 'the transcript doesn’t name an organization');
  assert.equal(moveKind({ owner: U, ownerOrg: team }, { account: 'work', accountUuid: U }), 'assign');
  assert.equal(
    moveKind({ owner: U, ownerOrg: 'dddddddd-0000-4000-8000-000000000003' }, work),
    'copy',
    'the same login in another organization is another owner',
  );
  assert.equal(moveKind({ owner: 'ffffffff-0000-4000-8000-000000000003' }, work), 'copy');
  assert.equal(moveKind({ owner: U }, undefined), 'signIn', 'a copy needs the account signed in');
});

test('refusals: a check that offers Move Back, never repaired on its own, reported without the title', () => {
  const r = {
    id: A,
    title: 'Acme launch plan',
    on: 'dev',
    owner: 'build',
    at: '2026-12-18T23:36:19Z',
    reason: 'session_owner_profile',
  };
  const { d } = deps({ refusals: () => [r, { id: B, title: 'Side project', on: 'acme-client' }] });
  const checks = checkHealth(d);
  assert.deepEqual(
    checks.map((c) => [c.id, c.level, isRefusalCheck(c)]),
    [
      [`refused-${A}`, 'error', true],
      [`refused-${B}`, 'error', true],
    ],
  );
  const [back, other] = checks;
  assert.equal(back?.title, 'Claude Code won’t continue “Acme launch plan” on dev. It began on build.');
  assert.match(
    back?.detail ?? '',
    /Moving it back to build lets it continue\. To keep it on dev, use “Continue in a copy”/,
  );
  assert.match(back?.detail ?? '', /then archive this one to clear this notice\.$/);
  assert.deepEqual(back?.action, { label: 'Move Back', command: 'manyHats.moveBack', session: A });
  assert.equal(back?.repair, undefined, 'moving changes which account’s usage it spends: the user decides');
  assert.equal(other?.title, 'Claude Code won’t continue “Side project” on acme-client.');
  assert.equal(other?.action, undefined, 'nowhere to move it back to');
  assert.match(other?.detail ?? '', /isn’t one of the accounts signed in here/);
  assert.equal(isRefusalCheck({ id: 'launcher', level: 'error', title: '' }), false);
  const report = diagnosticsReport({
    extensionVersion: '1',
    editor: { name: 'Code', version: '1' },
    os: { platform: 'darwin', release: '1', arch: 'x64' },
    claudeExtensionVersion: undefined,
    cliVersion: undefined,
    layoutVersion: undefined,
    wrapper: { global: undefined, workspace: undefined, workspaceFolder: undefined },
    launcherPath: '/l',
    accounts: { names: ['acme-client', 'build', 'dev'], signedIn: 3 },
    assignments: 0,
    runningTabs: 0,
    health: checks,
    compat: [],
    launcherLog: [],
  });
  assert.match(
    report,
    new RegExp(
      `\\[error\\] Claude Code refused session ${A} on account-3, and it began on account-2 \\(refused, at 2026-12-18T23:36:19Z, reason session_owner_profile\\)\\.`,
    ),
  );
  assert.match(
    report,
    new RegExp(
      `refused session ${B} on account-1, and it began on a sign-in that isn’t one of these accounts \\(refused\\)`,
    ),
  );
  assert.doesNotMatch(report, /Acme launch plan|Side project|acme-client/);
});
