/**
 * The Trash outside an editor: macOS' own trash command (macOS 15 and later), which puts files
 * back where Finder's Put Back finds them. A file that isn't there to begin with is an error. A
 * run that fails but moved the file anyway counts as done; one that reports success but left the
 * file doesn't.
 */
import * as fs from 'node:fs';
import type { Runner } from '../infra/exec';
import { lstatOrUndefined } from '../infra/fsx';
import type { Trash } from '../services/sessions';

export const TRASH_COMMAND = '/usr/bin/trash';
const TRASH_TIMEOUT_MS = 30_000;

export function commandTrash(run: Runner, command = TRASH_COMMAND): Trash {
  return {
    async trash(p: string): Promise<void> {
      if (!lstatOrUndefined(p)) throw new Error(`${p} isn’t there`);
      if (!fs.existsSync(command))
        throw new Error(`macOS’ trash command (${command}, macOS 15 and later) isn’t on this Mac`);
      try {
        await run(command, [p], { timeoutMs: TRASH_TIMEOUT_MS });
      } catch (e) {
        if (!lstatOrUndefined(p)) return;
        throw e;
      }
      if (lstatOrUndefined(p)) throw new Error(`${p} is still there after ${command} ran`);
    },
  };
}
