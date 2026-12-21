/**
 * The command line's log: ~/.many-hats/logs/cli.log, a line per event, redacted like the
 * window's. It's kept to about a megabyte: the older half moves to cli.log.1.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ensureDir } from '../infra/fsx';
import { redactingLogger, type Logger } from '../infra/log';

const MAX_BYTES = 1024 * 1024;

export function fileLogger(file: string, maxBytes = MAX_BYTES, now: () => Date = () => new Date()): Logger {
  const write = (level: string, message: string): void => {
    try {
      ensureDir(path.dirname(file));
      if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > maxBytes)
        fs.renameSync(file, `${file}.1`);
      fs.appendFileSync(file, `${now().toISOString()} ${level} [${process.pid}] ${message}\n`, {
        mode: 0o600,
      });
    } catch {
      // A log that can't be written mustn't stop a command.
    }
  };
  return redactingLogger({
    debug: (m) => write('debug', m),
    info: (m) => write('info', m),
    warn: (m) => write('warn', m),
    error: (m) => write('error', m),
  });
}
