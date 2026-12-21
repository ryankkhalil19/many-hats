/**
 * Claude Code's transcripts: <config>/projects/<project key>/<session id>.jsonl, append-only.
 *
 * Claude Code appends the facts the sidebar shows as single short lines: {"type":"custom-title"}
 * (a rename), {"type":"ai-title"} (its automatic title), {"type":"summary"} and
 * {"type":"last-prompt"}. Each file is read once, then only the bytes appended since.
 *
 * Which account a session belongs to is deliberately NOT read from here. A transcript carries a
 * {"type":"session-owner"}, but that's the login the session was first saved under, which Claude
 * Code writes again unchanged on every resume. It says nothing about where the session runs now;
 * Many Hats keeps its own record of that (state/assignments). The owner is read for two things.
 * Claude Code can refuse to continue a session on an account other than its owner ("Nothing was
 * sent: this session can't continue on your current sign-in"), so a move to another login is made
 * as a copy that login owns (moveKind in services/refusals.ts). And a refusal is explained: Claude
 * Code saves it as a synthetic assistant message with "apiError":"stored_login_refused", and the
 * sidebar offers to move the session back to its owner.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Compat } from './compat';
import { UserError } from '../core/errors';
import { isSessionId } from '../core/ids';
import { lstatOrUndefined, readDirOrEmpty } from '../infra/fsx';
import { projectDir } from './paths';

export interface TranscriptFacts {
  customTitle?: string;
  aiTitle?: string;
  summary?: string;
  lastPrompt?: string;
  /** The account ID in its latest session-owner record: the login Claude Code says it began on. */
  owner?: string;
  /** The organization in that record, if it names one. */
  ownerOrg?: string;
  /** Set while the session's latest reply is Claude Code refusing to send it on this sign-in. */
  refusal?: Refusal;
}

/** Claude Code's refusal to continue a session on the sign-in it was resumed on. */
export interface Refusal {
  /** When it was saved (ISO), if the record says. */
  at?: string;
  /** Claude Code's reason, e.g. "session_owner_profile", if the record says. */
  reason?: string;
}

export interface SessionInfo {
  id: string;
  file: string;
  title: string;
  renamed: boolean;
  mtimeMs: number;
  size: number;
  owner?: string;
  ownerOrg?: string;
  refusal?: Refusal;
}

// Claude Code writes these entries as single lines with a top-level {"type":"…"}. Quotes inside
// message text are escaped (\"type\"), so a line's "type":" keys are its records' own, and these
// can't match what someone typed.
const TYPE_KEY = '"type":"';
const FACTS = new Set(['custom-title', 'ai-title', 'last-prompt', 'summary', 'session-owner']);
/**
 * Every reply is one line with this type at its top level, and no other record nests one (checked
 * against 268,000 replies in real transcripts).
 */
const REPLY = 'assistant';
const USER = 'user';
const REFUSED = '"apiError":"stored_login_refused"';
const SIDECHAIN = '"isSidechain":true';
const SYNTHETIC = '"model":"<synthetic>"';
const COMPACTED = '"subtype":"compact_boundary"';
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const REASON = /^[a-z0-9_.-]{1,64}$/i;
const MAX_FACT_LINE = 256 * 1024;
const CHUNK = 1 << 20;
const NEWLINE = 0x0a;
const MAX_TITLE = 120;

interface CacheEntry {
  ino: number;
  size: number;
  facts: TranscriptFacts;
  carry: Buffer;
  firstLineChecked: boolean;
}

/** Reads transcripts incrementally; one instance per window keeps what it has read. */
export class TranscriptReader {
  private readonly cache = new Map<string, CacheEntry>();

  constructor(private readonly compat?: Compat) {}

