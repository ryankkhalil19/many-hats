/**
 * Many Hats' command line, for scripts: what each command does. main.ts
 * wires up the services as a window does, runs one, and prints its result as one line of JSON.
 *
 *   many-hats move <session id> <account> <folder>
 *       Moves a closed session to an account exactly as the sidebar does (moveKind): to the login
 *       it belongs to, or one with no owner yet, it's assigned there (kind "moved", same ID); to
 *       another login, Claude Code copies it there and the original goes to the Trash (kind
 *       "copied", a new ID). Refused while the session is open anywhere, when that can't be told,
 *       while another move of it is going, or when the account isn't signed in. When it fails
 *       or is stopped (SIGTERM), nothing changed; a move killed outright is finished or undone by
 *       the next move, or by a window's housekeeping (SessionService.recoverMoves). The next move
 *       of a session whose move was killed after its original went to the Trash reports that move
 *       ("recovered": true).
 *   many-hats owner <session id> [folder]
 *       The account the session's login is, if it has an owner and that login is signed in here,
 *       and the account it's assigned to. Reads only.
 *   many-hats refused <session id> [folder]
 *       Whether the session's latest reply is Claude Code refusing it on the login it ran on.
 *       Reads only.
 *   many-hats resolve <session id>...
 *       Where each session is now, for a script that keeps session IDs: a move to another login
 *       gives a session a new ID, and the sidebar doesn't tell scripts. For each ID, its current
 *       ID (following moves recorded in moved.jsonl, state/moved.ts; itself if it never moved),
 *       the account whose login owns that one (as owner's "owner"), whether its transcript is in
 *       a project folder, and whether a move of it is unfinished (a record in moves/, so it may
 *       be finished or undone yet). Reads only. Fails when the record of moves, a project folder or a transcript can't be
 *       read, rather than answer "not there" or "no owner".
 *   many-hats version
 *
 * Exit status: 0 when the result says ok; 1 when refused or failed (nothing changed); 2 for a
 * command line that isn't one of these.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { projectDir } from '../claude/paths';
import { ownerNearEnd, type TranscriptReader } from '../claude/transcripts';
import { errorText, UserError } from '../core/errors';
import { isAccountName, isSessionId } from '../core/ids';
import { lstatOrUndefined, readDirOrEmpty } from '../infra/fsx';
import type { Logger } from '../infra/log';
import { loginsOf, moveKind, ownerAccount } from '../services/refusals';
import type { SessionService } from '../services/sessions';
import type { AccountStore } from '../state/accounts';
import type { Assignments } from '../state/assignments';
import type { MovedLog } from '../state/moved';
import type { MoveJournal } from '../state/moves';

export interface CliDeps {
  store: AccountStore;
  assignments: Assignments;
  sessions: SessionService;
  transcripts: TranscriptReader;
  /** Moves in progress. */
  moves: MoveJournal;
  /** Moves done. */
  moved: MovedLog;
  log: Logger;
  version: string;
  /** Aborted when the command is asked to stop (SIGTERM). */
  signal?: AbortSignal;
}

export interface CliResult {
  code: 0 | 1 | 2;
  out: { ok: boolean } & Record<string, unknown>;
}

export const USAGE = [
  'many-hats move <session id> <account> <folder>',
  'many-hats owner <session id> [folder]',
  'many-hats refused <session id> [folder]',
  'many-hats resolve <session id>...',
  'many-hats version',
];

/** A command line that isn't one of the commands. */
class UsageError extends Error {}

export async function runCommand(argv: readonly string[], deps: CliDeps): Promise<CliResult> {
  const [command, ...args] = argv;
  try {
    switch (command) {
      case 'move': {
        const [id, account, folder] = exactly(args, 3, 3);
        return ok(await move(deps, sessionId(id), account, absolute(folder)));
      }
      case 'owner': {
        const [id, folder] = exactly(args, 1, 2);
        return ok(owner(deps, sessionId(id), folder === undefined ? undefined : absolute(folder)));
      }
      case 'refused': {
        const [id, folder] = exactly(args, 1, 2);
        return ok(refused(deps, sessionId(id), folder === undefined ? undefined : absolute(folder)));
      }
      case 'resolve': {
        if (!args.length) throw new UsageError('Give at least one session ID.');
        return ok(resolve(deps, args.map(sessionId)));
      }
      case 'version':
      case '--version':
        exactly(args, 0, 0);
        return ok({ version: deps.version });
      default:
        throw new UsageError(command ? `There is no command "${command}".` : 'Give a command.');
    }
  } catch (e) {
    if (e instanceof UsageError) return { code: 2, out: { ok: false, reason: e.message, usage: USAGE } };
    const reason = e instanceof UserError ? e.message : `Something went wrong: ${errorText(e)}`;
    deps.log.warn(`${command ?? ''} ${args.join(' ')}: ${reason}`);
    return { code: 1, out: { ok: false, reason } };
  }
}

