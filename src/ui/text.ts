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
