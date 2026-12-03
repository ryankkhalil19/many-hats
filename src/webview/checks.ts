/**
 * Several sessions chosen at once ("checked"), for the bulk actions. Pure functions of the list:
 * no DOM here, so they're tested under Node. bulk.ts keeps them on screen.
 *
 * Only sessions on screen can be checked: whatever the filter or the search hides is dropped, so
 * an action never reaches a session the user can't see.
 */

/** `id` checked if it wasn't, unchecked if it was. */
export function toggled(checked: readonly string[], id: string): string[] {
  return checked.includes(id) ? checked.filter((x) => x !== id) : [...checked, id];
}

/**
 * A ⇧-click or ⇧-arrow: `base` (what was checked before this range began) and every session from
 * `anchor` to `to` in the order on screen, both ends included. Without an anchor on screen, just `to`.
 */
export function withRange(
  base: readonly string[],
  order: readonly string[],
  anchor: string | null,
  to: string,
): string[] {
  const end = order.indexOf(to);
  if (end < 0) return [...base];
  const start = anchor === null ? -1 : order.indexOf(anchor);
  const [from, until] = start < 0 ? [end, end] : start < end ? [start, end] : [end, start];
  return union(base, order.slice(from, until + 1));
}

/** How many of a group's sessions are checked: none, some or all. */
export function groupCheck(ids: readonly string[], checked: readonly string[]): 'none' | 'some' | 'all' {
  const n = ids.filter((id) => checked.includes(id)).length;
  return n === 0 ? 'none' : n === ids.length ? 'all' : 'some';
}

/** A group's checkbox: all of its sessions checked, or, if they all were, none of them. */
export function withGroup(checked: readonly string[], ids: readonly string[]): string[] {
  return groupCheck(ids, checked) === 'all' ? checked.filter((id) => !ids.includes(id)) : union(checked, ids);
}

/** Only the sessions on screen stay checked, in the order on screen. */
export function pruned(checked: readonly string[], onScreen: readonly string[]): string[] {
  return onScreen.filter((id) => checked.includes(id));
}

function union(a: readonly string[], b: readonly string[]): string[] {
  return [...a, ...b.filter((id) => !a.includes(id))];
}

/** "1 session", "3 sessions". */
export const sessionsText = (n: number): string => `${n} session${n === 1 ? '' : 's'}`;
