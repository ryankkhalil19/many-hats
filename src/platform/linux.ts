/**
 * Linux (WSL, SSH hosts and dev containers included): processes through /proc, logins in each
 * config folder's .credentials.json.
 *
 * /proc/<pid>/environ and /proc/<pid>/cmdline hold a process's environment and arguments as it
 * was started with them, separated by NUL bytes, readable for the user's own processes. That
 * covers every claude process an editor starts.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Platform, ProcessEnv } from './types';

const ENV_CACHE_MAX = 500;

/** A process in /proc/<pid>/stat: `pid (name) state ppid … starttime …`. */
export interface ProcStat {
  name: string;
  state: string;
  ppid: number;
  /** In clock ticks since the system started. */
  startTime: string;
}

/** The name can hold spaces and brackets, so it ends at the last ")". */
export function parseStat(text: string): ProcStat | undefined {
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open < 0 || close < open) return undefined;
  const rest = text
    .slice(close + 1)
    .trim()
    .split(/\s+/); // rest[0] is field 3 (state); the start time is field 22
  const ppid = Number(rest[1]);
  const startTime = rest[19];
  if (!rest[0] || !Number.isInteger(ppid) || !startTime) return undefined;
  return { name: text.slice(open + 1, close), state: rest[0], ppid, startTime };
}

/** The variables that decide an account, from a process's arguments and environment. A token's value is never kept. */
export function processEnvOf(args: readonly string[], environ: readonly string[]): ProcessEnv {
  const get = (name: string): string | undefined => {
    const found = environ.find((v) => v.startsWith(`${name}=`));
    return found?.slice(name.length + 1);
  };
  const uuid = get('CLAUDE_CODE_ACCOUNT_UUID');
  return {
    configDir: get('CLAUDE_CONFIG_DIR') || undefined,
    viaLauncher: get('MANY_HATS_LAUNCHER') === '1',
    background: get('MANY_HATS_BACKGROUND') === '1',
    tab:
      args.some(
        (a, i) =>
          a === '--input-format=stream-json' || (a === '--input-format' && args[i + 1] === 'stream-json'),
      ) && /^(?:0|false|no|off)?$/.test(get('CLAUDE_CODE_CONFIG_PROBE') ?? ''),
    tokenAuth: Boolean(get('CLAUDE_CODE_OAUTH_TOKEN')),
    tokenAccountUuid: uuid && /^[0-9a-fA-F-]{36}$/.test(uuid) ? uuid.toLowerCase() : undefined,
  };
}

/** How much later than its record a process must have started to be another one: clocks get adjusted. */
const CLOCK_SLACK_MS = 60_000;
/** Clock ticks a second in /proc (USER_HZ): 100 on every architecture Claude Code runs on. */
const TICKS_PER_SECOND = 100;

/**
 * Whether the process a record names is gone although something has its pid: it's a zombie, or
 * another program that started after the record was made. When in doubt it isn't gone: a session
 * taken for closed could be deleted under its tab.
 * @param startedAt when the record says its process started, in ms
 */
export function isGone(pid: number, startedAt?: number, proc = '/proc'): boolean {
  const read = (...parts: string[]): string | undefined => readProc(proc, ...parts);
  const stat = parseStat(read(String(pid), 'stat') ?? '');
  if (!stat) return false;
  if (stat.state === 'Z') return true;
  if (startedAt === undefined || isClaude(stat, read(String(pid), 'cmdline')?.split('\0')[0])) return false;
  const boot = Number(/^btime (\d+)$/m.exec(read('stat') ?? '')?.[1]);
  const started = (boot + Number(stat.startTime) / TICKS_PER_SECOND) * 1000;
  return started > startedAt + CLOCK_SLACK_MS; // false when it can't be told (NaN)
}

/** Its files have no size to go by, so they're read to their end. */
function readProc(...parts: string[]): string | undefined {
  try {
    return fs.readFileSync(path.join(...parts), 'utf8');
  } catch {
    return undefined; // the process exited meanwhile, or isn't this user's
  }
}

/** A process named claude: by the name it was started under, or by its first argument. */
function isClaude(stat: ProcStat, command: string | undefined): boolean {
  return stat.name === 'claude' || path.basename(command ?? '') === 'claude';
}

export class LinuxPlatform implements Platform {
  readonly name = 'Linux';
  readonly supported = true;
  private readonly envCache = new Map<number, ProcessEnv>();

  /** @param proc /proc; another folder in tests */
  constructor(private readonly proc = '/proc') {}

  claudeChildren(parentPid: number): Promise<number[]> {
    return Promise.resolve(this.claudePids((s) => s.ppid === parentPid));
  }

  processEnv(pid: number): Promise<ProcessEnv | undefined> {
    return Promise.resolve(this.readEnv(pid));
  }

  forgetEnv(pid: number): void {
    this.envCache.delete(pid);
  }

  pruneEnvCache(alive: ReadonlySet<number>): void {
    for (const pid of this.envCache.keys()) if (!alive.has(pid)) this.envCache.delete(pid);
  }

  processStart(pid: number): Promise<string | undefined> {
    const stat = this.stat(pid);
    if (!stat || stat.state === 'Z') return Promise.resolve(undefined);
    // Ticks count from the system's start, so the same pid and ticks can come again after a restart.
    const boot = this.read('sys', 'kernel', 'random', 'boot_id')?.trim() ?? '';
    return Promise.resolve(`${boot} ${stat.startTime}`);
  }

  processesUsing(configDir: string): Promise<number> {
    const target = path.resolve(configDir);
    const using = this.claudePids(() => true).filter((pid) => {
      const dir = this.readEnv(pid)?.configDir;
      return dir !== undefined && path.resolve(dir) === target;
    });
    return Promise.resolve(using.length);
  }

  deleteStoredLogin(configDir: string): Promise<void> {
    return fs.promises.rm(path.join(configDir, '.credentials.json'), { force: true }); // missing is fine
  }

  /** Running processes named claude. */
  private claudePids(wanted: (s: ProcStat) => boolean): number[] {
    let entries: string[];
    try {
      entries = fs.readdirSync(this.proc);
    } catch {
      return [];
    }
    const pids: number[] = [];
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      const stat = this.stat(pid);
      if (!stat || stat.state === 'Z' || !wanted(stat)) continue;
      if (isClaude(stat, this.list(pid, 'cmdline')?.[0])) pids.push(pid);
    }
    return pids;
  }

  private readEnv(pid: number): ProcessEnv | undefined {
    const hit = this.envCache.get(pid);
    if (hit) return hit;
    const environ = this.list(pid, 'environ');
    const args = this.list(pid, 'cmdline');
    // Empty while the process is being started or has just ended: not known, so not remembered.
    if (!environ?.length || !args?.length) return undefined;
    const env = processEnvOf(args, environ);
    this.envCache.set(pid, env);
    if (this.envCache.size > ENV_CACHE_MAX) {
      const oldest = this.envCache.keys().next().value;
      if (oldest !== undefined) this.envCache.delete(oldest);
    }
    return env;
  }

  private stat(pid: number): ProcStat | undefined {
    const text = this.read(String(pid), 'stat');
    return text === undefined ? undefined : parseStat(text);
  }

  /** A NUL-separated file's entries. */
  private list(pid: number, file: string): string[] | undefined {
    return this.read(String(pid), file)
      ?.split('\0')
      .filter((v) => v !== '');
  }

  private read(...parts: string[]): string | undefined {
    return readProc(this.proc, ...parts);
  }
}
