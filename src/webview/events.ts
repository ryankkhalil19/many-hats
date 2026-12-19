/** Clicks on the sidebar's buttons and rows, right-clicks, the search box, and focus moving onto a row. */
import { actionsFor, openSession, showAccountMenu, showSessionMenu, startRename } from './actions';
import { checkGroup, checkRange, clearChecks, runBulk, showBulkMenu, toggleCheck } from './bulk';
import type { BulkMenu } from './menuItems';
import type { BulkAction } from '../shared/protocol';
import { flush, refreshSessions, render } from './render';
import { select } from './selection';
import type { Sidebar } from './sidebar';
import type { Filter } from './view';

export function bindPointer(sb: Sidebar): void {
  const { app, ui } = sb;

  // A state that arrives between a press and its release would replace the element being
  // clicked, and the browser would drop the click. It waits until the click has happened.
  let safety: ReturnType<typeof setTimeout> | undefined;
  const released = (): void => {
    if (!sb.pressing) return;
    sb.pressing = false;
    clearTimeout(safety);
    setTimeout(() => flush(sb, false), 0); // after the click this release produces
  };
  app.addEventListener('pointerdown', () => {
    sb.pressing = true;
    clearTimeout(safety);
    safety = setTimeout(released, 2000); // a release outside the view can't hold states back for long
  });
  window.addEventListener('pointerup', released);
  window.addEventListener('pointercancel', released);
  window.addEventListener('blur', released);

  app.addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    const t = target.closest<HTMLElement>('[data-act]');
    const r = target.closest<HTMLElement>('.row');
    if (!t) {
      if (r?.dataset.id && !sb.renaming) clickRow(sb, e, r.dataset.id);
      return;
    }
    e.stopPropagation();
    const id = r?.dataset.id ?? '';
    const acct = t.dataset.account ?? '';
    switch (t.dataset.act) {
      case 'check':
        if (e.shiftKey) checkRange(sb, id);
        else toggleCheck(sb, id);
        break;
      case 'checkGroup':
        checkGroup(sb, t.dataset.group ?? '');
        break;
      case 'bulk':
        if (t.getAttribute('aria-disabled') !== 'true') runBulk(sb, t.dataset.bulk as BulkAction);
        break;
      case 'bulkMenu':
        showBulkMenu(sb, (t.dataset.menu ?? 'all') as BulkMenu, t, actionsFor(sb));
        break;
      case 'clearChecks':
        clearChecks(sb);
        rowFocus(sb);
        break;
      case 'toggle': {
        const k = t.dataset.toggle ?? '';
        ui.collapsed[k] = !ui.collapsed[k];
        sb.save();
        render(sb);
        break;
      }
      case 'toggleLimit': {
        const k = t.dataset.limit ?? '';
        if (ui.hiddenLimits[k]) delete ui.hiddenLimits[k];
        else ui.hiddenLimits[k] = true;
        sb.save();
        render(sb);
        break;
      }
      case 'open':
        openSession(sb, id);
        break;
      case 'rename':
        startRename(sb, id);
        break;
      case 'archive':
        sb.post({ type: 'archive', id, archived: true });
        break;
      case 'unarchive':
        sb.post({ type: 'archive', id, archived: false });
        break;
      case 'sessionMenu':
        showSessionMenu(sb, id, t);
        break;
      case 'accountMenu':
        showAccountMenu(sb, acct, t);
        break;
      case 'new':
        sb.post({ type: 'new', account: acct });
        break;
      case 'pick':
        sb.post({ type: 'pick', account: acct });
        break;
      case 'signIn':
        sb.post({ type: 'signIn', account: acct });
        break;
      case 'addAccount':
        sb.post({ type: 'addAccount' });
        break;
      case 'refreshUsage':
        if (t.getAttribute('aria-disabled') !== 'true') sb.post({ type: 'refreshUsage', account: acct });
        break;
      case 'notice':
        sb.post({
          type: 'notice',
          command: t.dataset.command ?? '',
          ...(t.dataset.session ? { session: t.dataset.session } : {}),
        });
        break;
      case 'filter':
        ui.filter = (t.dataset.filter as Filter | undefined) ?? 'all';
        sb.save();
        refreshSessions(sb);
        break;
      default:
    }
  });

  app.addEventListener('mousedown', (e) => {
    // ⇧-click checks a range: keep the browser from selecting text or moving focus first.
    if (e.shiftKey && (e.target as HTMLElement).closest('.row')) e.preventDefault();
  });

  app.addEventListener('contextmenu', (e) => {
    const r = (e.target as HTMLElement).closest<HTMLElement>('.row');
    if (!r?.dataset.id || sb.renaming) return;
    e.preventDefault();
    showSessionMenu(sb, r.dataset.id, r, { x: e.clientX, y: e.clientY });
  });

  app.addEventListener('input', (e) => {
    const t = e.target as HTMLInputElement;
    if (t.dataset.role !== 'search') return;
    ui.query = t.value;
    sb.save();
    refreshSessions(sb);
  });

  app.addEventListener('focusin', (e) => {
    const r = (e.target as HTMLElement).closest<HTMLElement>('.row');
    if (r && e.target === r && r.dataset.id && ui.selected !== r.dataset.id) select(sb, r.dataset.id, false);
  });
}

/**
 * A click on a row: ⌘-click checks it, ⇧-click checks a range to it, and while any are checked a
 * plain click checks it too. Otherwise it opens the session.
 */
function clickRow(sb: Sidebar, e: MouseEvent, id: string): void {
  if (e.shiftKey) checkRange(sb, id);
  else if (e.metaKey || e.ctrlKey || sb.ui.checked.length) toggleCheck(sb, id);
  else openSession(sb, id);
}

/** After the bar that had focus goes, focus goes back to the list. */
function rowFocus(sb: Sidebar): void {
  const id = sb.ui.selected;
  const r = id ? sb.app.querySelector<HTMLElement>(`.row[data-id="${CSS.escape(id)}"]`) : null;
  (r ?? sb.app.querySelector<HTMLElement>('.row'))?.focus({ preventScroll: true });
}
