/**
 * Checking sessions for a bulk action, and running it. The rules are in checks.ts; this file keeps
 * the checks on screen and sends what the user chose.
 *
 * ⌘-click, Space or a row's checkbox checks one session; ⇧-click or ⇧-arrows check a range; a
 * group's checkbox or ⌘A checks every session on that account. While any are checked, a click on
 * a row checks it rather than opening it, and Escape clears them.
 */
import { bulkMenuItems, type BulkMenu, type MenuActions } from './menuItems';
import { pruned, toggled, withGroup, withRange } from './checks';
import { refreshSessions } from './render';
import { rows } from './selection';
import type { Sidebar } from './sidebar';
import type { BulkAction } from '../shared/protocol';

/** The rows on screen, in order: a folded group's rows aren't. */
const onScreen = (sb: Sidebar): string[] =>
  rows(sb)
    .filter((r) => r.offsetParent !== null)
    .map((r) => r.dataset.id ?? '')
    .filter(Boolean);

function setChecked(sb: Sidebar, checked: string[]): void {
  sb.ui.checked = checked;
  sb.save();
  refreshSessions(sb);
}

/** Checks or unchecks one session; it becomes where a ⇧-range starts. */
export function toggleCheck(sb: Sidebar, id: string): void {
  const checked = toggled(sb.ui.checked, id);
  sb.anchor = id;
  sb.rangeBase = checked.filter((x) => x !== id);
  setChecked(sb, checked);
}

/** Checks every session from where the range started (or the focused row) to `id`. */
export function checkRange(sb: Sidebar, id: string, from?: string): void {
  const order = onScreen(sb);
  if (sb.anchor === null || !order.includes(sb.anchor)) {
    sb.anchor = from ?? sb.ui.selected ?? id;
    sb.rangeBase = sb.ui.checked.filter((x) => x !== sb.anchor);
  }
  setChecked(sb, withRange(sb.rangeBase, order, sb.anchor, id));
}

/** The sessions of one group (by account; "" for the ones not linked to one), as on screen. */
function groupIds(sb: Sidebar, group: string): string[] {
  return (sb.state?.sessions ?? [])
    .filter((s) => (s.account ?? '') === group)
    .map((s) => s.id)
    .filter((id) => rows(sb).some((r) => r.dataset.id === id));
}

/** A group's checkbox: all of its sessions, or, if they all were, none. */
export function checkGroup(sb: Sidebar, group: string): void {
  sb.anchor = null;
  setChecked(sb, withGroup(sb.ui.checked, groupIds(sb, group)));
}

/** ⌘A on a row: every session in its group; again, every session on screen. */
export function checkAll(sb: Sidebar, id: string): void {
  const group = sb.session(id)?.account ?? '';
  const ids = groupIds(sb, group);
  const all = ids.every((x) => sb.ui.checked.includes(x));
  sb.anchor = null;
  setChecked(sb, all ? onScreen(sb) : [...sb.ui.checked, ...ids.filter((x) => !sb.ui.checked.includes(x))]);
}

export function clearChecks(sb: Sidebar): void {
  sb.anchor = null;
  sb.rangeBase = [];
  setChecked(sb, []);
}

/**
 * Sends `action` for the checked sessions. Afterwards they're unchecked, except for a delete (its
 * confirmation can be cancelled, and the deleted ones leave the list anyway) and copying the IDs.
 */
export function runBulk(sb: Sidebar, action: BulkAction, account?: string): void {
  if (!sb.state) return;
  // In the list's order; a folded group's checked sessions are still on its checkbox and in the count.
  const ids = pruned(
    sb.ui.checked,
    rows(sb).map((r) => r.dataset.id ?? ''),
  );
  if (!ids.length) return;
  if (action === 'move' || action === 'copy') {
    if (!account) return;
    sb.post({ type: 'bulk', action, ids, account });
  } else {
    sb.post({ type: 'bulk', action, ids });
  }
  if (action !== 'delete' && action !== 'copyIds') clearChecks(sb);
}

export function showBulkMenu(
  sb: Sidebar,
  part: BulkMenu,
  anchor: HTMLElement,
  actions: MenuActions,
  point?: { x: number; y: number },
): void {
  const state = sb.state;
  if (!state) return;
  const chosen = state.sessions.filter((s) => sb.ui.checked.includes(s.id));
  if (!chosen.length) return;
  sb.menus.open(bulkMenuItems(state, chosen, actions, part), anchor, point);
}
