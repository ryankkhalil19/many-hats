/**
 * Sessions that moved to another login as a copy, for scripts that keep session IDs
 * (`many-hats resolve`). One line per move, written when its original went to the Trash
 * (SessionService.finishRecords), from a window, the command line or recovery. A move that left
 * both sessions in place (the Trash refused the original, or recovery found the copy used), was
 * undone, or whose copy was kept for a report, has none: the original's ID still stands.
 *
 *   moved.jsonl     {"from":"<id>","to":"<copy id>","account":"<account>","at":<ms>} per line
 *   moved.1.jsonl   the lines before, once moved.jsonl passed MAX_BYTES (at least 5,000 moves)
 *
 * A move cancelled after its line was written (recovery undid it) gets a line back to itself,
 * {"from":"<id>","to":"<id>"}: the latest line of an ID is the one that counts.
 *
 * Appended without a lock: one short line per append. Only renaming moved.jsonl to moved.1.jsonl
 * takes one (moved.lock), so two processes never both rename, which would put a new, short
 * moved.jsonl over the lines just kept. A line appended meanwhile is in one file or the other,
 * and both are read.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isAccountName, isSessionId } from '../core/ids';
import { isRecord } from '../infra/fsx';

export interface Moved {
  /** The session that moved: its original ID. */
  from: string;
  /** Its copy's ID, the session from then on. */
  to: string;
  /** The account it moved to. */
  account: string;
  at: number;
}

const MAX_BYTES = 1 << 20;
/** A lock older than this was left by a process that died holding it. */
const STALE_LOCK_MS = 10_000;

function parse(line: string): Moved | undefined {
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(v)) return undefined;
  const { from, to, account, at } = v;
  if (!isSessionId(from) || !isSessionId(to) || !isAccountName(account) || typeof at !== 'number')
    return undefined;
  return { from: from.toLowerCase(), to: to.toLowerCase(), account, at };
}

export class MovedLog {
  private readonly older: string;
  private readonly lock: string;

  constructor(
    readonly file: string,
    private readonly maxBytes = MAX_BYTES,
  ) {
    this.older = file.replace(/\.jsonl$/, '.1.jsonl');
    this.lock = file.replace(/\.jsonl$/, '.lock');
  }

  /** Record a move whose original went to the Trash. */
  add(m: Moved): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    this.rotate();
    const line = { from: m.from.toLowerCase(), to: m.to.toLowerCase(), account: m.account, at: m.at };
    // A line cut short (a full disk) would swallow this one: it starts a line of its own.
    fs.appendFileSync(this.file, `${this.endsLine() ? '' : '\n'}${JSON.stringify(line)}\n`, { mode: 0o600 });
  }

  /**
   * Every move recorded, by the ID it moved from: the latest, if one was recorded twice.
   * A line that isn't a move is skipped.
   * @throws when a file is there but can't be read
   */
  read(): Map<string, Moved> {
    // The newer file first: if it's renamed meanwhile, its lines are then read as the older one.
    const [newer, older] = [this.file, this.older].map((file) => {
      try {
        return fs.readFileSync(file, 'utf8');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return '';
        throw e;
      }
    });
    const out = new Map<string, Moved>();
    for (const line of `${older ?? ''}\n${newer ?? ''}`.split('\n')) {
      const m = line.trim() ? parse(line) : undefined;
      if (m) out.set(m.from, m);
    }
    return out;
  }

  /** moved.jsonl to moved.1.jsonl once it's full, by one process at a time. */
  private rotate(): void {
    if ((this.size() ?? 0) < this.maxBytes) return;
    let fd: number;
    try {
      fd = fs.openSync(this.lock, 'wx', 0o600);
    } catch {
      // Another process is renaming it. One that died holding the lock leaves it: cleared later.
      try {
        if (Date.now() - fs.statSync(this.lock).mtimeMs > STALE_LOCK_MS)
          fs.rmSync(this.lock, { force: true });
      } catch {
        // gone meanwhile
      }
      return;
    }
    try {
      // Still full: no other process renamed it between the look above and the lock.
      if ((this.size() ?? 0) >= this.maxBytes) fs.renameSync(this.file, this.older);
    } finally {
      fs.closeSync(fd);
      fs.rmSync(this.lock, { force: true });
    }
  }

  /** Whether moved.jsonl is empty, missing, or ends with a whole line. */
  private endsLine(): boolean {
    let fd: number;
    try {
      fd = fs.openSync(this.file, 'r');
    } catch {
      return true;
    }
    try {
      const size = fs.fstatSync(fd).size;
      if (size === 0) return true;
      const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, size - 1);
      return last[0] === 0x0a;
    } finally {
      fs.closeSync(fd);
    }
  }

  private size(): number | undefined {
    try {
      return fs.statSync(this.file).size;
    } catch {
      return undefined;
    }
  }
}