function ok(out: Record<string, unknown>): CliResult {
  return { code: 0, out: { ok: true, ...out } };
}

function exactly(args: readonly string[], min: number, max: number): (string | undefined)[] {
  if (args.length < min || args.length > max)
    throw new UsageError(
      `Expected ${min === max ? min : `${min} to ${max}`} argument(s), not ${args.length}.`,
    );
  return [...args];
}

function sessionId(id: string | undefined): string {
  if (!isSessionId(id)) throw new UsageError(`"${id ?? ''}" isn't a session ID.`);
  return id.toLowerCase();
}

function absolute(folder: string | undefined): string {
  if (!folder || !path.isAbsolute(folder)) throw new UsageError('The folder must be an absolute path.');
  return path.resolve(folder);
}

async function move(
  deps: CliDeps,
  id: string,
  account: string | undefined,
  folder: string,
): Promise<Record<string, unknown>> {
  const { store, sessions, transcripts, log, signal } = deps;
  if (!isAccountName(account) || !store.usable(account))
    throw new UserError(`There is no account "${account ?? ''}".`);
  const file = path.join(projectDir(store.defaultDir, folder), `${id}.jsonl`);
  // First, moves stopped partway. One of this session, killed after its original went to the
  // Trash, is finished now, and this run says what it would have said.
  const recovered = await sessions.recoverMoves();
  for (const r of recovered) log.info(r.text);
  const done = recovered.find((r) => r.original === id && r.account === account && r.outcome === 'finished');
  if (done && !lstatOrUndefined(file))
    return { kind: 'copied', oldId: id, newId: done.copy, recovered: true };
  if (!lstatOrUndefined(file))
    throw new UserError(
      `Session ${id} isn’t saved in ${folder}’s project folder, so there’s nothing to move.`,
    );
  const busy = sessions.notNow(id);
  if (busy) throw new UserError(`${busy}.`);
  const login = loginsOf(store).find((l) => l.account === account);
  if (!login) throw new UserError(`"${account}" isn’t signed in. Nothing changed.`);
  let facts: { owner?: string | undefined; ownerOrg?: string | undefined };
  try {
    facts = transcripts.facts(file);
  } catch (e) {
    throw new UserError(`That session’s conversation couldn’t be read (${errorText(e)}).`);
  }
  if (signal?.aborted) throw new UserError('Stopped before the session was moved. Nothing changed.');
  if (moveKind(facts, login) === 'assign') {
    const r = await sessions.moveSession(id, account);
    log.info(`move ${id} to ${account}: assigned${r.changed ? '' : ' (it already was)'}`);
    return { kind: 'moved', oldId: id, newId: id, changed: r.changed };
  }
  const r = await sessions.replaceSession(id, account, folder, login, {
    ...(signal ? { signal } : {}),
    undoIfKept: true,
  });
  log.info(`move ${id} to ${account}: copied as ${r.id}`);
  return { kind: 'copied', oldId: id, newId: r.id, name: r.name, compacted: r.compacted };
}

/**
 * A session's transcript: in its folder's project folder, or in whichever project folder has it.
 * One file reached through more than one project folder (a symlinked folder) is found once.
 */
function transcriptOf(deps: CliDeps, id: string, folder: string | undefined): string {
  const { defaultDir } = deps.store;
  const name = `${id}.jsonl`;
  if (folder !== undefined) {
    const file = path.join(projectDir(defaultDir, folder), name);
    if (!lstatOrUndefined(file))
      throw new UserError(`Session ${id} isn’t saved in ${folder}’s project folder.`);
    return file;
  }
  const projects = path.join(defaultDir, 'projects');
  const found = new Map<string, string>();
  for (const dir of readDirOrEmpty(projects)) {
    const file = path.join(projects, dir, name);
    try {
      const real = fs.realpathSync(file);
      if (!found.has(real)) found.set(real, file);
    } catch {
      // not there
    }
  }
  const [first, ...rest] = found.values();
  if (!first) throw new UserError(`Session ${id} isn’t saved in any project folder.`);
  if (rest.length)
    throw new UserError(`Session ${id} is saved in more than one project folder: give its folder.`);
  return first;
}

