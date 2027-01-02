/**
 * What can be done with a session: open it, start a new one on an account, move or copy it to an
 * account (moving it to another login is a copy, replaceSession), rename, archive or delete it.
 * These return outcomes; the UI decides what to tell the user.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Archive } from '../state/archive';
import type { Assignments } from '../state/assignments';
import type { AccountStore } from '../state/accounts';
import type { MovedLog } from '../state/moved';
import type { MoveJournal, MoveRecord } from '../state/moves';
import type { NextTab } from '../state/nextTab';
import { cliEnv, QUIET_ENV } from '../claude/cli';
import type { Compat } from '../claude/compat';
import { checkCopy, copyName, forkArgs, withoutFork } from '../claude/fork';
import { isAlive, readLiveSession, readLiveSessions, type LiveSession } from '../claude/liveSessions';
import { liveSessionsDir, projectDir } from '../claude/paths';
import {
  conversationCount,
  fullTitleOf,
  renameSession,
  sessionPaths,
  TranscriptReader,
  transcriptShape,
  type ConversationCount,
} from '../claude/transcripts';
import { errorText, UserError } from '../core/errors';
import { lstatOrUndefined, readDirOrEmpty } from '../infra/fsx';
import { DEFAULT_ACCOUNT, extraOrUndefined } from '../core/ids';
import type { Runner } from '../infra/exec';
import type { Logger } from '../infra/log';
import type { Platform } from '../platform/types';
import { loginsOf, moveKind, ownerAccount, shownAccount, type Login } from './refusals';
import type { Scanner } from './scanner';
import type { PickService } from './pick';

/** How long to wait for the new tab's process once another new process (on another account) shows up. */
const NEW_TAB_SETTLE_MS = 2000;

/** Claude Code reads the whole conversation to copy it: a long one on a busy Mac takes a while. */
const COPY_TIMEOUT_MS = 5 * 60_000;

/**
 * How long a move stopped before its copy was made is left alone: the Claude Code run making the
 * copy may outlive the process that started it, and must be over before what it left is cleared up.
 */
export const RECOVER_AFTER_MS = COPY_TIMEOUT_MS + 60_000;

/** Opening Claude Code tabs: Claude Code's own command. */
export interface ClaudeTabs {
  open(sessionId?: string): Promise<void>;
}

/** Moving files to the Trash. */
export interface Trash {
  trash(path: string): Promise<void>;
}

export interface MoveOutcome {
  changed: boolean;
  /** Where it's open: in this window, another window, or not at all. */
  running: 'here' | 'elsewhere' | null;
  /** Already running on that account. */
  runsThere: boolean;
  signedIn: boolean;
}

export type OpenOutcome = { kind: 'opened' } | { kind: 'focused' } | { kind: 'elsewhere' };

export interface CopyOutcome {
  /** The copy's session ID. */
  id: string;
  /** Its name, as given to Claude Code. */
  name: string;
  /** Whether the account it's on is signed in, so it can be opened now. */
  signedIn: boolean;
}

export interface ReplaceOptions {
  /** Stops the move. Until the original is in the Trash, it's undone: nothing changed. */
  signal?: AbortSignal;
  /**
   * When the original can't go to the Trash, throw the copy away too (nothing changed) instead of
   * keeping both. For scripts, which can't ask the user which one to delete.
   */
  undoIfKept?: boolean;
}

/** A move stopped partway, as recoverMoves left it. */
export interface RecoveredMove {
  original: string;
  copy: string;
  account: string;
  /**
   * undone: its copy went to the Trash. kept: its copy was used, so both stay. finished: the
   * original was already in the Trash, so the copy took its place. left: nothing to do.
   */
  outcome: 'undone' | 'kept' | 'finished' | 'left';
  text: string;
}

/** Whether a path exists. Anything but its absence (a folder that can't be read) is an error. */
function present(p: string): boolean {
  return statIfPresent(p) !== undefined;
}

function statIfPresent(p: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(p);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw e;
  }
}

/** A session moved as a copy: the copy, and whether the original went to the Trash. */
export interface ReplaceOutcome extends CopyOutcome {
  /** The original was compacted: its messages from before then are only in the original. */
  compacted: boolean;
  /** Why the original is still listed, when it couldn't go to the Trash. */
  kept?: string;
}

export interface NewOutcome {
  expected: string;
  /** The account the new tab's process started on, if one was seen starting. */
  startedOn?: string | undefined;
  started: boolean;
}

export interface SessionDeps {
  store: AccountStore;
  assignments: Assignments;
  archive: Archive;
  /** Moves as a copy in progress, so one stopped partway can be finished or undone. */
  moves: MoveJournal;
  nextTab: Pick<NextTab, 'arm' | 'disarm'>;
  scanner: Pick<Scanner, 'running' | 'isHere' | 'scan'>;
  platform: Platform;
  pick: Pick<PickService, 'pick' | 'pointTemporarilyAt' | 'apply'>;
  tabs: ClaudeTabs;
  trash: Trash;
  compat: Compat;
  log: Logger;
  hostPid: number;
  wrapperIsOurs: () => boolean;
  /** Runs Claude Code's CLI, for copies. */
  run: Runner;
  claudeBinary: () => string | undefined;
  /** The environment the CLI starts from (the login variables are taken out of it). */
  env: NodeJS.ProcessEnv;
  sleep?: (ms: number) => Promise<void>;
  newTabTimeoutMs?: number;
  copyTimeoutMs?: number;
  /** New session IDs (tests use their own). */
  newId?: () => string;
  /** Whether a pid is a live process (tests use their own). */
  alive?: (pid: number) => boolean;
  /** The time (tests use their own). */
  now?: () => number;
  /**
   * Where a copy Claude Code made for the wrong login is kept, out of Claude Code's folders, for a
   * bug report (the newest few). Undefined: it's thrown away like any failed copy.
   */
  failedCopiesDir?: string;
  /** Where each move as a copy is recorded once its original is in the Trash, for scripts. */
  moved?: MovedLog;
}