  /**
   * What a transcript says about its session. The first call reads the whole file; later calls
   * read only what was appended. A file that shrank or was replaced is read again from the top.
   * Lines are split on newline bytes, which never occur inside a multi-byte character.
   */
  facts(file: string): TranscriptFacts & { size: number; mtimeMs: number } {
    const st = fs.statSync(file);
    let entry = this.cache.get(file);
    if (!entry || entry.ino !== st.ino || st.size < entry.size) {
      entry = { ino: st.ino, size: 0, facts: {}, carry: Buffer.alloc(0), firstLineChecked: false };
    }
    if (st.size > entry.size) {
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.allocUnsafe(CHUNK);
        let pos = entry.size;
        let carry = entry.carry;
        while (pos < st.size) {
          const n = fs.readSync(fd, buf, 0, Math.min(CHUNK, st.size - pos), pos);
          if (n <= 0) break;
          pos += n;
          const data = carry.length ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n);
          const last = data.lastIndexOf(NEWLINE);
          if (last < 0) {
            carry = Buffer.from(data);
            continue;
          }
          const lines = data.toString('utf8', 0, last).split('\n');
          if (!entry.firstLineChecked && lines[0] !== undefined) {
            entry.firstLineChecked = true;
            this.checkFirstLine(lines[0]);
          }
          for (const line of lines) absorb(entry.facts, line);
          carry = Buffer.from(data.subarray(last + 1));
        }
        entry.size = pos;
        entry.carry = carry;
      } finally {
        fs.closeSync(fd);
      }
      this.cache.set(file, entry);
    }
    return { ...entry.facts, size: st.size, mtimeMs: st.mtimeMs };
  }

  /** The sessions in a project folder, newest first. */
  listSessions(dir: string, limit = 200): SessionInfo[] {
    const found: { id: string; file: string; mtimeMs: number }[] = [];
    for (const name of readDirOrEmpty(dir)) {
      if (!name.endsWith('.jsonl')) continue;
      const id = name.slice(0, -'.jsonl'.length);
      if (!isSessionId(id)) continue;
      const file = path.join(dir, name);
      const st = lstatOrUndefined(file);
      if (st?.isFile()) found.push({ id: id.toLowerCase(), file, mtimeMs: st.mtimeMs });
    }
    found.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const sessions: SessionInfo[] = [];
    for (const { id, file } of found.slice(0, limit)) {
      let facts;
      try {
        facts = this.facts(file);
      } catch {
        continue; // gone meanwhile
      }
      const info: SessionInfo = {
        id,
        file,
        title: titleOf(facts),
        renamed: Boolean(facts.customTitle),
        mtimeMs: facts.mtimeMs,
        size: facts.size,
      };
      if (facts.owner) info.owner = facts.owner;
      if (facts.ownerOrg) info.ownerOrg = facts.ownerOrg;
      if (facts.refusal) info.refusal = facts.refusal;
      sessions.push(info);
    }
    return sessions;
  }

  /** Forget files that no longer exist, so the cache can't grow without bound. */
  prune(keep: Set<string>): void {
    for (const file of this.cache.keys()) if (!keep.has(file)) this.cache.delete(file);
  }

  private checkFirstLine(line: string): void {
    if (!this.compat || !line.trim()) return;
    let ok: boolean;
    try {
      const v = JSON.parse(line) as unknown;
      ok = typeof v === 'object' && v !== null && typeof (v as { type?: unknown }).type === 'string';
    } catch {
      ok = false;
    }
    this.compat.observe(
      'transcripts',
      ok ? 1 : 0,
      ok ? 0 : 1,
      'transcript lines are not JSON entries with a type',
    );
  }
}

