/**
 * The sidebar's bulk actions on several checked sessions: one question before (a delete, or opening
 * many tabs), one report after. What each does to the sessions is in services/bulk.ts.
 */
import * as vscode from 'vscode';
import type { App } from '../app';
import { signIn } from './accounts';
import { extraOrUndefined } from '../../core/ids';
import { UserError } from '../../core/errors';
import {
  archiveMany,
  copyMany,
  deleteMany,
  moveMany,
  openMany,
  type BulkTarget,
  type Failure,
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
  const out = await moveMany(app.sessions, targets, account);
  app.refresh();
  reportFailures('move', out.failed);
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
