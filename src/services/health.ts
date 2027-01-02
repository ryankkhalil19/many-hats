/**
 * Self-checks: everything Many Hats needs to route tabs correctly, each with a repair when one is
 * safe to make. Run at startup (repairs applied), on demand ("Check and Repair Setup"), and shown
 * in the sidebar when something needs attention.
 */
import * as fs from 'node:fs';
import { installLauncher, launcherStatus } from './launcher';
import type { Refusal } from './refusals';
import { isStaleLauncher, type Layout } from '../state/layout';
import { FEATURE_LABELS, type Compat } from '../claude/compat';
import { statOrUndefined } from '../infra/fsx';
import type { Platform } from '../platform/types';

export type HealthLevel = 'ok' | 'warning' | 'error';

export interface HealthCheck {
  id: string;
  level: HealthLevel;
  title: string;
  detail?: string;
  /** A repair that's safe to make without asking. */
  repair?: () => Promise<void>;
  /** A command the user can run to deal with it (an id the UI knows), for one session if it names one. */
  action?: { label: string; command: string; session?: string };
  /** What the diagnostics report says instead of the title and detail, when those name something private. */
  report?: string;
}

/** claudeCode.claudeProcessWrapper as set at each level. */
export interface WrapperSetting {
  global: string | undefined;
  workspace: string | undefined;
  workspaceFolder: string | undefined;
}

export interface HealthDeps {
  layout: Layout;
  launcherScript: string;
  platform: Platform;
  compat: Compat;
  wrapper: () => WrapperSetting;
  setWrapper: (value: string) => Promise<void>;
  claudeExtensionInstalled: () => boolean;
  claudeBinary: () => string | undefined;
  /** Sessions Claude Code refuses to continue where they are, as the sidebar last found them. */
  refusals?: () => readonly Refusal[];
}

export function checkHealth(deps: HealthDeps): HealthCheck[] {
  const { layout, launcherScript, platform, compat } = deps;
  const checks: HealthCheck[] = [];

  if (!platform.supported) {
    checks.push({
      id: 'platform',
      level: 'error',
      title: `Many Hats works on macOS and Linux (this is ${platform.name}).`,
      ...(platform.name === 'win32'
        ? {
            detail:
              'On Windows, it works in a WSL window: open your folder in WSL and install Many Hats there.',
          }
        : {}),
    });
    return checks;
  }

  const root = statOrUndefined(layout.root);
  if (root && (root.mode & 0o077) !== 0) {
    checks.push({
      id: 'permissions',
      level: 'warning',
      title: 'The Many Hats data folder is readable by other users.',
      detail: `${layout.root} should be private (700).`,
      repair: () => Promise.resolve(fs.chmodSync(layout.root, 0o700)),
    });
  }

  const status = launcherStatus(layout, launcherScript);
  if (status !== 'ok') {
    checks.push({
      id: 'launcher',
      level: 'error',
      title:
        status === 'missing'
          ? 'The Many Hats launcher is missing.'
          : 'The Many Hats launcher is out of date.',
      detail:
        'Claude Code tabs resumed after a reload may start on the wrong account until it’s reinstalled.',
      repair: () => Promise.resolve(void installLauncher(layout, launcherScript)),
    });
  }

  const w = deps.wrapper();
  if (w.global !== layout.launcher) {
    if (w.global && isStaleLauncher(w.global, layout)) {
      checks.push({
        id: 'wrapper-stale',
        level: 'error',
        title: 'Claude Code’s process wrapper points at an old path to the Many Hats launcher.',
        // Not the old path itself: its home folder names the old account, which redaction can't know.
        detail: `claudeCode.claudeProcessWrapper is a path from before the home folder was renamed or moved. Repairing points it at ${layout.launcher}.`,
        repair: () => deps.setWrapper(layout.launcher),
      });
    } else if (w.global) {
      checks.push({
        id: 'wrapper-foreign',
        level: 'warning',
        title: 'Claude Code’s process wrapper is set to another program.',
        detail: `claudeCode.claudeProcessWrapper is ${w.global}. Many Hats leaves it alone, so tabs resumed after a reload start on the account for new tabs instead of their own.`,
      });
    } else {
      checks.push({
        id: 'wrapper-unset',
        level: 'error',
        title: 'Claude Code isn’t set to start tabs through Many Hats.',
        detail: 'Resumed tabs start on the account for new tabs instead of their own.',
        repair: () => deps.setWrapper(layout.launcher),
      });
    }
  }
  const override = w.workspaceFolder ?? w.workspace;
  if (override !== undefined && override !== layout.launcher) {
    checks.push({
      id: 'wrapper-override',
      level: 'warning',
      title: 'This workspace’s settings override Claude Code’s process wrapper.',
      detail: `claudeCode.claudeProcessWrapper is set to "${override}" in this workspace, so tabs here don’t start through Many Hats.`,
    });
  }

  if (!deps.claudeExtensionInstalled()) {
    checks.push({
      id: 'claude-extension',
      level: 'warning',
      title: 'The Claude Code extension isn’t installed.',
      detail: 'Many Hats runs Claude Code tabs on your accounts; install Claude Code to use it.',
      action: { label: 'Show Claude Code', command: 'manyHats.showClaudeCode' },
    });
  } else if (!deps.claudeBinary()) {
    checks.push({
      id: 'claude-cli',
      level: 'warning',
      title: 'The Claude Code CLI wasn’t found.',
      detail: 'Signing accounts in and out needs it. Update the Claude Code extension.',
    });
  }

  for (const issue of compat.issues()) {
    checks.push({
      id: `compat-${issue.feature}`,
      level: 'warning',
      title: `Claude Code changed something Many Hats reads: ${FEATURE_LABELS[issue.feature]} is paused.`,
      detail: `${issue.detail}. Many Hats stops acting on it rather than guess. An update to Many Hats will fix this; collecting diagnostics helps.`,
      action: { label: 'Collect Diagnostics', command: 'manyHats.collectDiagnostics' },
    });
  }

  for (const r of deps.refusals?.() ?? []) checks.push(refusalCheck(r));
  return checks;
}

