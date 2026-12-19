/**
 * The sidebar's bulk actions on several checked sessions: one question before (a delete, or opening
 * many tabs), one report after. What each does to the sessions is in services/bulk.ts.
 */
import * as vscode from 'vscode';
import type { App } from '../app';
import { localFolders } from '../host';
import { loginsOf, scanRefusals } from '../refusals';
import { signIn } from './accounts';
import { extraOrUndefined } from '../../core/ids';
import { UserError } from '../../core/errors';
import {
  archiveMany,
  copiesToMove,
  copyMany,
  deleteMany,
  moveMany,
  openMany,
  type BulkTarget,
  type Failure,
  type MoveManyOutcome,
} from '../../services/bulk';
import type { BulkMessage } from '../../shared/protocol';
import { failureText, sessionsText, titleList } from '../text';

/** Opening more tabs than this at once asks first. */
const ASK_BEFORE_OPENING = 5;

const reloadWindow = (): Thenable<unknown> => vscode.commands.executeCommand('workbench.action.reloadWindow');

function reportFailures(verb: string, failed: readonly Failure[]): void {
  if (failed.length) void vscode.window.showErrorMessage(failureText(verb, failed));
}

const done = (text: string): void => void vscode.window.setStatusBarMessage(text, 4000);

/**
 * Carries out a bulk action on the sessions this window lists.
 * @returns true when nothing changed, so the sidebar needn't be updated
 */
export async function runBulk(app: App, m: BulkMessage, targets: readonly BulkTarget[]): Promise<boolean> {
  if (!targets.length) throw new UserError('Those sessions aren’t in this window’s list any more.');
  const n = targets.length;
  switch (m.action) {
    case 'copyIds':
      await vscode.env.clipboard.writeText(targets.map((t) => t.id).join('\n'));
      done(`${n} session IDs copied`);
      return true;
    case 'archive':
    case 'unarchive': {
      archiveMany(app.sessions, targets, m.action === 'archive');
      done(`${m.action === 'archive' ? 'Archived' : 'Unarchived'} ${sessionsText(n)}`);
      return false;
    }
    case 'open':
      return openAll(app, targets);
    case 'delete':
      return deleteAll(app, targets);
    case 'move':
      await moveAll(app, targets, m.account);
      return false;
    case 'copy':
      await copyAll(app, targets, m.account);
      return false;
  }
}

async function openAll(app: App, targets: readonly BulkTarget[]): Promise<boolean> {
  if (targets.length > ASK_BEFORE_OPENING) {
    const go = await vscode.window.showWarningMessage(
      `Open ${sessionsText(targets.length)} in tabs?`,
      { modal: true, detail: 'Each one starts Claude Code in its own tab, on its own account.' },
      'Open',
    );
    if (go !== 'Open') return true;
  }
  const out = await openMany(app.sessions, targets);
  app.refresh();
  if (out.elsewhere.length)
    void vscode.window.showWarningMessage(
      `${out.elsewhere.length === 1 ? `"${out.elsewhere[0] ?? ''}" is` : `${out.elsewhere.length} of them are`} open in another window. Switch to that window to use ${out.elsewhere.length === 1 ? 'it' : 'them'}.`,
    );
  reportFailures('open', out.failed);
  return false;
}

async function deleteAll(app: App, targets: readonly BulkTarget[]): Promise<boolean> {
  const closed = targets.filter((t) => !t.running);
  const open = targets.length - closed.length;
  if (!closed.length)
    throw new UserError(
      `${targets.length === 1 ? 'That session is' : 'Those sessions are'} open. Close their tabs (and stop any that are working) before deleting them.`,
    );
  const go = await vscode.window.showWarningMessage(
    `Delete ${sessionsText(closed.length)}?`,
    {
      modal: true,
      detail: [
        titleList(closed.map((t) => t.title)),
        'Their conversations, file history and session data go to the Trash, so you can still restore them from there.',
        open
          ? `${sessionsText(open)} ${open === 1 ? 'is' : 'are'} open and kept: close ${open === 1 ? 'its tab' : 'their tabs'} to delete ${open === 1 ? 'it' : 'them'}.`
          : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
    },
    'Delete',
  );
  if (go !== 'Delete') return true;
  const out = await deleteMany(app.sessions, closed);
  done(`Deleted ${sessionsText(out.deleted.length)}`);
  reportFailures('delete', out.failed);
  return false;
}

async function moveAll(app: App, targets: readonly BulkTarget[], account: string): Promise<void> {
  const login = loginsOf(app).find((l) => l.account === account);
  const copies = copiesToMove(targets, login);
  const out = copies
    ? await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Moving ${sessionsText(targets.length)} to ${account}`,
          cancellable: true,
        },
        (progress, token) =>
          moveMany(app.sessions, targets, account, login, {
            before: (t, i) =>
              progress.report({
                message: `copying "${t.title}" (${i + 1} of ${copies})`,
                increment: i ? 100 / copies : 0,
              }),
            stop: () => token.isCancellationRequested,
          }),
      )
    : await moveMany(app.sessions, targets, account, login);
  scanRefusals(app, localFolders());
  app.refresh();
  reportFailures('move', out.failed);
  reportCopies(out, account);
  if (!out.moved) return;
  if (!out.signedIn)
    void vscode.window.showWarningMessage(
      `"${account}" isn't signed in yet. Sign in to it before ${out.moved === 1 ? 'that session' : 'those sessions'} next start.`,
    );
  if (out.here.length) {
    const go = await vscode.window.showInformationMessage(
      `Moved ${sessionsText(out.moved)} to "${account}". ${out.here.length === 1 ? 'One is' : `${out.here.length} are`} open here and move${out.here.length === 1 ? 's' : ''} when ${out.here.length === 1 ? 'it restarts' : 'they restart'}. Reload the window to move ${out.here.length === 1 ? 'it' : 'them'} now? Claude Code tabs here restart and pick up where they were.`,
      'Reload Window',
    );
    if (go) await reloadWindow();
  } else if (out.elsewhere.length) {
    void vscode.window.showInformationMessage(
      `Moved ${sessionsText(out.moved)} to "${account}". ${out.elsewhere.length === 1 ? 'One is' : `${out.elsewhere.length} are`} open in another window and move${out.elsewhere.length === 1 ? 's' : ''} when ${out.elsewhere.length === 1 ? 'its tab restarts' : 'their tabs restart'}.`,
    );
  } else {
    done(`Moved ${sessionsText(out.moved)} to ${account}`);
  }
}