function absorb(facts: TranscriptFacts, line: string): void {
  if (line.length > MAX_FACT_LINE) {
    // Too long to be a fact or a refusal, and looked at only while a refusal stands (long lines
    // are most of a transcript's bytes): a long reply after it means it's no longer the last.
    if (facts.refusal && line.includes(`${TYPE_KEY}${REPLY}"`) && !line.includes(SIDECHAIN))
      delete facts.refusal;
    return;
  }
  const kind = kindOf(line);
  if (kind === REPLY) {
    // Every reply settles whether the latest one is a refusal; a subagent's isn't the session's.
    if (line.includes(SIDECHAIN)) return;
    const refusal = line.includes(REFUSED) ? refusalIn(line) : undefined;
    if (refusal) facts.refusal = refusal;
    else delete facts.refusal;
    return;
  }
  if (!kind) return;
  const o = record(line);
  if (!o) return;
  const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  switch (o.type) {
    case 'custom-title':
      facts.customTitle = text(o.customTitle) ?? facts.customTitle;
      break;
    case 'ai-title':
      facts.aiTitle = text(o.aiTitle) ?? facts.aiTitle;
      break;
    case 'summary':
      facts.summary = text(o.summary) ?? facts.summary;
      break;
    case 'last-prompt':
      facts.lastPrompt = text(o.lastPrompt) ?? facts.lastPrompt;
      break;
    case 'session-owner': {
      const owner = text(o.accountUuid)?.toLowerCase();
      if (!owner) break;
      facts.owner = owner;
      const org = text(o.organizationUuid)?.toLowerCase();
      if (org) facts.ownerOrg = org;
      else delete facts.ownerOrg;
      break;
    }
    default:
  }
}

/** The line's reply or fact type, if it has one: one pass over its "type" keys. */
function kindOf(line: string): string | undefined {
  let found: string | undefined;
  for (let i = line.indexOf(TYPE_KEY); i !== -1; i = line.indexOf(TYPE_KEY, i + TYPE_KEY.length)) {
    const start = i + TYPE_KEY.length;
    const value = line.slice(start, line.indexOf('"', start));
    if (value === REPLY) return REPLY;
    if (FACTS.has(value)) found = value;
  }
  return found;
}

function firstType(line: string): string | undefined {
  const i = line.indexOf(TYPE_KEY);
  if (i < 0) return undefined;
  const start = i + TYPE_KEY.length;
  return line.slice(start, line.indexOf('"', start));
}

function record(line: string): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(line);
    return typeof v === 'object' && v !== null && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** The refusal in a reply line, if it is Claude Code's own (a synthetic reply, not the model's). */
function refusalIn(line: string): Refusal | undefined {
  const o = record(line);
  if (o?.type !== 'assistant' || o.apiError !== 'stored_login_refused') return undefined;
  const message = o.message;
  const model =
    typeof message === 'object' && message !== null ? (message as { model?: unknown }).model : undefined;
  if (model !== '<synthetic>') return undefined;
  // Both end up in the diagnostics report: kept only in the shape Claude Code writes them.
  const refusal: Refusal = {};
  if (typeof o.timestamp === 'string' && ISO_TIME.test(o.timestamp)) refusal.at = o.timestamp;
  const params = o.apiErrorParams;
  const reason =
    typeof params === 'object' && params !== null ? (params as { refusal?: unknown }).refusal : undefined;
  if (typeof reason === 'string' && REASON.test(reason)) refusal.reason = reason;
  return refusal;
}

/** The title Claude Code shows: a rename, else its own title, else the last prompt. */
export function titleOf(f: TranscriptFacts): string {
  const t = fullTitleOf(f);
  return t.length > MAX_TITLE ? `${t.slice(0, MAX_TITLE - 3)}…` : t;
}

/** titleOf, not shortened: what a copy is named after. */
export function fullTitleOf(f: TranscriptFacts): string {
  const raw = f.customTitle ?? f.aiTitle ?? f.summary ?? f.lastPrompt?.split('\n')[0] ?? '';
  return raw.replace(/\s+/g, ' ').trim() || 'Untitled';
}

/** What a transcript holds of its conversation since its last compaction, for checking a copy. */
export interface ConversationCount {
  /** The model's replies: the session's own, not its subagents', and not Claude Code's errors. */
  replies: number;
  /** The session's user lines: prompts, tool results and summaries. */
  userLines: number;
  /** Whether it was compacted: then a copy starts at the last compaction, and has it too. */
  compacted: boolean;
}

