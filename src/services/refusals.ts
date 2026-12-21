/**
 * Sessions Claude Code refuses to continue on the account they're on now.
 *
 * Claude Code saves the login a session began on in its transcript (its owner), and can refuse to
 * continue it on another one: "Nothing was sent: this session can't continue on your current
 * sign-in". It switches that check on and off without an update, so whether a session will be
 * refused can't be told beforehand. Moves avoid it (moveKind): a session moves to another login as
 * a copy Claude Code makes there. Sessions moved before that, or by something else, can still be
 * refused, so Many Hats also reacts to the refusal itself. Claude Code saves it as the session's
 * latest reply (claude/transcripts.ts). The sidebar then names the session and the account it
 * began on, and offers to move it back there (manyHats.moveBack). Nothing is moved without the
 * user asking.
 */
import type { Refusal as SavedRefusal } from '../claude/transcripts';
import { DEFAULT_ACCOUNT } from '../core/ids';
import type { AccountStore } from '../state/accounts';

export interface Refusal {
  id: string;
  title: string;
  /** The account it's on now. */
  on: string;
  /** The account it began on, if it's one of the accounts signed in here. */
  owner?: string;
  /** Claude Code's reason, if it gave one. */
  reason?: string;
  /** When Claude Code refused it (ISO), if it said. */
  at?: string;
}

export interface RefusedSession {
  id: string;
  title: string;
  /** The account ID of its owner, from its transcript. */
  owner?: string;
  /** The organization of its owner, if the transcript names one. */
  ownerOrg?: string;
  refusal?: SavedRefusal;
}

/** An account here and the login it holds (IDs in lower case). */
export interface Login {
  account: string;
  accountUuid: string;
  orgUuid?: string | undefined;
}

/** The logins of the accounts here: those signed in. */
export function loginsOf(store: Pick<AccountStore, 'list' | 'profile'>): Login[] {
  const logins: Login[] = [];
  for (const name of [undefined, ...store.list()]) {
    const p = store.profile(name);
    if (p.accountUuid)
      logins.push({ account: name ?? DEFAULT_ACCOUNT, accountUuid: p.accountUuid, orgUuid: p.orgUuid });
  }
  return logins;
}

/** An account as people know it: its login's email once signed in, else its name. */
export function shownAccount(store: Pick<AccountStore, 'profile' | 'list'>, account: string): string {
  const emailOf = (a: string): string | undefined =>
    store.profile(a === DEFAULT_ACCOUNT ? undefined : a).email;
  const email = emailOf(account);
  if (!email) return account;
  const shared = [DEFAULT_ACCOUNT, ...store.list()].some((a) => a !== account && emailOf(a) === email);
  return shared ? `${email} (${account})` : email;
}

/**
 * How a session moves to an account:
 *  - assign: it starts there from now on. For the login it belongs to, or one with no owner yet.
 *  - copy: Claude Code copies it there, and the copy belongs to that login (services/sessions.ts,
 *    replaceSession). Assigning it would leave its owner as it was, so Claude Code could refuse it
 *    there at any time, even if it doesn't today.
 *  - signIn: it'd be a copy, but that needs the account signed in.
 * @param target the login of the account it moves to; undefined when that account isn't signed in
 */
export function moveKind(
  s: { owner?: string | undefined; ownerOrg?: string | undefined },
  target: Login | undefined,
): 'assign' | 'copy' | 'signIn' {
  if (!s.owner) return 'assign';
  if (!target) return 'signIn';
  const sameOrg = !s.ownerOrg || !target.orgUuid || s.ownerOrg === target.orgUuid;
  return s.owner === target.accountUuid && sameOrg ? 'assign' : 'copy';
}

/**
 * The account here a session's owner is: the one signed in to that login in that organization. One
 * login can be several accounts here, one per organization. When either side doesn't say which
 * organization, the login alone decides, if just one account holds it.
 */
export function ownerAccount(
  logins: readonly Login[],
  accountUuid: string,
  orgUuid?: string,
): string | undefined {
  const same = logins.filter((l) => l.accountUuid === accountUuid);
  const exact = orgUuid ? same.find((l) => l.orgUuid === orgUuid) : undefined;
  if (exact) return exact.account;
  const open = same.filter((l) => !orgUuid || !l.orgUuid);
  return open.length === 1 ? open[0]?.account : undefined;
}

export interface SessionPlace {
  /** The account its process runs on, if it's open and that could be read. */
  running?: string | undefined;
  /** The account Many Hats starts it on. */
  assigned?: string | undefined;
  /** The window's account for new tabs, where an unassigned session starts. */
  fallback: string;
}

/**
 * Whether a session needs the user's attention: its latest reply is Claude Code's refusal, and it's
 * on an account other than the one it began on. Not when it's already set to go back there (the
 * move happens when its tab restarts), nor when it was refused on that account itself, where a move
 * can't help.
 * @param logins the logins of the accounts here, to find the owner among them (ownerAccount)
 */
export function refusalOf(
  s: RefusedSession,
  place: SessionPlace,
  logins: readonly Login[],
): Refusal | undefined {
  if (!s.refusal) return undefined;
  const owner = s.owner ? ownerAccount(logins, s.owner, s.ownerOrg) : undefined;
  const on = place.running ?? place.assigned ?? place.fallback;
  if (owner !== undefined && (place.assigned === owner || on === owner)) return undefined;
  const r: Refusal = { id: s.id, title: s.title, on };
  if (owner !== undefined) r.owner = owner;
  if (s.refusal.reason) r.reason = s.refusal.reason;
  if (s.refusal.at) r.at = s.refusal.at;
  return r;
}

/** The refused sessions last found in this window's folders, and who wants to know when they change. */
export class Refusals {
  private items: readonly Refusal[] = [];
  private key = '';
  private readonly listeners = new Set<() => void>();

  set(list: readonly Refusal[]): void {
    this.items = [...list];
    const key = JSON.stringify(this.items.map((r) => [r.id, r.on, r.owner ?? null, r.title]));
    if (key === this.key) return;
    this.key = key;
    for (const l of this.listeners) l();
  }

  list(): readonly Refusal[] {
    return this.items;
  }

  /** Call `listener` whenever the list changes; returns a function that stops it. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