/** What happened to the ones that move as copies (they belong to another login). */
function reportCopies(out: MoveManyOutcome, account: string): void {
  const lines: string[] = [];
  const n = out.copied.length;
  if (n)
    lines.push(
      `Moved ${sessionsText(n)} to "${account}" as ${n === 1 ? 'a copy' : 'copies'}: Claude Code ties a conversation to the login it began on, so it copied ${n === 1 ? 'it' : 'them'} there (with new session IDs) and the original${n === 1 ? '' : 's'} went to the Trash.`,
    );
  if (out.stopped) lines.push('Stopped before the rest.');
  const named = (titles: readonly string[]): string =>
    titles.length === 1 ? `"${titles[0] ?? ''}"` : sessionsText(titles.length);
  const one = (titles: readonly string[], a: string, many: string): string =>
    titles.length === 1 ? a : many;
  if (out.compacted.length)
    lines.push(
      `${named(out.compacted)} ${one(out.compacted, 'was', 'were')} compacted: messages from before the last compaction aren’t in ${one(out.compacted, 'the copy', 'the copies')}, only in ${one(out.compacted, 'the original', 'the originals')}, in the Trash.`,
    );
  if (out.open.length)
    lines.push(
      `${named(out.open)} ${one(out.open, 'is', 'are')} open, so ${one(out.open, 'it was', 'they were')} left as ${one(out.open, 'it is', 'they are')}: close ${one(out.open, 'its tab', 'their tabs')}, then move ${one(out.open, 'it', 'them')}.`,
    );
  if (out.kept.length)
    lines.push(
      `${named(out.kept)} ${one(out.kept, 'is', 'are')} on "${account}" now, but ${one(out.kept, 'the original', 'the originals')} couldn’t go to the Trash: delete ${one(out.kept, 'it', 'them')} from the old account.`,
    );
  if (!lines.length) return;
  if (out.open.length || out.kept.length) void vscode.window.showWarningMessage(lines.join(' '));
  else void vscode.window.showInformationMessage(lines.join(' '));
}

async function copyAll(app: App, targets: readonly BulkTarget[], account: string): Promise<void> {
  const n = targets.length;
  const out = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Copying ${sessionsText(n)} to ${account}`,
      cancellable: true,
    },
    (progress, token) =>
      copyMany(app.sessions, targets, account, {
        before: (t, i) =>
          progress.report({ message: `"${t.title}" (${i + 1} of ${n})`, increment: i ? 100 / n : 0 }),
        stop: () => token.isCancellationRequested,
      }),
  );
  app.refresh();
  reportFailures('copy', out.failed);
  const made = out.copies.length;
  if (!made) return;
  const stopped = out.stopped ? ` Stopped before the other ${n - made - out.failed.length}.` : '';
  if (out.copies.some((c) => !c.signedIn)) {
    const go = await vscode.window.showWarningMessage(
      `Copied ${sessionsText(made)} to "${account}", which isn't signed in yet. Sign in to it, then open them.${stopped}`,
      'Sign In',
    );
    if (go) signIn(app, extraOrUndefined(account));
    return;
  }
  void vscode.window.showInformationMessage(
    `Copied ${sessionsText(made)} to "${account}". Each copy is named after its original, with "(copy)" at the end; the originals stay as they are.${stopped}`,
  );
}