/** How many copies made for the wrong login are kept (SessionDeps.failedCopiesDir). */
const FAILED_COPIES_KEPT = 2;

export class SessionService {
  private queue: Promise<unknown> = Promise.resolve();
  private startOfThisProcess: Promise<string | undefined> | undefined;
  /** What Claude Code printed for each copy, until the move's checks are done with it. */
  private readonly said = new Map<string, string>();
  /** Copies run one at a time: each one has Claude Code read a whole conversation. */
  private copies: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: SessionDeps) {}

  private sleep(ms: number): Promise<void> {
    return this.deps.sleep ? this.deps.sleep(ms) : new Promise((r) => setTimeout(r, ms));
  }

  private isAlive(pid: number): boolean {
    return (this.deps.alive ?? isAlive)(pid);
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private live(id: string): LiveSession | undefined {
    return readLiveSessions(this.deps.store.defaultDir, this.deps.alive ?? isAlive, this.deps.compat).get(
      id.toLowerCase(),
    );
  }

  private async accountRunningOn(pid: number): Promise<string | undefined> {
    const env = await this.deps.platform.processEnv(pid);
    return env ? this.deps.store.accountOfEnv(env, this.deps.store.accountsByUuid()) : undefined;
  }

  /**
   * A new Claude Code tab on an account, leaving the window's account for new tabs as it is.
   * Requests run one at a time, so two in a row can't swap accounts.
   * @param account undefined or "default": the default account
   */
  newSession(account: string | undefined): Promise<NewOutcome> {
    const run = this.queue.then(() => this.startNew(account));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async startNew(account: string | undefined): Promise<NewOutcome> {
    const { platform, nextTab, tabs, hostPid, pick, store, log } = this.deps;
    const target = extraOrUndefined(account);
    const expected = target ?? DEFAULT_ACCOUNT;
    if (target && !store.exists(target)) throw new UserError(`There is no account "${target}".`);
    if (target === pick.pick) {
      await tabs.open();
      return { expected, started: true, startedOn: expected };
    }
    const before = new Set(await platform.claudeChildren(hostPid).catch(() => [] as number[]));
    // Through the launcher, a one-shot record picks the account for exactly the next tab. With
    // someone else's process wrapper, fall back to pointing new tabs at it until the tab starts.
    const viaLauncher = this.deps.wrapperIsOurs();
    if (viaLauncher) nextTab.arm(hostPid, expected);
    else pick.pointTemporarilyAt(target);
    let tab: { pid: number; account: string | undefined } | undefined;
    try {
      await tabs.open();
      tab = await this.findNewTab(before, expected);
    } finally {
      if (viaLauncher) {
        if (nextTab.disarm(hostPid)) log.warn(`no tab claimed the request to open on ${expected}`);
      } else {
        pick.apply();
      }
    }
    if (!tab) {
      log.warn(`no Claude process started within the time allowed for a new tab on ${expected}`);
      return { expected, started: false };
    }
    log.info(
      `new tab (pid ${tab.pid}) started on ${tab.account ?? 'a folder that isn’t one of the accounts'}`,
    );
    void this.deps.scanner.scan();
    return { expected, started: true, startedOn: tab.account };
  }

  /**
   * The new tab's process: a session process of this window that wasn't there before. Claude
   * Code runs other processes around it (its folder-trust check and a config probe), which are
   * never the tab. It can also start another session at the same moment, so a new one on another
   * account is taken for the tab only once a short wait has shown none on the account asked for.
   */
  private async findNewTab(
    before: ReadonlySet<number>,
    expected: string,
  ): Promise<{ pid: number; account: string | undefined } | undefined> {
    const { platform, hostPid } = this.deps;
    const deadline = Date.now() + (this.deps.newTabTimeoutMs ?? 20000);
    const accounts = new Map<number, string | undefined>();
    const ignored = new Set<number>();
    let first: { pid: number; account: string | undefined } | undefined;
    let settleBy = Number.POSITIVE_INFINITY;
    while (Date.now() < Math.min(deadline, settleBy)) {
      await this.sleep(250);
      const now = await platform.claudeChildren(hostPid).catch(() => [] as number[]);
      for (const pid of now.filter((p) => !before.has(p))) {
        if (ignored.has(pid)) continue;
        if (!accounts.has(pid)) {
          const env = await this.deps.platform.processEnv(pid);
          if (env && (env.background || !env.tab)) {
            ignored.add(pid); // a usage refresh, a copy, Claude Code's trust check or config probe
            continue;
          }
          accounts.set(
            pid,
            env ? this.deps.store.accountOfEnv(env, this.deps.store.accountsByUuid()) : undefined,
          );
        }
        const account = accounts.get(pid);
        if (account === expected) return { pid, account };
        if (!first) {
          first = { pid, account };
          settleBy = Date.now() + NEW_TAB_SETTLE_MS;
        }
      }
    }
    return first;
  }

  /**
   * Open a session in a tab, on its own account (the launcher starts it there). A session open in
   * this window is brought forward; one open in another window is left there.
   */
  async openSession(id: string): Promise<OpenOutcome> {
    const { tabs, scanner, platform, hostPid } = this.deps;
    const live = this.live(id);
    if (live) {
      const here =
        scanner.isHere(live.pid) ||
        (await platform.claudeChildren(hostPid).catch(() => [] as number[])).includes(live.pid);
      if (!here) return { kind: 'elsewhere' };
      await tabs.open(id);
      return { kind: 'focused' };
    }
    await tabs.open(id);
    return { kind: 'opened' };
  }

  /** Put a session on another account from its next start. */
  async moveSession(id: string, account: string): Promise<MoveOutcome> {
    const { store, assignments, scanner, log } = this.deps;
    if (!store.usable(account)) throw new UserError(`There is no account "${account}".`);
    const live = this.live(id);
    const current = live ? await this.accountRunningOn(live.pid) : undefined;
    const changed = assignments.set(id, account, 'moved');
    const running = live ? (scanner.isHere(live.pid) ? 'here' : 'elsewhere') : null;
    const runsThere = Boolean(live && current === account);
    if (changed)
      log.info(
        `session ${id} now belongs to ${account}${live && !runsThere ? ': it moves there when its tab next starts' : ''}`,
      );
    const signedIn = Boolean(store.profile(extraOrUndefined(account)).email);
    return { changed, running, runsThere, signedIn };
  }

  /**
   * Copy a session to an account (its own account too: a duplicate). Claude Code itself makes the
   * copy, with its own fork run on that account (claude/fork.ts): a new session next to the
   * original, under a new ID and the given name, owned by that account. The copy then belongs to
   * that account. The original is only read, so it can stay open, even mid-turn: the copy has what
   * was saved by then. Copies run one at a time.
   * @param folder the folder the session runs in, whose project folder holds its transcript
   */
  copySession(id: string, account: string, name: string, folder: string): Promise<CopyOutcome> {
    return this.oneCopyAtATime(() => this.copy(id, account, name, folder));
  }

  private oneCopyAtATime<T>(work: () => Promise<T>): Promise<T> {
    const run = this.copies.then(work);
    this.copies = run.catch(() => undefined);
    return run;
  }

  /**
   * @param options.copyId the copy's ID, when the caller recorded it beforehand
   * @param options.signal stops Claude Code's run
   */
  private async copy(
    id: string,
    account: string,
    name: string,
    folder: string,
    options: { copyId?: string; signal?: AbortSignal | undefined } = {},
  ): Promise<CopyOutcome> {
    const { store, assignments, claudeBinary, env, log } = this.deps;
    if (!store.usable(account)) throw new UserError(`There is no account "${account}".`);
    const clean = copyName(name);
    if (!clean) throw new UserError('Give the copy a name.');
    const home = projectDir(store.defaultDir, folder);
    const source = path.join(home, `${id}.jsonl`);
    if (!fs.existsSync(source))
      throw new UserError(
        'That session’s conversation isn’t saved in this folder, so there’s nothing to copy.',
      );
    const binary = claudeBinary();
    if (!binary)
      throw new UserError(
        'Claude Code’s CLI wasn’t found, and it’s what makes the copy. Install or update the Claude Code extension, then try again.',
      );
    const copyId = options.copyId ?? (this.deps.newId ?? randomUUID)();
    const configDir = store.configDirOf(extraOrUndefined(account));
    // Assigned before it exists: while Claude Code makes the copy, its process shows up like a tab
    // of this window, and the scanner would otherwise record the copy as first seen there.
    assignments.set(copyId, account, 'copied');
    try {
      const said = await this.deps.run(binary, forkArgs(source, copyId, clean), {
        env: { ...cliEnv(env, configDir), ...QUIET_ENV },
        cwd: folder,
        timeoutMs: this.deps.copyTimeoutMs ?? COPY_TIMEOUT_MS,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (options.copyId) this.said.set(copyId, String(said));
    } catch (e) {
      log.warn(`copying session ${id} to ${account} failed: ${errorText(e)}`);
      const left = (await this.discardCopy(copyId, folder, configDir))
        ? ''
        : ' What Claude Code had copied couldn’t be removed, so it may be listed.';
      if (options.signal?.aborted)
        throw new UserError(`Stopped while Claude Code was copying the session.${left}`);
      throw new UserError(`Claude Code couldn’t copy the session: ${runFailure(e)}.${left}`);
    }
    try {
      const file = this.placeCopy(copyId, folder, configDir);
      const check = checkCopy(file, id, copyId, clean);
      if (!check.ok)
        throw new UserError(
          `Claude Code didn’t make the copy (${check.why}). Collect Diagnostics and report it, please.`,
        );
      if (!check.named) await renameSession(file, copyId, clean);
    } catch (e) {
      log.warn(`copying session ${id} to ${account} failed after Claude Code ran: ${errorText(e)}`);
      const left = (await this.discardCopy(copyId, folder, configDir))
        ? ''
        : ' The copy couldn’t be removed, so it may be listed.';
      const why = e instanceof UserError ? e.message : `The copy couldn’t be finished: ${errorText(e)}`;
      throw new UserError(`${why}${left}`);
    }
    log.info(`session ${id} copied to ${account} as ${copyId}`);
    return { id: copyId, name: clean, signedIn: Boolean(store.profile(extraOrUndefined(account)).email) };
  }

  /**
   * Move a session to an account whose login it doesn't belong to (moveKind in
   * services/refusals.ts): Claude Code copies it there under the original's name, without
   * "(copy)" or a trailing "(fork)" (copySession). Once the copy is checked to have every reply
   * the original has since its last compaction (where a copy starts), the original's
   * conversation goes to the Trash, so the session isn't listed twice. Its other files stay: the
   * copy still points at the large tool outputs in the original's folder, and an original put back
   * from the Trash is whole again.
   * Refused while the original is open, since its tab would go on writing to it; if it's opened
   * while the copy is made, the copy is thrown away instead. The move is recorded (state/moves.ts)
   * until it's done or undone, so one stopped partway is finished or undone later (recoverMoves).
   * @param folder the folder the session runs in, whose project folder holds its transcript
   */
  async replaceSession(
    id: string,
    account: string,
    folder: string,
    login: Login,
    options: ReplaceOptions = {},
  ): Promise<ReplaceOutcome> {
    const { store, trash, moves, log } = this.deps;
    const { signal } = options;
    const busy = this.notNow(id);
    if (busy) throw new UserError(`${busy}.`);
    await this.settleEarlierMove(id);
    const home = projectDir(store.defaultDir, folder);
    const original = path.join(home, `${id}.jsonl`);
    let name: string;
    let before: fs.Stats;
    try {
      name = withoutFork(fullTitleOf(new TranscriptReader().facts(original)));
      before = fs.lstatSync(original);
    } catch {
      throw new UserError('That session’s conversation isn’t saved, so there’s nothing to move.');
    }
    if (signal?.aborted) throw new UserError('Stopped before the session was copied. Nothing changed.');
    const configDir = store.configDirOf(extraOrUndefined(account));
    let record: MoveRecord = {
      original: id,
      copy: (this.deps.newId ?? randomUUID)(),
      account,
      folder,
      configDir: configDir ?? null,
      pid: process.pid,
      startedAt: this.now(),
    };
    const pidStart = await this.ownStart();
    if (pidStart !== undefined) record.pidStart = pidStart;
    moves.start(record);
    // Another process may have begun moving it since settleEarlierMove: each writes its record,
    // then looks for the other's, so at most one of them goes on.
    for (const r of moves.list())
      if (r.original === id && r.copy !== record.copy && (await this.moverAlive(r))) {
        moves.finish(record.copy);
        throw new UserError('That session is already being moved.');
      }
    let copy: CopyOutcome;
    try {
      copy = await this.oneCopyAtATime(() => {
        // Its time is when Claude Code starts on it, not when it began waiting for another copy.
        record = { ...record, startedAt: this.now() };
        moves.start(record);
        return this.copy(id, account, name, folder, { copyId: record.copy, signal });
      });
    } catch (e) {
      this.said.delete(record.copy);
      // A copy the Trash and a delete both refused keeps its record, so it's cleared up later.
      const left = this.copyLeft(record.copy, folder, configDir);
      if (!left) moves.finish(record.copy);
      if (!(e instanceof UserError) || /Nothing changed/.test(e.message)) throw e;
      throw new UserError(
        left
          ? `${e.message} The original is as it was, and Many Hats will try again to remove the copy.`
          : `${e.message.replace(/[.]$/, '')}. Nothing changed.`,
      );
    }
    const file = path.join(home, `${copy.id}.jsonl`);
    const undo = async (why: string): Promise<never> => {
      this.said.delete(copy.id);
      if (await this.discardCopy(copy.id, folder, configDir)) {
        log.warn(`moving session ${id} to ${account}: ${why}; the copy ${copy.id} was thrown away`);
        moves.finish(copy.id);
        throw new UserError(`${why}. Nothing changed.`);
      }
      // Its record stays, so it's cleared up later (recoverMoves).
      log.warn(`moving session ${id} to ${account}: ${why}; the copy ${copy.id} couldn’t be thrown away yet`);
      throw new UserError(
        `${why}. The original is as it was; its copy couldn’t be thrown away yet, and Many Hats will try again.`,
      );
    };
    // A move whose record is gone was cleared up by another process: it never goes on then.
    const cleared = (): string | undefined =>
      moves.has(copy.id) ? undefined : 'Another process cleared up this move meanwhile';
    const gone = cleared();
    if (gone) return undo(gone);
    try {
      const made = fs.lstatSync(file);
      record = moves.made(record, { size: made.size, mtimeMs: made.mtimeMs });
    } catch (e) {
      return undo(`The copy couldn’t be recorded (${errorText(e)})`);
    }
    const stopped = (): string | undefined =>
      signal?.aborted ? 'Stopped before the original went to the Trash' : undefined;
    const changed = (): string | undefined => {
      const now = lstatOrUndefined(original);
      return !now || now.size !== before.size || now.mtimeMs !== before.mtimeMs
        ? 'That session changed while it was being copied, so it may be open somewhere'
        : undefined;
    };
    // First: it may have been opened, or written to by a tab this window can't see, meanwhile.
    const late = stopped() ?? this.notNow(id) ?? changed();
    if (late) return undo(late);
    let had: ConversationCount;
    let has: ConversationCount;
    let owner: { owner?: string | undefined; ownerOrg?: string | undefined };
    try {
      had = conversationCount(original);
      has = conversationCount(file);
      owner = new TranscriptReader().facts(file);
    } catch (e) {
      return undo(`The copy couldn’t be checked (${errorText(e)})`);
    }
    if (had.compacted && !has.compacted)
      return undo(
        'Claude Code’s copy doesn’t start at the original’s last compaction. Collect Diagnostics and report it, please',
      );
    if (has.replies < had.replies || has.userLines < had.userLines)
      return undo(
        `Claude Code’s copy is missing messages the original has since its last compaction (${has.replies} of ${had.replies} replies, ${has.userLines} of ${had.userLines} user lines). Collect Diagnostics and report it, please`,
      );
    if (!owner.owner || moveKind(owner, login) !== 'assign') {
      // Kept, with what went with it, for a report: the login it's for has just been checked to work.
      log.warn(
        `moving session ${id} to ${account}: the copy ${copy.id} isn’t that login’s: ${this.copyEvidence(file, id, copy.id, [name, copy.name])}`,
      );
      const who = `"${shownAccount(store, account)}"`;
      const other = owner.owner ? ownerAccount(loginsOf(store), owner.owner, owner.ownerOrg) : undefined;
      const why = !owner.owner
        ? `Claude Code didn’t record a login as the copy’s owner. Sign in to ${who} again, then move the session again`
        : `Claude Code made the copy for ${other ? `"${shownAccount(store, other)}"` : 'a login that isn’t signed in here'}, not ${who}, so Claude Code could refuse it there`;
      if (!this.setAside(copy.id, folder, configDir)) return undo(why);
      moves.finish(copy.id);
      throw new UserError(
        `${why}. Nothing changed. Many Hats kept that copy in ~/.many-hats/failed-copies and logged what it held: please report this, with the log line that says “isn’t that login’s”.`,
      );
    }
    this.said.delete(copy.id);
    // Checking a long conversation takes a while: all of it once more, just before the step that
    // can't wait.
    const last = stopped() ?? this.notNow(id) ?? changed() ?? cleared();
    if (last) return undo(last);
    try {
      await trash.trash(original);
    } catch (e) {
      if (options.undoIfKept) return undo(`The original couldn’t go to the Trash (${errorText(e)})`);
      log.warn(`session ${id} was copied to ${account} as ${copy.id}, but stays: ${errorText(e)}`);
      moves.finish(copy.id);
      return { ...copy, compacted: had.compacted, kept: errorText(e) };
    }
    // Not recorded for scripts (a full disk): its record stays, and recovery records it later.
    if (this.finishRecords(id, copy.id, account)) moves.finish(copy.id);
    log.info(`session ${id} moved to ${account} as the copy ${copy.id}; its conversation went to the Trash`);
    return { ...copy, compacted: had.compacted };
  }

  /**
   * Once the original is in the Trash: the move is recorded for scripts (MovedLog), the copy takes
   * the original's place in the archive, and the original is forgotten.
   * @returns whether the move was recorded for scripts
   */
  private finishRecords(id: string, copyId: string, account: string): boolean {
    const { archive, assignments, moved, log } = this.deps;
    let recorded = true;
    try {
      moved?.add({ from: id, to: copyId, account, at: this.now() });
    } catch (e) {
      recorded = false;
      log.warn(
        `session ${id} moved to ${account} as ${copyId}, but that couldn’t be recorded for scripts yet: ${errorText(e)}`,
      );
    }
    try {
      if (archive.has(id)) archive.set(copyId, true);
      archive.set(id, false);
      assignments.remove(id);
    } catch (e) {
      log.warn(`session ${id} moved to ${account}, but its records weren’t all updated: ${errorText(e)}`);
    }
    return recorded;
  }

  /**
   * What a copy made for the wrong login shows, for the log: its owner records, how it starts,
   * the sessions open now with its original's ID or name, and what Claude Code printed. No
   * conversation text, and the session's name stands as <name>.
   */
  private copyEvidence(file: string, id: string, copyId: string, names: readonly string[]): string {
    const logins = loginsOf(this.deps.store);
    const who = (uuid: string): string =>
      uuid ? (logins.find((l) => l.accountUuid === uuid)?.account ?? 'a login not here') : 'no login';
    // Longest first, so a name holding another is hidden whole.
    const hidden = [...new Set(names.filter((n) => n.trim()))].sort((a, b) => b.length - a.length);
    const said = this.said.get(copyId) ?? '';
    this.said.delete(copyId);
    let shape;
    try {
      shape = transcriptShape(file);
    } catch (e) {
      return `the copy couldn’t be read (${errorText(e)})`;
    }
    const owners = shape.owners.map(who);
    const open = this.liveRecords()
      .sessions.filter(
        (s) =>
          [id, copyId].includes(s.sessionId.toLowerCase()) ||
          (s.name !== undefined && hidden.includes(s.name)),
      )
      .map((s) => {
        const which = s.sessionId.toLowerCase();
        const what = which === id ? 'the original' : which === copyId ? 'the copy' : 'named like it';
        return `pid ${s.pid}, ${what}, ${s.status}`;
      });
    const printed = hidden
      .reduce((text, n) => text.split(n).join('<name>'), said)
      .replace(/\s+/g, ' ')
      .trim();
    return [
      `owner records: ${owners.slice(0, 6).join(', ') || 'none'}${owners.length > 6 ? `, … ${owners.length} in all, the last ${owners[owners.length - 1]}` : ''}`,
      `it starts: ${shape.head.join(', ')}`,
      `Remote Control records: ${shape.bridges}`,
      `open now: ${open.join('; ') || 'none'}`,
      `Claude Code printed: "${printed.slice(0, 300)}"`,
    ].join('; ');
  }

  /**
   * Move a copy out of Claude Code's folders, into failedCopiesDir/<copy id>, so it isn't listed;
   * only the newest few are kept.
   * @returns where it went, or undefined if it couldn't all go there
   */
  private setAside(copyId: string, folder: string, configDir: string | undefined): string | undefined {
    const { failedCopiesDir, assignments, log } = this.deps;
    if (!failedCopiesDir) return undefined;
    const into = path.join(failedCopiesDir, copyId);
    try {
      fs.mkdirSync(into, { recursive: true, mode: 0o700 });
      for (const dir of this.copyDirs(folder, configDir))
        for (const p of [path.join(dir, `${copyId}.jsonl`), path.join(dir, copyId)])
          if (lstatOrUndefined(p)) fs.renameSync(p, path.join(into, path.basename(p)));
    } catch (e) {
      log.warn(`couldn't keep the copy ${copyId} for a report: ${errorText(e)}`);
      try {
        fs.rmdirSync(into); // only if nothing went there
      } catch {
        // something did: it isn't listed there, and it's pruned with the rest
      }
      return undefined;
    }
    if (this.copyLeft(copyId, folder, configDir)) return undefined;
    assignments.remove(copyId);
    log.warn(`kept the copy ${copyId} for a report in ${into}`);
    const kept = readDirOrEmpty(failedCopiesDir)
      .map((n) => ({
        p: path.join(failedCopiesDir, n),
        at: lstatOrUndefined(path.join(failedCopiesDir, n))?.mtimeMs ?? 0,
      }))
      .sort((a, b) => b.at - a.at);
    for (const old of kept.slice(FAILED_COPIES_KEPT)) {
      try {
        fs.rmSync(old.p, { recursive: true, force: true });
      } catch (e) {
        log.warn(`couldn't remove an old kept copy, ${old.p}: ${errorText(e)}`);
      }
    }
    return into;
  }

  /** When this process started (Platform.processStart), asked once. */
  private ownStart(): Promise<string | undefined> {
    this.startOfThisProcess ??= this.deps.platform.processStart(process.pid).catch(() => undefined);
    return this.startOfThisProcess;
  }

  /**
   * Whether the process that recorded a move is still running it: its pid is alive and started
   * when the record says. When that can't be told, it's taken to be running: a move is never
   * cleared up from under its process.
   */
  private async moverAlive(r: MoveRecord): Promise<boolean> {
    if (!this.isAlive(r.pid)) return false;
    if (r.pidStart === undefined) return true;
    const start = await this.deps.platform.processStart(r.pid).catch(() => undefined);
    return start === undefined ? this.isAlive(r.pid) : start === r.pidStart;
  }

  /**
   * Whether a move stopped partway can be cleared up now: its process is gone, and the Claude Code
   * run making its copy must be over. That run can outlive the process that started it, so until
   * the copy was made (MoveRecord.made) it's given RECOVER_AFTER_MS.
   */
  private async recoverable(r: MoveRecord): Promise<'yes' | 'running' | 'soon'> {
    if (await this.moverAlive(r)) return 'running';
    return r.made || this.now() - r.startedAt >= RECOVER_AFTER_MS ? 'yes' : 'soon';
  }

  /**
   * Before a session moves as a copy: an earlier move of it that's still going refuses this one,
   * and one that stopped partway is finished or undone first (recoverMove), once it's safe to.
   */
  private async settleEarlierMove(id: string): Promise<void> {
    for (const r of this.deps.moves.list()) {
      if (r.original !== id) continue;
      const state = await this.recoverable(r);
      if (state === 'running') throw new UserError('That session is already being moved.');
      if (state === 'soon')
        throw new UserError(
          'A move of that session stopped partway a few minutes ago. Try again in a few minutes, once Many Hats has cleared up after it.',
        );
      try {
        await this.recoverMove(r);
      } catch (e) {
        throw new UserError(
          `A move of that session stopped partway, and Many Hats couldn’t clear up after it yet (${errorText(e)}).`,
        );
      }
    }
  }

  /**
   * Finish or undo the moves that stopped partway (state/moves.ts): a window closed or a script
   * killed while it moved a session. Moves still going, or whose copy may still be being made,
   * are left alone (recoverable). Runs at housekeeping, and before each move from the command line.
   */
  async recoverMoves(): Promise<RecoveredMove[]> {
    const done: RecoveredMove[] = [];
    for (const r of this.deps.moves.list()) {
      if ((await this.recoverable(r)) !== 'yes') continue;
      try {
        done.push(await this.recoverMove(r));
      } catch (e) {
        this.deps.log.warn(`couldn't clear up after the move of session ${r.original}: ${errorText(e)}`);
      }
    }
    return done;
  }

  /**
   * One move that stopped partway:
   *  - the original is still there: the move didn't happen, so its copy goes to the Trash, unless
   *    it's open or was written to after Claude Code made it (then both stay);
   *  - the original is gone and the copy was made: only the records were left, so they're finished.
   * Its record stays when its copy can't go to the Trash, or whether it's open can't be told.
   */
  private async recoverMove(r: MoveRecord): Promise<RecoveredMove> {
    const { store, moves, log } = this.deps;
    const configDir = r.configDir ?? undefined;
    const out = { original: r.original, copy: r.copy, account: r.account };
    let outcome: RecoveredMove['outcome'];
    let text: string;
    if (present(path.join(projectDir(store.defaultDir, r.folder), `${r.original}.jsonl`))) {
      const open = this.openState(r.copy);
      if (open === 'unknown') throw new Error('whether its copy is open can’t be told now');
      // Claude Code's run was over by then, even one cut short: a copy changed later was used.
      const madeBy = r.startedAt + (this.deps.copyTimeoutMs ?? COPY_TIMEOUT_MS) + 60_000;
      const used =
        open === 'open' ||
        this.copyDirs(r.folder, configDir).some((dir) => {
          const st = statIfPresent(path.join(dir, `${r.copy}.jsonl`));
          if (!st) return false;
          return r.made ? st.size !== r.made.size || st.mtimeMs !== r.made.mtimeMs : st.mtimeMs > madeBy;
        });
      if (used) {
        outcome = 'kept';
        text = `the move of session ${r.original} to ${r.account} stopped partway, and its copy ${r.copy} has been used since: both stay`;
      } else {
        if (!(await this.discardCopy(r.copy, r.folder, configDir, { orDelete: false })))
          throw new Error(`its copy ${r.copy} couldn’t go to the Trash`);
        outcome = 'undone';
        text = `undid the move of session ${r.original} to ${r.account} that stopped partway: its copy ${r.copy} went to the Trash`;
      }
      // Stopped once recorded, and the original put back from the Trash since: it stands again.
      this.cancelRecorded(r);
    } else if (
      r.made &&
      this.copyDirs(r.folder, configDir).some((d) => present(path.join(d, `${r.copy}.jsonl`)))
    ) {
      if (!this.finishRecords(r.original, r.copy, r.account))
        throw new Error('the move couldn’t be recorded for scripts');
      outcome = 'finished';
      text = `finished the move of session ${r.original} to ${r.account} as ${r.copy}, which stopped after its original went to the Trash`;
    } else if (r.made) {
      outcome = 'left';
      text = `the move of session ${r.original} to ${r.account} stopped partway, and both it and its copy ${r.copy} are gone: left as it is`;
    } else {
      outcome = 'left';
      text = `the move of session ${r.original} to ${r.account} stopped before its copy ${r.copy} was made, and the original is gone: left as it is`;
    }
    moves.finish(r.copy);
    log.warn(text);
    return { ...out, outcome, text };
  }

  /** A move recorded for scripts (MovedLog) that recovery found undone: its original stands again. */
  private cancelRecorded(r: MoveRecord): void {
    const { moved } = this.deps;
    if (!moved) return;
    if (moved.read().get(r.original.toLowerCase())?.to !== r.copy.toLowerCase()) return;
    moved.add({ from: r.original, to: r.original, account: r.account, at: this.now() });
  }

  /**
   * Why a session can't be moved now: it's open, in this window or another, on any account, or
   * Claude Code's records of open sessions can't be read, so whether it's open can't be told.
   */
  notNow(id: string): string | undefined {
    const state = this.openState(id);
    if (state === 'open')
      return 'That session is open. Close its tab (and stop it if it’s working), then move it: the original goes to the Trash, so its tab can’t stay open';
    if (state === 'unknown')
      return 'Many Hats can’t tell whether that session is open (it can’t read all of Claude Code’s records of open sessions), so it won’t send it to the Trash. Try again in a moment, or use Copy to account instead';
    return undefined;
  }

  /** Whether a session is open in any window, on any account (notNow). */
  private openState(id: string): 'open' | 'closed' | 'unknown' {
    const key = id.toLowerCase();
    const { sessions, unreadable } = this.liveRecords();
    const open =
      this.deps.scanner.running().some((t) => t.sessionId?.toLowerCase() === key) ||
      sessions.some((s) => s.sessionId.toLowerCase() === key);
    if (open) return 'open';
    return unreadable || this.deps.compat.isDegraded('liveSessions') ? 'unknown' : 'closed';
  }

  /**
   * Claude Code's records of the sessions open now, of live processes, from every folder of
   * records: ~/.claude's, and an account's own when it isn't linked to it.
   * @returns them, and whether any couldn't be read
   */
  private liveRecords(): { sessions: LiveSession[]; unreadable: boolean } {
    const { store } = this.deps;
    const alive = this.deps.alive ?? isAlive;
    const dirs = new Map<string, string>();
    for (const dir of [store.defaultDir, ...store.list().map((n) => store.configDirOf(n))]) {
      if (dir === undefined) continue;
      const records = liveSessionsDir(dir);
      let real = records;
      try {
        real = fs.realpathSync(records);
      } catch {
        // none: nothing open there
      }
      if (!dirs.has(real)) dirs.set(real, dir);
    }
    const sessions: LiveSession[] = [];
    let unreadable = false;
    for (const dir of dirs.values()) {
      for (const name of readDirOrEmpty(liveSessionsDir(dir))) {
        const m = /^(\d+)\.json$/.exec(name);
        if (!m || !alive(Number(m[1]))) continue;
        const s = readLiveSession(dir, Number(m[1]));
        if (!s) unreadable = true;
        else if (alive(s.pid, s.startedAt)) sessions.push(s);
      }
    }
    return { sessions, unreadable };
  }

  /**
   * The project folders Claude Code may have written a copy to, the original's first. It writes to
   * the project folder of the folder it runs in, which it knows by its real path, so a folder
   * opened through a symlink has a second one. So does an account whose shared projects folder
   * isn't linked. Each folder is listed once, however many paths lead to it.
   */
  private copyDirs(folder: string, configDir: string | undefined): string[] {
    const { defaultDir } = this.deps.store;
    let real = folder;
    try {
      real = fs.realpathSync(folder);
    } catch {
      // gone: only the path as given
    }
    const seen = new Set<string>();
    const dirs: string[] = [];
    for (const base of [defaultDir, configDir ?? defaultDir])
      for (const f of [folder, real]) {
        const dir = projectDir(base, f);
        let key = dir;
        try {
          key = fs.realpathSync(dir);
        } catch {
          // not there (yet): known by its path
        }
        if (seen.has(key)) continue;
        seen.add(key);
        dirs.push(dir);
      }
    return dirs;
  }

  /**
   * The copy, next to its original: moved there if Claude Code wrote it to another project folder
   * (copyDirs), so this window lists it and resumes it as it does the original.
   * @returns its transcript, where it is now (it may not exist: checkCopy reports that)
   */
  private placeCopy(copyId: string, folder: string, configDir: string | undefined): string {
    const [home = projectDir(this.deps.store.defaultDir, folder), ...others] = this.copyDirs(
      folder,
      configDir,
    );
    const target = path.join(home, `${copyId}.jsonl`);
    if (fs.existsSync(target)) return target;
    for (const dir of others) {
      const file = path.join(dir, `${copyId}.jsonl`);
      if (!fs.existsSync(file)) continue;
      fs.mkdirSync(home, { recursive: true });
      fs.renameSync(file, target);
      if (fs.existsSync(path.join(dir, copyId)))
        fs.renameSync(path.join(dir, copyId), path.join(home, copyId));
      this.deps.log.info(`moved the copy ${copyId} next to its original, from ${dir}`);
      break;
    }
    return target;
  }

  /** Whether anything of a copy is in any of the folders Claude Code may have written it to. */
  private copyLeft(copyId: string, folder: string, configDir: string | undefined): boolean {
    return this.copyDirs(folder, configDir).some(
      (dir) =>
        lstatOrUndefined(path.join(dir, `${copyId}.jsonl`)) || lstatOrUndefined(path.join(dir, copyId)),
    );
  }

  /**
   * Anything a failed copy left behind goes to the Trash (it has an ID no one else has), and its
   * account is let go once it's all gone.
   * @param options.orDelete delete what the Trash refuses: only for a copy just made, which has
   *   nothing its original lacks
   * @returns whether it's all gone
   */
  private async discardCopy(
    copyId: string,
    folder: string,
    configDir: string | undefined,
    options: { orDelete?: boolean } = {},
  ): Promise<boolean> {
    let gone = true;
    for (const dir of this.copyDirs(folder, configDir))
      for (const p of [path.join(dir, `${copyId}.jsonl`), path.join(dir, copyId)]) {
        if (!lstatOrUndefined(p)) continue;
        try {
          await this.deps.trash.trash(p);
          continue;
        } catch (e) {
          this.deps.log.warn(`a failed copy's ${p} couldn't go to the Trash: ${errorText(e)}`);
        }
        if (options.orDelete ?? true)
          try {
            fs.rmSync(p, { recursive: true, force: true });
            this.deps.log.warn(`so it was deleted: ${p}`);
          } catch (e) {
            this.deps.log.warn(`couldn't delete it either: ${errorText(e)}`);
          }
        if (lstatOrUndefined(p)) gone = false;
      }
    if (gone) this.deps.assignments.remove(copyId);
    return gone;
  }

  async rename(file: string, id: string, title: string): Promise<string> {
    const saved = await renameSession(file, id, title);
    this.deps.log.info(`renamed session ${id}`);
    return saved;
  }

  setArchived(id: string, archived: boolean): boolean {
    return this.deps.archive.set(id, archived);
  }

  /** Move a closed session's files to the Trash. @returns how many items */
  async deleteSession(id: string, projectFolder: string): Promise<number> {
    const { store, trash, archive, assignments, log } = this.deps;
    if (this.live(id))
      throw new UserError(
        'That session is open. Close its tab (and stop it if it’s working) before deleting it.',
      );
    const paths = sessionPaths(store.defaultDir, projectFolder, id);
    for (const p of paths) await trash.trash(p);
    archive.set(id, false);
    assignments.remove(id);
    log.info(`deleted session ${id}: ${paths.length} item(s) moved to the Trash`);
    return paths.length;
  }
}

/** Why a run of the CLI failed, in a line: its own error output, not the command line before it. */
function runFailure(e: unknown): string {
  if (e !== null && typeof e === 'object' && (e as { killed?: unknown }).killed === true)
    return 'it took too long, so it was stopped';
  const lines = errorText(e)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const detail = lines[0]?.startsWith('Command failed:') ? lines.slice(1) : lines;
  return (detail[0] ?? 'it stopped with an error').replace(/[.]$/, '').slice(0, 300);
}
