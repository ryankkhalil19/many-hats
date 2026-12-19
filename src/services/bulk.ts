/**
 * Several sessions at once: open, archive, delete, move or copy each of them, with one outcome for
 * all, so the UI asks once and reports once. A session that fails doesn't stop the rest: its
 * failure is in the outcome. They're done one at a time, in the order given (the list's order).
 */
import { defaultCopyName } from '../claude/fork';
import { errorText, UserError } from '../core/errors';
import { moveKind, type Login } from './refusals';
import type { CopyOutcome, SessionService } from './sessions';

/** A session to act on, as the sidebar lists it. */
export interface BulkTarget {
  id: string;
  title: string;
  /** The window's folder it runs in: where a copy is made. */
  folder: string;
  /** The project folder holding its transcript: what a delete clears. */
  projectFolder: string;
  /** Open in a tab, here or in another window. */
  running: boolean;
  /** The login its transcript says it belongs to, and that login's organization (lower case). */
  owner?: string | undefined;
  ownerOrg?: string | undefined;
}

export interface Failure {
  title: string;
  why: string;
}

export interface OpenManyOutcome {
  opened: number;
  /** Open in another window: left there. */
  elsewhere: string[];
  failed: Failure[];
}

export interface DeleteManyOutcome {
  deleted: string[];
  /** Open: kept, as a single delete would refuse them. */
  open: string[];
  failed: Failure[];
}

export interface MoveManyOutcome {
  /** Now on that account, or on their way to it. */
  moved: number;
  /** Open in this window or another: they move when their tab restarts. */
  here: string[];
  elsewhere: string[];
  /** Moved as copies, since they belong to another login: their originals went to the Trash. */
  copied: string[];
  /** Of those, the compacted ones: their messages from before then are only in the Trash. */
  compacted: string[];
  /** Moved as copies, but their originals couldn't go to the Trash. */
  kept: string[];
  /** Open, and they'd move as copies: left as they are. */
  open: string[];
  /** Stopped before the last one: the rest weren't moved. */
  stopped: boolean;
  signedIn: boolean;
  failed: Failure[];
}

export interface CopyManyOutcome {
  copies: CopyOutcome[];
  failed: Failure[];
  /** Stopped before the last one: the rest weren't copied. */
  stopped: boolean;
}

const failure = (t: BulkTarget, e: unknown): Failure => ({ title: t.title, why: errorText(e) });

export async function openMany(
  sessions: SessionService,
  targets: readonly BulkTarget[],
): Promise<OpenManyOutcome> {
  const out: OpenManyOutcome = { opened: 0, elsewhere: [], failed: [] };
  for (const t of targets) {
    try {
      const r = await sessions.openSession(t.id);
      if (r.kind === 'elsewhere') out.elsewhere.push(t.title);
      else out.opened++;
    } catch (e) {
      out.failed.push(failure(t, e));
    }
  }
  return out;
}

/** @returns how many were changed (the others already were) */
export function archiveMany(
  sessions: SessionService,
  targets: readonly BulkTarget[],
  archived: boolean,
): number {
  let changed = 0;
  for (const t of targets) if (sessions.setArchived(t.id, archived)) changed++;
  return changed;
}

/** Open sessions are kept; the rest go to the Trash. */
export async function deleteMany(
  sessions: SessionService,
  targets: readonly BulkTarget[],
): Promise<DeleteManyOutcome> {
  const out: DeleteManyOutcome = { deleted: [], open: [], failed: [] };
  for (const t of targets) {
    if (t.running) {
      out.open.push(t.title);
      continue;
    }
    try {
      await sessions.deleteSession(t.id, t.projectFolder);
      out.deleted.push(t.title);
    } catch (e) {
      out.failed.push(failure(t, e));
    }
  }
  return out;
}

/**
 * Each moves as moveKind says: those that belong to the account's login (or to none) are assigned
 * to it; the rest are copied there by Claude Code, one at a time, and their originals go to the
 * Trash. An open one that would be copied is left as it is.
 * @param login the login of the account they move to; undefined when it isn't signed in
 * @param progress told before each copy; `stop` is asked before each session
 */
export async function moveMany(
  sessions: SessionService,
  targets: readonly BulkTarget[],
  account: string,
  login: Login | undefined,
  progress: { before?(t: BulkTarget, index: number): void; stop?(): boolean } = {},
): Promise<MoveManyOutcome> {
  const out: MoveManyOutcome = {
    moved: 0,
    here: [],
    elsewhere: [],
    copied: [],
    compacted: [],
    kept: [],
    open: [],
    stopped: false,
    signedIn: true,
    failed: [],
  };
  let copies = 0;
  for (const t of targets) {
    if (progress.stop?.()) {
      out.stopped = true;
      break;
    }
    try {
      const kind = moveKind(t, login);
      if (kind === 'signIn') {
        out.signedIn = false;
        throw new UserError(
          `sign in to "${account}" first: Many Hats needs its login to tell whether this one has to be copied there`,
        );
      }
      if (kind === 'copy') {
        if (t.running) {
          out.open.push(t.title);
          continue;
        }
        progress.before?.(t, copies++);
        const r = await sessions.replaceSession(t.id, account, t.folder, login!);
        (r.kept ? out.kept : out.copied).push(t.title);
        if (r.compacted && !r.kept) out.compacted.push(t.title);
        continue;
      }
      const r = await sessions.moveSession(t.id, account);
      out.moved++;
      out.signedIn = r.signedIn;
      if (!r.runsThere && r.running === 'here') out.here.push(t.title);
      if (!r.runsThere && r.running === 'elsewhere') out.elsewhere.push(t.title);
    } catch (e) {
      out.failed.push(failure(t, e));
    }
  }
  return out;
}

/** How many of them would be copied to move to that login: the work a progress bar is for. */
export function copiesToMove(targets: readonly BulkTarget[], login: Login | undefined): number {
  return targets.filter((t) => !t.running && moveKind(t, login) === 'copy').length;
}

/**
 * Each copy is named after its original, as the one-session copy suggests ("<title> (copy)"), and
 * isn't opened. Claude Code makes them one at a time.
 * @param progress told before each copy; `stop` is asked before each one too
 */
export async function copyMany(
  sessions: SessionService,
  targets: readonly BulkTarget[],
  account: string,
  progress: { before?(t: BulkTarget, index: number): void; stop?(): boolean } = {},
): Promise<CopyManyOutcome> {
  const out: CopyManyOutcome = { copies: [], failed: [], stopped: false };
  for (const [i, t] of targets.entries()) {
    if (progress.stop?.()) {
      out.stopped = true;
      break;
    }
    progress.before?.(t, i);
    try {
      out.copies.push(await sessions.copySession(t.id, account, defaultCopyName(t.title), t.folder));
    } catch (e) {
      out.failed.push(failure(t, e));
    }
  }
  return out;
}
