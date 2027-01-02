/**
 * What the sidebar's two pop-up menus offer, as pure functions of the state. No DOM here, so it's
 * tested under Node. menu.ts shows the items; actions.ts supplies what they do.
 */
import { DELETE_KEY } from './keys';
import { I } from './icons';
import { sessionsText } from './checks';
import { labelOf } from './format';
import type { AccountView, BulkAction, SessionView, SidebarState, ToHost } from '../shared/protocol';

/** One line of a menu: a separator, a heading, or an item (icon is trusted markup; the rest is text). */
export type MenuItem =
  | { sep: true }
  | { header: string }
  | {
      label: string;
      icon?: string;
      detail?: string;
      kbd?: string;
      danger?: boolean;
      disabled?: boolean;
      run: () => void;
    };

export interface MenuActions {
  post(message: ToHost): void;
  /** Opens the session in a tab, on its own account. */
  open(id: string): void;
  rename(id: string): void;
  /** Checks or unchecks a session for a bulk action. */
  check(id: string): void;
  /** Does `action` to every checked session (move and copy: to `account`). */
  bulk(action: BulkAction, account?: string): void;
  clearChecks(): void;
}

/**
 * A session's menu: open, rename, archive, copy its ID, select it; copy it to an account (its own
 * account too: a duplicate), or move it to one; delete.
 */
export function sessionMenuItems(state: SidebarState, s: SessionView, act: MenuActions): MenuItem[] {
  const { id } = s;
  const current = s.movingTo ?? s.account;
  return [
    { label: 'Open in a tab', icon: I.open, kbd: '↵', run: () => act.open(id) },
    { label: 'Rename', icon: I.edit, kbd: 'F2', run: () => act.rename(id) },
    s.archived
      ? {
          label: 'Unarchive',
          icon: I.unarchive,
          run: () => act.post({ type: 'archive', id, archived: false }),
        }
      : { label: 'Archive', icon: I.archive, run: () => act.post({ type: 'archive', id, archived: true }) },
    { label: 'Copy session ID', icon: I.copy, run: () => act.post({ type: 'copyId', id }) },
    { label: 'Select', icon: I.tick, kbd: 'Space', run: () => act.check(id) },
    { sep: true },
    { header: 'Copy to account' },
    ...state.accounts.map((a): MenuItem => ({
      label: labelOf(a),
      icon: I.duplicate,
      detail: a.name === current ? 'duplicate' : a.signedIn ? a.name : 'not signed in',
      run: () => act.post({ type: 'copy', id, account: a.name }),
    })),
    { header: 'Move to account' },
    ...state.accounts.map((a): MenuItem => ({
      label: labelOf(a),
      icon: I.move,
      detail: a.name === current ? 'current' : a.signedIn ? a.name : 'not signed in',
      disabled: a.name === current,
      run: () => act.post({ type: 'move', id, account: a.name }),
    })),
    { sep: true },
    {
      label: s.running ? 'Delete (close it first)' : 'Delete…',
      icon: I.trash,
      kbd: DELETE_KEY,
      danger: true,
      disabled: Boolean(s.running),
      run: () => act.post({ type: 'delete', id }),
    },
  ];
}

/** Which part of the bulk menu: all of it, or only the accounts to copy or move to. */
export type BulkMenu = 'all' | 'copy' | 'move';

/**
 * The menu for the checked sessions: open them, archive or unarchive them, copy their IDs, copy
 * them to an account or move them to one, delete them (the open ones are kept). An account they're
 * all on already can't be moved to.
 */
export function bulkMenuItems(
  state: SidebarState,
  chosen: readonly SessionView[],
  act: MenuActions,
  part: BulkMenu = 'all',
): MenuItem[] {
  const n = chosen.length;
  const what = sessionsText(n);
  const on = (s: SessionView): string | null => s.movingTo ?? s.account;
  const copy: MenuItem[] = [
    { header: `Copy ${what} to account` },
    ...state.accounts.map((a): MenuItem => ({
      label: labelOf(a),
      icon: I.duplicate,
      detail: a.signedIn ? a.name : 'not signed in',
      run: () => act.bulk('copy', a.name),
    })),
  ];
  const move: MenuItem[] = [
    { header: `Move ${what} to account` },
    ...state.accounts.map((a): MenuItem => {
      const already = chosen.every((s) => on(s) === a.name);
      return {
        label: labelOf(a),
        icon: I.move,
        detail: already ? 'current' : a.signedIn ? a.name : 'not signed in',
        disabled: already,
        run: () => act.bulk('move', a.name),
      };
    }),
  ];
  if (part === 'copy') return copy;
  if (part === 'move') return move;
  const archived = chosen.filter((s) => s.archived).length;
  const open = chosen.filter((s) => s.running).length;
  const items: MenuItem[] = [{ label: `Open ${what} in tabs`, icon: I.open, run: () => act.bulk('open') }];
  if (archived < n)
    items.push({
      label: `Archive ${sessionsText(n - archived)}`,
      icon: I.archive,
      run: () => act.bulk('archive'),
    });
  if (archived)
    items.push({
      label: `Unarchive ${sessionsText(archived)}`,
      icon: I.unarchive,
      run: () => act.bulk('unarchive'),
    });
  items.push(
    {
      label: `Copy ${n === 1 ? 'session ID' : `${n} session IDs`}`,
      icon: I.copy,
      run: () => act.bulk('copyIds'),
    },
    { label: 'Clear selection', icon: I.close, kbd: 'Esc', run: () => act.clearChecks() },
    { sep: true },
    ...copy,
    ...move,
    { sep: true },
    open === n
      ? {
          label: `Delete (close ${n === 1 ? 'it' : 'them'} first)`,
          icon: I.trash,
          danger: true,
          disabled: true,
          run: () => act.bulk('delete'),
        }
      : {
          label: `Delete ${sessionsText(n - open)}…`,
          icon: I.trash,
          kbd: DELETE_KEY,
          detail: open ? `${open} open: kept` : undefined,
          danger: true,
          run: () => act.bulk('delete'),
        },
  );
  return items;
}

/** An account's menu: a new session, new tabs here, sign in, usage, and remove (not the default). */
export function accountMenuItems(a: AccountView, act: MenuActions): MenuItem[] {
  const account = a.name;
  const items: MenuItem[] = [
    {
      label: 'New session',
      icon: I.plus,
      disabled: !a.signedIn,
      run: () => act.post({ type: 'new', account }),
    },
    {
      label: a.isPick ? 'New tabs start on this account' : 'Use for new tabs',
      icon: I.check,
      disabled: a.isPick,
      run: () => act.post({ type: 'pick', account }),
    },
    {
      label: a.signedIn ? 'Sign in again…' : 'Sign in…',
      icon: I.key,
      run: () => act.post({ type: 'signIn', account }),
    },
    {
      label: a.usageRefreshing ? 'Updating usage…' : 'Refresh usage',
      icon: I.refresh,
      disabled: !a.signedIn || Boolean(a.usageRefreshing),
      run: () => act.post({ type: 'refreshUsage', account }),
    },
    { label: 'Usage details on claude.ai', icon: I.chart, run: () => act.post({ type: 'usageDetails' }) },
  ];
  if (account !== 'default')
    items.push(
      { sep: true },
      {
        label: 'Remove account…',
        icon: I.trash,
        danger: true,
        run: () => act.post({ type: 'removeAccount', account }),
      },
    );
  return items;
}
