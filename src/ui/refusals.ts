/**
 * Finds the sessions Claude Code refused (services/refusals.ts) in this window's folders without
 * building the sidebar: for the status bar while the sidebar is hidden, and fresh for "Check and
 * Repair Setup", diagnostics and Move Back. The sidebar finds them itself as it builds.
 */
import type { App } from './app';
import { projectDir } from '../claude/paths';
import { DEFAULT_ACCOUNT } from '../core/ids';
import { refusalOf, type Login, type Refusal } from '../services/refusals';

/** The logins of the accounts here. */
export function loginsOf(app: App): Login[] {
  const logins: Login[] = [];
  for (const name of [undefined, ...app.store.list()]) {
    const p = app.store.profile(name);
    if (p.accountUuid)
      logins.push({ account: name ?? DEFAULT_ACCOUNT, accountUuid: p.accountUuid, orgUuid: p.orgUuid });
  }
  return logins;
}

/** Find them, and keep them as the window's current list (app.refusals). */
export function scanRefusals(app: App, folders: readonly string[]): readonly Refusal[] {
  const archived = app.archive.list();
  const running = new Map<string, string>();
  for (const t of app.scanner.running()) if (t.sessionId && t.account) running.set(t.sessionId, t.account);
  const fallback = app.pick.pick ?? DEFAULT_ACCOUNT;
  let logins: Login[] | undefined;
  const refused: Refusal[] = [];
  for (const folder of folders) {
    for (const s of app.transcripts.listSessions(projectDir(app.store.defaultDir, folder))) {
      if (!s.refusal || archived.has(s.id)) continue;
      logins ??= loginsOf(app);
      const place = { running: running.get(s.id), assigned: app.assignments.accountOf(s.id), fallback };
      const r = refusalOf(s, place, logins);
      if (r) refused.push(r);
    }
  }
  app.refusals.set(refused);
  return refused;
}
