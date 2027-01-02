/**
 * Keyboard hints for the computer the editor's window is on, which in a remote window (WSL, SSH)
 * isn't the one Many Hats runs on. The keys themselves work on every system (keyboard.ts).
 */
const { navigator } = globalThis as { navigator?: { platform?: string } };
const MAC = /mac/i.test(navigator?.platform ?? '');

export const DELETE_KEY = MAC ? '⌘⌫' : 'Del';
export const SELECT_ALL_KEY = MAC ? '⌘A' : 'Ctrl+A';
