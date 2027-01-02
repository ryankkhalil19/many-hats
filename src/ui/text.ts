/** User-facing text that appears in more than one place. Product names stay out of reach of templates. */
import * as os from 'node:os';
import * as path from 'node:path';
import { DEFAULT_ACCOUNT } from '../core/ids';
import type { Failure } from '../services/bulk';

export const PRODUCT = 'Many Hats';
export const ISSUES_URL = 'https://github.com/ryankkhalil19/many-hats/issues/new?template=bug_report.yml';
export const USAGE_PAGE = 'https://claude.ai/settings/usage';
export const CLAUDE_EXTENSION_ID = 'anthropic.claude-code';
export const OPEN_CLAUDE_TAB = 'claude-vscode.editor.open';

export function label(name: string | undefined): string {
  return name ?? DEFAULT_ACCOUNT;
}

/** A path with the home folder shown as ~. */
export function tildify(p: string, home = os.homedir()): string {
  return p === home || p.startsWith(home + path.sep) ? `~${p.slice(home.length)}` : p;
}

export const notSignedIn = (name: string): string =>
  `"${name}" isn't signed in yet. Sign in before opening a Claude Code tab on it.`;

/** "1 session", "3 sessions". */
export const sessionsText = (n: number): string => `${n} session${n === 1 ? '' : 's'}`;

/** The titles, one per line, the first few of them. */
export function titleList(titles: readonly string[], max = 8): string {
  const shown = titles.slice(0, max).map((t) => `• ${t}`);
  if (titles.length > max) shown.push(`…and ${titles.length - max} more`);
  return shown.join('\n');
}

/** What failed, in a line or a few: one reason if they all failed for the same one. */
export function failureText(verb: string, failed: readonly Failure[]): string {
  const reasons = new Set(failed.map((f) => f.why));
  if (reasons.size === 1) return `Couldn't ${verb} ${sessionsText(failed.length)}: ${failed[0]?.why ?? ''}`;
  const lines = failed.slice(0, 3).map((f) => `"${f.title}": ${f.why}`);
  if (failed.length > 3) lines.push(`and ${failed.length - 3} more`);
  return `Couldn't ${verb} ${sessionsText(failed.length)}. ${lines.join('; ')}`;
}

/** "1 conversation" or "2 conversations". */
function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * What removing an account does, for the dialog that asks first.
 * @param dir its folder, for people
 */
export function removalDetail(
  name: string,
  dir: string,
  impact: { conversations: number; windows: number; busy: number },
): string {
  const { conversations, windows, busy } = impact;
  const one = (n: number, singular: string, plural: string): string => (n === 1 ? singular : plural);
  return [
    `This signs it out on this computer and moves ${dir} to the Trash.`,
    'Conversations, settings and CLAUDE.md live in ~/.claude and stay.',
    conversations
      ? `${count(conversations, 'conversation')} ${one(conversations, 'belongs', 'belong')} to it. ${one(conversations, 'It’ll', 'They’ll')} stop reopening on ${name} and start on the window’s account for new tabs.`
      : '',
    windows
      ? `New tabs in ${count(windows, 'window')} start on it. They’ll start on the default account instead.`
      : '',
    busy
      ? `${count(busy, 'Claude process', 'Claude processes')} ${one(busy, 'runs', 'run')} on it right now, in this or another window. Close ${one(busy, 'that tab', 'those tabs')} first or ${one(busy, 'it stops', 'they stop')} working.`
      : '',
    'If it’s signed out or its usage looks old, Sign In Again or Refresh Usage fixes that and keeps all of this.',
  ]
    .filter(Boolean)
    .join(' ');
}
