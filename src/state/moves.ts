/**
 * Moves as a copy in progress (services/sessions.ts, replaceSession). Each one has a record here
 * from before Claude Code makes the copy until the original is in the Trash and the records are
 * updated, or the copy is thrown away. A process stopped in between (a window closed, a script
 * killed) leaves its record behind, and SessionService.recoverMoves finishes or undoes that move.
 *
 *   moves/<copy id>.json
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isAccountName, isSessionId } from '../core/ids';
import { writeFileAtomic } from '../infra/atomicFile';
import { isRecord, readDirOrEmpty, readJsonOrUndefined } from '../infra/fsx';

export interface MoveRecord {
  /** The session being moved. */
  original: string;
  /** Its copy's ID. */
  copy: string;
  /** The account it's moving to. */
  account: string;
  /** The folder the session runs in. */
  folder: string;
  /** That account's config folder, where Claude Code may also have written the copy. */
  configDir: string | null;
  /** The process moving it. */
  pid: number;
  /** When that process started (Platform.processStart), to tell it from a later one with its pid. */
  pidStart?: string;
  startedAt: number;
  /**
   * The copy as Claude Code made it, once it's in place and named. A copy that differs from this
   * has been used since, and is never thrown away.
   */
  made?: { size: number; mtimeMs: number };
}

function parse(value: unknown): MoveRecord | undefined {
  if (!isRecord(value)) return undefined;
  const { original, copy, account, folder, configDir, pid, pidStart, startedAt, made } = value;
  if (!isSessionId(original) || !isSessionId(copy) || !isAccountName(account)) return undefined;
  if (typeof folder !== 'string' || !path.isAbsolute(folder)) return undefined;
  if (configDir !== null && (typeof configDir !== 'string' || !path.isAbsolute(configDir))) return undefined;
  if (!Number.isInteger(pid) || typeof startedAt !== 'number') return undefined;
  const r: MoveRecord = { original, copy, account, folder, configDir, pid: pid as number, startedAt };
  if (typeof pidStart === 'string') r.pidStart = pidStart;
  if (isRecord(made) && typeof made.size === 'number' && typeof made.mtimeMs === 'number')
    r.made = { size: made.size, mtimeMs: made.mtimeMs };
  return r;
}

export class MoveJournal {
  constructor(readonly dir: string) {}

  private file(copy: string): string {
    return path.join(this.dir, `${copy.toLowerCase()}.json`);
  }

  /** Record a move about to start. */
  start(r: MoveRecord): void {
    writeFileAtomic(this.file(r.copy), `${JSON.stringify(r)}\n`);
  }

  /** Record the copy as Claude Code made it (MoveRecord.made). */
  made(r: MoveRecord, made: { size: number; mtimeMs: number }): MoveRecord {
    const next = { ...r, made };
    writeFileAtomic(this.file(r.copy), `${JSON.stringify(next)}\n`);
    return next;
  }

  /** Whether a move's record is still here: nothing else has cleared it up. */
  has(copy: string): boolean {
    return fs.existsSync(this.file(copy));
  }

  /** The move is over, done or undone. */
  finish(copy: string): void {
    try {
      fs.unlinkSync(this.file(copy));
    } catch {
      // already gone
    }
  }

  /** Every recorded move; records that can't be read are skipped (and left for a person to see). */
  list(): MoveRecord[] {
    const out: MoveRecord[] = [];
    for (const name of readDirOrEmpty(this.dir)) {
      const m = /^(.+)\.json$/.exec(name);
      if (!m || !isSessionId(m[1])) continue;
      const r = parse(readJsonOrUndefined(path.join(this.dir, name)));
      if (r && r.copy.toLowerCase() === m[1].toLowerCase()) out.push(r);
    }
    return out;
  }
}
