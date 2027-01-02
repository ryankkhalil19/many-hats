/**
 * Moving a file or folder, also to another disk (a mounted home folder, or a dev container's
 * volume), where a plain rename isn't possible.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Move source to target, which must not exist. To another disk it's copied under a temporary name,
 * put in place once whole, and only then removed from where it was. If a program wrote to it
 * meanwhile, the copy is dropped and the move fails: what was written last is never lost.
 */
export function movePath(source: string, target: string): void {
  try {
    fs.renameSync(source, target);
    return;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
  }
  const tmp = path.join(path.dirname(target), `.many-hats-move-${crypto.randomBytes(6).toString('hex')}`);
  const before = contentsOf(source);
  try {
    fs.cpSync(source, tmp, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    if (contentsOf(source) !== before)
      throw new Error(`${source} changed while it was being moved to another disk; try again`);
    fs.renameSync(tmp, target);
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
  fs.rmSync(source, { recursive: true });
}

/** Every file's path, size and time of its last change under p: differs once anything in it does. */
function contentsOf(p: string): string {
  const out: string[] = [];
  const visit = (file: string): void => {
    const st = fs.lstatSync(file, { bigint: true });
    out.push(`${file}\0${st.size}\0${st.mtimeNs}`);
    if (st.isDirectory()) for (const name of fs.readdirSync(file).sort()) visit(path.join(file, name));
  };
  visit(p);
  return out.join('\n');
}