function owner(deps: CliDeps, id: string, folder: string | undefined): Record<string, unknown> {
  const facts = deps.transcripts.facts(transcriptOf(deps, id, folder));
  const account = facts.owner ? ownerAccount(loginsOf(deps.store), facts.owner, facts.ownerOrg) : undefined;
  return {
    id,
    hasOwner: Boolean(facts.owner),
    owner: account ?? null,
    assigned: deps.assignments.accountOf(id) ?? null,
  };
}

function refused(deps: CliDeps, id: string, folder: string | undefined): Record<string, unknown> {
  const facts = deps.transcripts.facts(transcriptOf(deps, id, folder));
  return {
    id,
    refused: Boolean(facts.refusal),
    reason: facts.refusal?.reason ?? null,
    at: facts.refusal?.at ?? null,
  };
}

/**
 * Where each session is now (`many-hats resolve`). Anything that can't be read fails the command
 * rather than answer "not there" or "no owner": a script would act on that.
 */
function resolve(deps: CliDeps, ids: readonly string[]): Record<string, unknown> {
  // Moves in progress first: a move finishing meanwhile has written its line before its record goes.
  const unfinished = deps.moves.list();
  let moved;
  try {
    moved = deps.moved.read();
  } catch (e) {
    throw new UserError(`The record of moved sessions couldn’t be read (${errorText(e)}).`);
  }
  const logins = loginsOf(deps.store);
  const out: Record<string, unknown> = {};
  for (const asked of ids) {
    const chain = new Set([asked]);
    let current = asked;
    for (let m = moved.get(current); m && !chain.has(m.to); m = moved.get(current)) {
      current = m.to;
      chain.add(current);
    }
    const file = newestTranscript(deps, current);
    let account: string | null = null;
    if (file) {
      let owner;
      try {
        owner = ownerNearEnd(file) ?? deps.transcripts.facts(file);
      } catch (e) {
        throw new UserError(`Session ${current}’s conversation couldn’t be read (${errorText(e)}).`);
      }
      if (owner.owner) account = ownerAccount(logins, owner.owner, owner.ownerOrg) ?? null;
    }
    out[asked] = {
      current,
      account,
      exists: file !== undefined,
      pending: unfinished.some((r) => chain.has(r.original.toLowerCase()) || chain.has(r.copy.toLowerCase())),
    };
  }
  return { ids: out };
}

/** Whether an error says only that a path isn't there. */
const absent = (e: unknown): boolean =>
  ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '');

/**
 * A session's transcript in any project folder, ~/.claude's or an account's own (one not linked to
 * it): the most recently written, if it's in more than one.
 * @throws UserError when a folder can't be read, so whether it's there can't be told
 */
function newestTranscript(deps: CliDeps, id: string): string | undefined {
  const { store } = deps;
  const name = `${id}.jsonl`;
  let best: { file: string; at: number } | undefined;
  const seen = new Set<string>();
  const unreadable = (what: string, e: unknown): UserError =>
    new UserError(
      `Whether session ${id} is saved can’t be told: ${what} couldn’t be read (${errorText(e)}).`,
    );
  for (const config of [store.defaultDir, ...store.list().map((n) => store.configDirOf(n))]) {
    if (config === undefined) continue;
    const projects = path.join(config, 'projects');
    let dirs: string[];
    try {
      dirs = fs.readdirSync(projects);
    } catch (e) {
      if (absent(e)) continue;
      throw unreadable(projects, e);
    }
    for (const dir of dirs) {
      const file = path.join(projects, dir, name);
      let real: string;
      let at: number;
      try {
        real = fs.realpathSync(file);
        at = fs.statSync(real).mtimeMs;
      } catch (e) {
        if (absent(e)) continue;
        throw unreadable(path.join(projects, dir), e);
      }
      if (seen.has(real)) continue;
      seen.add(real);
      if (!best || at > best.at) best = { file, at };
    }
  }
  return best?.file;
}
