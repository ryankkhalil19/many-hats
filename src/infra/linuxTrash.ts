/**
 * The Trash on Linux, by the freedesktop.org specification that GNOME, KDE and the others share:
 * the file goes to ~/.local/share/Trash/files, with a note of where it was in Trash/info, so a file
 * manager can restore it. Many Hats does this itself because the editor can't in a remote window
 * (WSL, SSH, a dev container), and on a desktop needs a helper that may not be installed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { lstatOrUndefined } from './fsx';

const MAX_NAMES = 10_000;

/** The user's Trash folder. */
export function linuxTrashDir(home: string, env: NodeJS.ProcessEnv): string {
  const data = env.XDG_DATA_HOME;
  // An editor installed as a snap gives its processes a data folder of its own: not where the user's Trash is.
  const own = data && path.isAbsolute(data) && !data.startsWith(path.join(home, 'snap') + path.sep);
  return path.join(own ? data : path.join(home, '.local', 'share'), 'Trash');
}

/** Local time as the specification writes it: 2027-01-31T09:05:00. */
function deletionDate(d: Date): string {
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

/** Move a file or folder (a link itself, never what it points to) to the Trash. */
export function trashOnLinux(p: string, trashDir: string, now = new Date()): void {
  const source = path.resolve(p);
  if (!lstatOrUndefined(source)) throw new Error(`${source} isn’t there`);
  const files = path.join(trashDir, 'files');
  const info = path.join(trashDir, 'info');
  for (const d of [files, info]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  const note = `[Trash Info]\nPath=${source.split('/').map(encodeURIComponent).join('/')}\nDeletionDate=${deletionDate(now)}\n`;
  const { target, noteFile } = claimName(files, info, path.basename(source), note);
  try {
    moveTo(source, target);
  } catch (e) {
    fs.rmSync(noteFile, { force: true });
    throw e;
  }
}

/** A name that's free in both folders, claimed by creating its note: two windows never get the same one. */
function claimName(
  files: string,
  info: string,
  base: string,
  note: string,
): { target: string; noteFile: string } {
  const { name, ext } = path.parse(base);
  for (let i = 1; i <= MAX_NAMES; i++) {
    const candidate = i === 1 ? base : `${name}.${i}${ext}`;
    const target = path.join(files, candidate);
    if (lstatOrUndefined(target)) continue;
    const noteFile = path.join(info, `${candidate}.trashinfo`);
    try {
      fs.writeFileSync(noteFile, note, { flag: 'wx', mode: 0o600 });
      return { target, noteFile };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  throw new Error(`The Trash has too many files named ${base}`);
}

function moveTo(source: string, target: string): void {
  try {
    fs.renameSync(source, target);
    return;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
  }
  // On another disk (a mounted home folder, say): copy it whole, and only then remove it.
  try {
    fs.cpSync(source, target, {
      recursive: true,
      verbatimSymlinks: true,
      preserveTimestamps: true,
      errorOnExist: true,
      force: false,
    });
  } catch (e) {
    fs.rmSync(target, { recursive: true, force: true });
    throw e;
  }
  fs.rmSync(source, { recursive: true });
}
