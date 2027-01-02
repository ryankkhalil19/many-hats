/**
 * Which editor an extension folder belongs to, and where that editor keeps its user settings.
 * Each VS Code-based editor installs extensions under ~/.<name>/extensions and keeps settings
 * under ~/Library/Application Support/<App>/User (macOS) or ~/.config/<App>/User (Linux). In a
 * remote window (WSL, SSH, a dev container) the editor's server does, with both under ~/.<name>-server.
 */
import * as path from 'node:path';

/** ~/.<folder>/extensions → the name of the folder the editor keeps its own data in. */
export const EDITORS: Record<string, string> = {
  '.vscode': 'Code',
  '.vscode-insiders': 'Code - Insiders',
  '.vscode-oss': 'VSCodium',
  '.cursor': 'Cursor',
  '.windsurf': 'Windsurf',
  '.windsurf-next': 'Windsurf - Next',
  '.antigravity': 'Antigravity',
  '.kiro': 'Kiro',
  '.trae': 'Trae',
  '.positron': 'Positron',
};

/** The folders editors' servers use on a remote machine. Their settings are in data/Machine. */
export const EDITOR_SERVERS = [
  '.vscode-server',
  '.vscode-server-insiders',
  '.vscodium-server',
  '.cursor-server',
  '.windsurf-server',
  '.antigravity-server',
  '.kiro-server',
  '.trae-server',
  '.positron-server',
] as const;

/**
 * The editor an extension's installed folder belongs to: …/.<folder>/extensions/<id>-<version>/…
 * @returns its data folder's name, or undefined if it's not a known editor
 */
export function editorOf(extensionFile: string, home: string): string | undefined {
  const rel = path.relative(home, extensionFile);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
  const [dataFolder, extensions] = rel.split(path.sep);
  if (!dataFolder || extensions !== 'extensions') return undefined;
  return EDITORS[dataFolder];
}

/** The folder holding an editor's settings.json (and profiles/<id>/settings.json). */
export function userSettingsDir(
  app: string,
  home: string,
  os: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (os === 'darwin') return path.join(home, 'Library', 'Application Support', app, 'User');
  const config = env.XDG_CONFIG_HOME;
  return path.join(config && path.isAbsolute(config) ? config : path.join(home, '.config'), app, 'User');
}

/**
 * The folder holding the settings.json of the editor, or the editor's server, that an extension is
 * installed in.
 * @returns undefined if it's not a known editor
 */
export function settingsDirOf(
  extensionFile: string,
  home: string,
  os: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const app = editorOf(extensionFile, home);
  if (app) return userSettingsDir(app, home, os, env);
  const [server, extensions] = path.relative(home, extensionFile).split(path.sep);
  return extensions === 'extensions' && EDITOR_SERVERS.some((s) => s === server)
    ? path.join(home, server as string, 'data', 'Machine')
    : undefined;
}
