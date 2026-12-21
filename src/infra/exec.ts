/**
 * Running other programs: always with a timeout and a bounded output, never through a shell, and
 * with nothing on their input.
 */
import * as cp from 'node:child_process';

export interface RunOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  cwd?: string;
  /**
   * Stops the program when aborted. The run fails with an AbortError once the program has exited,
   * never before: what it writes while it stops is done by then.
   */
  signal?: AbortSignal;
  /** How long a program asked to stop (SIGTERM) gets before it's killed (SIGKILL). */
  graceMs?: number;
}

export type Runner = (file: string, args: readonly string[], options?: RunOptions) => Promise<string>;

const STOP_GRACE_MS = 10_000;

function abortError(cause: unknown): Error {
  return Object.assign(new Error('The operation was aborted', { cause }), { name: 'AbortError' });
}

export const run: Runner = (file, args, options = {}) =>
  new Promise((resolve, reject) => {
    const { signal } = options;
    if (signal?.aborted) {
      reject(abortError(signal.reason));
      return;
    }
    const timers: NodeJS.Timeout[] = [];
    let timedOut = false;
    // A program of its own that it left holding its output open isn't waited for past a second.
    const letGoOfOutput = (): void => {
      timers.push(
        setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
        }, 1000),
      );
    };
    // Node's own timeout and signal options don't wait for the program to exit, nor kill one that
    // ignores SIGTERM: stopped here, it gets SIGTERM, then SIGKILL after the grace.
    const stop = (): void => {
      child.kill('SIGTERM');
      if (child.exitCode !== null || child.signalCode !== null) letGoOfOutput();
      else child.once('exit', letGoOfOutput);
      timers.push(setTimeout(() => child.kill('SIGKILL'), options.graceMs ?? STOP_GRACE_MS));
    };
    const child = cp.execFile(
      file,
      args,
      { maxBuffer: 16 * 1024 * 1024, env: options.env, cwd: options.cwd, windowsHide: true },
      (err, stdout) => {
        for (const t of timers) clearTimeout(t);
        signal?.removeEventListener('abort', stop);
        if (signal?.aborted) reject(abortError(err));
        else if (timedOut)
          // Even one that exits cleanly when stopped didn't finish.
          reject(
            Object.assign(err ?? new Error(`${file} took longer than ${timeoutMs} ms`), {
              killed: true,
              signal: 'SIGTERM',
            }),
          );
        else if (err) reject(err instanceof Error ? err : new Error(`${file} failed`));
        else resolve(String(stdout));
      },
    );
    const timeoutMs = options.timeoutMs ?? 15000;
    timers.push(
      setTimeout(() => {
        timedOut = true;
        stop();
      }, timeoutMs),
    );
    signal?.addEventListener('abort', stop, { once: true });
    // Nothing is ever written to a child's input. Closing it at once spares a program that reads
    // it a wait: Claude Code's `-p` waits 3 seconds for input that would never come.
    child.stdin?.end();
  });