const REFUSED = 'refused-';

/**
 * A session Claude Code refuses to continue on the account it's on. Never repaired without asking:
 * moving it back changes which account's usage it spends, so it's offered as an action.
 */
export function refusalCheck(r: Refusal): HealthCheck {
  const said =
    'Claude Code saved the reply “Nothing was sent: this session can’t continue on your current sign-in.”';
  const copy = `To keep it on ${r.on}, use “Continue in a copy” in its tab, or Copy to Account, then archive this one to clear this notice.`;
  const when = r.at ? `, at ${r.at}` : '';
  const why = r.reason ? `, reason ${r.reason}` : '';
  if (r.owner === undefined)
    return {
      id: `${REFUSED}${r.id}`,
      level: 'error',
      title: `Claude Code won’t continue “${r.title}” on ${r.on}.`,
      detail: `${said} It began on another sign-in, which isn’t one of the accounts signed in here. ${copy}`,
      // Account names must end at a space, comma or bracket for the report to anonymize them.
      report: `Claude Code refused session ${r.id} on ${r.on}, and it began on a sign-in that isn’t one of these accounts (refused${when}${why}).`,
    };
  return {
    id: `${REFUSED}${r.id}`,
    level: 'error',
    title: `Claude Code won’t continue “${r.title}” on ${r.on}. It began on ${r.owner}.`,
    detail: `${said} Moving it back to ${r.owner} lets it continue. ${copy}`,
    action: { label: 'Move Back', command: 'manyHats.moveBack', session: r.id },
    report: `Claude Code refused session ${r.id} on ${r.on}, and it began on ${r.owner} (refused${when}${why}).`,
  };
}

export function isRefusalCheck(c: HealthCheck): boolean {
  return c.id.startsWith(REFUSED);
}

/** Apply every safe repair. @returns the titles of what was repaired */
export async function repairAll(checks: readonly HealthCheck[]): Promise<string[]> {
  const done: string[] = [];
  for (const c of checks) {
    if (!c.repair) continue;
    await c.repair();
    done.push(c.title);
  }
  return done;
}