/**
 * Counts a transcript's conversation since its last compaction. A copy Claude Code makes starts at
 * that compaction and has every reply and user line from there (and may have more: a compaction
 * keeps recent messages, and the copy writes them after its boundary). Claude Code's errors and
 * refusals are "<synthetic>" replies, and aren't counted. A record's own type is its first "type"
 * key: Claude Code writes it before the message.
 */
export function conversationCount(file: string): ConversationCount {
  const out: ConversationCount = { replies: 0, userLines: 0, compacted: false };
  const count = (line: string): void => {
    if (line.includes(SIDECHAIN)) return;
    if (kindOf(line) === REPLY) {
      if (!line.includes(SYNTHETIC)) out.replies++;
    } else if (firstType(line) === USER) {
      out.userLines++;
    } else if (line.length <= MAX_FACT_LINE && line.includes(COMPACTED)) {
      const o = record(line);
      if (o?.type !== 'system' || o.subtype !== 'compact_boundary') return;
      out.replies = 0;
      out.userLines = 0;
      out.compacted = true;
    }
  };
  eachLine(file, count);
  return out;
}

/** Every line of a file, read a MiB at a time, so a transcript of any size fits. */
function eachLine(file: string, fn: (line: string) => void): void {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(CHUNK);
    let carry = Buffer.alloc(0);
    for (
      let got = fs.readSync(fd, buf, 0, CHUNK, null);
      got > 0;
      got = fs.readSync(fd, buf, 0, CHUNK, null)
    ) {
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, got)]) : buf.subarray(0, got);
      const last = data.lastIndexOf(NEWLINE);
      if (last < 0) {
        carry = Buffer.from(data);
        continue;
      }
      for (const line of data.toString('utf8', 0, last).split('\n')) fn(line);
      carry = Buffer.from(data.subarray(last + 1));
    }
    if (carry.length) fn(carry.toString('utf8'));
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The owner its latest owner record names (TranscriptFacts.owner and ownerOrg), read from only the
 * last few MiB: Claude Code writes one each time it saves the session, so it's near the end.
 * @returns undefined when there's no owner record there (TranscriptReader.facts reads all of it)
 */
export function ownerNearEnd(
  file: string,
  bytes = 4 << 20,
): { owner: string; ownerOrg?: string } | undefined {
  const fd = fs.openSync(file, 'r');
  let text: string;
  try {
    const size = fs.fstatSync(fd).size;
    const at = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - at);
    const got = fs.readSync(fd, buf, 0, buf.length, at);
    text = buf.toString('utf8', 0, got);
    // The first line read may have begun before: only whole lines count.
    if (at > 0) text = text.slice(text.indexOf('\n') + 1);
  } finally {
    fs.closeSync(fd);
  }
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? '';
    if (line.length > MAX_FACT_LINE || !line.includes('session-owner')) continue;
    const o = record(line);
    if (o?.type !== 'session-owner' || typeof o.accountUuid !== 'string' || !o.accountUuid.trim()) continue;
    const org = typeof o.organizationUuid === 'string' ? o.organizationUuid.trim().toLowerCase() : '';
    return { owner: o.accountUuid.trim().toLowerCase(), ...(org ? { ownerOrg: org } : {}) };
  }
  return undefined;
}

/** How a transcript is made up, without its messages: for a bug report. */
export interface TranscriptShape {
  /** Its first few records' types; a system record's as system/<subtype>. */
  head: string[];
  /** The account UUID of each owner record, in order. */
  owners: string[];
  /** How many Remote Control records it has. */
  bridges: number;
}

/** A transcript's shape (TranscriptShape), from the whole of it however large. */
export function transcriptShape(file: string, headLength = 8): TranscriptShape {
  const out: TranscriptShape = { head: [], owners: [], bridges: 0 };
  eachLine(file, (line) => {
    if (!line.trim()) return;
    const type = firstType(line);
    if (out.head.length < headLength) {
      const subtype = type === 'system' && line.length <= MAX_FACT_LINE ? record(line)?.subtype : undefined;
      out.head.push(type === 'system' && typeof subtype === 'string' ? `system/${subtype}` : (type ?? '?'));
    }
    if (type === 'bridge-session') out.bridges++;
    if (type !== 'session-owner' || line.length > MAX_FACT_LINE) return;
    const uuid = record(line)?.accountUuid;
    out.owners.push(typeof uuid === 'string' ? uuid.toLowerCase() : '');
  });
  return out;
}

