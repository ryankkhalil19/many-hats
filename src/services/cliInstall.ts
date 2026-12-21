/**
 * The command line for scripts (src/cli) on disk, where a script can always find it:
 *
 *   ~/.many-hats/bin/many-hats           a shell script that runs the next one with this editor's
 *                                        own Node (its Electron, run as Node)
 *   ~/.many-hats/bin/many-hats-cli.js    the command line itself, bundled (dist/cli.js)
 *
 * Like the launcher, it lives outside the extension's own folder, whose path changes with every
 * update. Each window writes it at start-up. Two editors with Many Hats (VS Code and Cursor) each
 * run it as well as the other, so neither replaces the other's at the same version, and an older
 * Many Hats never replaces a newer one's.
 */
import * as fs from 'node:fs';
import { compareVersions } from '../core/versions';
import type { Layout } from '../state/layout';
import { writeFileAtomic } from '../infra/atomicFile';
import { readTextOrUndefined } from '../infra/fsx';

const VERSION_LINE = /^# many-hats-cli (\S+)$/m;
const RUNTIME_LINE = /^# runtime (.+)$/m;
/** The bundled script's first line (scripts/build.mjs). */
const BANNER = /^\/\/ many-hats-cli (\S+)\n/;

/** A path quoted for sh. */
function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The shell script that runs the command line. */
export function cliShim(layout: Layout, runtime: string, version: string): string {
  return [
    '#!/bin/sh',
    `# many-hats-cli ${version}`,
    `# runtime ${runtime}`,
    '# Many Hats’ command line for scripts. The Many Hats extension writes it and keeps it up to date.',
    '#   many-hats move <session id> <account> <folder>',
    '#   many-hats owner <session id> [folder]',
    '#   many-hats refused <session id> [folder]',
    `exec /usr/bin/env ELECTRON_RUN_AS_NODE=1 ${shellQuote(runtime)} ${shellQuote(layout.cliScript)} "$@"`,
    '',
  ].join('\n');
}

function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * Write the command line unless it's there and working, at this version or a newer one. Working:
 * the shell script and the script it runs are the same version (a banner on its first line), and
 * both it and the editor it runs with are executable. A broken one is always replaced, even by an
 * older Many Hats: the newer one puts its own back at its next start.
 * @param script the bundled command line (dist/cli.js), starting with its banner
 * @param runtime the editor's executable, which runs it as Node
 * @returns whether anything changed
 */
export function installCli(layout: Layout, script: string, runtime: string, version: string): boolean {
  const shim = readTextOrUndefined(layout.cli, 64 * 1024);
  const current = readTextOrUndefined(layout.cliScript, 64 * 1024 * 1024);
  const theirs = shim ? VERSION_LINE.exec(shim)?.[1] : undefined;
  const theirRuntime = shim ? RUNTIME_LINE.exec(shim)?.[1] : undefined;
  const working =
    theirs !== undefined &&
    current !== undefined &&
    BANNER.exec(current)?.[1] === theirs &&
    theirRuntime !== undefined &&
    isExecutable(theirRuntime) &&
    isExecutable(layout.cli);
  if (working) {
    const order = compareVersions(theirs, version);
    if (order > 0) return false;
    if (order === 0 && current === script) return false;
  }
  const want = cliShim(layout, runtime, version);
  let changed = false;
  if (current !== script) {
    writeFileAtomic(layout.cliScript, script, { mode: 0o644 });
    changed = true;
  }
  if (shim !== want || !isExecutable(layout.cli)) {
    writeFileAtomic(layout.cli, want, { mode: 0o755 });
    changed = true;
  }
  return changed;
}