/**
 * Every session that has a transcript, in any project: for forgetting records of sessions that
 * are gone. undefined: the projects folder couldn't be read, so nothing should be forgotten.
 */
/**
 * Whether a session has been saved. Claude Code writes a session's transcript with its first
 * message, so a tab that was opened and never used has none, and nothing to reopen.
 * @param cwd the folder it runs in, where its transcript normally is (else every project is looked at)
 */
export function hasTranscript(claudeDir: string, sessionId: string, cwd?: string): boolean {
  const file = `${sessionId.toLowerCase()}.jsonl`;
  if (cwd && fs.existsSync(path.join(projectDir(claudeDir, cwd), file))) return true;
  const projects = path.join(claudeDir, 'projects');
  return readDirOrEmpty(projects).some((d) => fs.existsSync(path.join(projects, d, file)));
}

export function allSessionIds(claudeDir: string): Set<string> | undefined {
  const projects = path.join(claudeDir, 'projects');
  let dirs: string[];
  try {
    dirs = fs.readdirSync(projects);
  } catch {
    return undefined;
  }
  const ids = new Set<string>();
  for (const d of dirs) {
    for (const name of readDirOrEmpty(path.join(projects, d))) {
      if (!name.endsWith('.jsonl')) continue;
      const id = name.slice(0, -'.jsonl'.length);
      if (isSessionId(id)) ids.add(id.toLowerCase());
    }
  }
  return ids;
}

/**
 * Rename a session the way Claude Code does: append a custom-title line to its transcript.
 * Waits briefly if the last line is still being written, so two writers' lines never interleave.
 */
export async function renameSession(
  file: string,
  sessionId: string,
  title: string,
  sleep = defaultSleep,
): Promise<string> {
  if (!isSessionId(sessionId)) throw new UserError('That is not a session id.');
  const clean = title.replace(/\s+/g, ' ').trim();
  if (!clean) throw new UserError('A title can’t be empty.');
  if (clean.length > 200) throw new UserError('Keep titles under 200 characters.');
  for (let attempt = 0; ; attempt++) {
    const st = fs.statSync(file);
    if (st.size === 0 || endsWithNewline(file, st.size)) break;
    if (attempt >= 20) throw new UserError('Claude is still writing to this session. Try again in a moment.');
    await sleep(50);
  }
  fs.appendFileSync(file, `${JSON.stringify({ type: 'custom-title', sessionId, customTitle: clean })}\n`);
  return clean;
}

function endsWithNewline(file: string, size: number): boolean {
  const fd = fs.openSync(file, 'r');
  try {
    const b = Buffer.alloc(1);
    fs.readSync(fd, b, 0, 1, size - 1);
    return b[0] === NEWLINE;
  } finally {
    fs.closeSync(fd);
  }
}

/** Everything on disk that belongs to one session: what Delete moves to the Trash. */
export function sessionPaths(claudeDir: string, projectFolder: string, sessionId: string): string[] {
  if (!isSessionId(sessionId)) return [];
  const candidates = [
    path.join(projectFolder, `${sessionId}.jsonl`),
    path.join(projectFolder, sessionId),
    path.join(claudeDir, 'file-history', sessionId),
    path.join(claudeDir, 'session-env', sessionId),
    path.join(claudeDir, 'tasks', sessionId),
    path.join(claudeDir, 'debug', `${sessionId}.txt`),
  ];
  for (const name of readDirOrEmpty(path.join(claudeDir, 'todos'))) {
    if (name.startsWith(sessionId)) candidates.push(path.join(claudeDir, 'todos', name));
  }
  return candidates.filter((p) => lstatOrUndefined(p) !== undefined);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
