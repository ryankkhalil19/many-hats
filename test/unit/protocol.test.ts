import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_BULK, parseToHost, singleOf } from '../../src/shared/protocol';
import { A, B } from '../helpers/home';

test('webview messages: the known ones pass, checked field by field', () => {
  assert.deepEqual(parseToHost({ type: 'ready' }), { type: 'ready' });
  assert.deepEqual(parseToHost({ type: 'open', id: A }), { type: 'open', id: A });
  assert.deepEqual(
    parseToHost({ type: 'open', id: A, account: 'work' }),
    { type: 'open', id: A },
    'a session opens on its own account: an account sent along is dropped',
  );
  for (const type of ['move', 'copy'])
    assert.deepEqual(parseToHost({ type, id: A, account: 'default' }), { type, id: A, account: 'default' });
  assert.deepEqual(parseToHost({ type: 'archive', id: A, archived: false }), {
    type: 'archive',
    id: A,
    archived: false,
  });
  assert.deepEqual(parseToHost({ type: 'rename', id: A, title: 'New' }), {
    type: 'rename',
    id: A,
    title: 'New',
  });
  assert.deepEqual(parseToHost({ type: 'notice', command: 'manyHats.repair' }), {
    type: 'notice',
    command: 'manyHats.repair',
  });
  assert.deepEqual(parseToHost({ type: 'notice', command: 'manyHats.moveBack', session: A }), {
    type: 'notice',
    command: 'manyHats.moveBack',
    session: A,
  });
  assert.deepEqual(parseToHost({ type: 'copyId', id: A }), { type: 'copyId', id: A });
  for (const t of ['new', 'pick', 'signIn', 'removeAccount', 'refreshUsage'])
    assert.deepEqual(parseToHost({ type: t, account: 'work' }), { type: t, account: 'work' });
});

test('webview messages: anything else is dropped', () => {
  for (const m of [
    null,
    'ready',
    { type: 'eval', code: 'x' },
    { type: 'open', id: '../../etc' },
    { type: 'move', id: A },
    { type: 'copy', id: A },
    { type: 'copy', id: A, account: '../x' },
    { type: 'copy', account: 'work' },
    { type: 'new', account: 'Work' },
    { type: 'archive', id: A, archived: 'yes' },
    { type: 'rename', id: A, title: 'x'.repeat(1001) },
    { type: 'notice', command: 'workbench.action.terminal.sendSequence' },
    { type: 'notice', command: 'manyHats.moveBack', session: '../x' },
    { type: 'notice', command: 'manyHats.moveBack', session: 7 },
    { type: 'delete' },
  ]) {
    assert.equal(parseToHost(m), undefined, JSON.stringify(m));
  }
});

test('webview messages: a bulk action takes session IDs, each once, and an account for move and copy', () => {
  for (const action of ['open', 'archive', 'unarchive', 'delete', 'copyIds'])
    assert.deepEqual(parseToHost({ type: 'bulk', action, ids: [A, B], account: 'work' }), {
      type: 'bulk',
      action,
      ids: [A, B],
    });
  for (const action of ['move', 'copy'])
    assert.deepEqual(parseToHost({ type: 'bulk', action, ids: [A], account: 'work' }), {
      type: 'bulk',
      action,
      ids: [A],
      account: 'work',
    });
  assert.deepEqual(
    parseToHost({ type: 'bulk', action: 'archive', ids: [A, B, A, A.toUpperCase()] }),
    { type: 'bulk', action: 'archive', ids: [A, B] },
    'each session once',
  );
  for (const m of [
    { type: 'bulk', action: 'archive', ids: [] },
    { type: 'bulk', action: 'archive', ids: A },
    { type: 'bulk', action: 'archive', ids: [A, '../etc'] },
    { type: 'bulk', action: 'archive', ids: Array.from({ length: MAX_BULK + 1 }, () => A) },
    { type: 'bulk', action: 'rename', ids: [A] },
    { type: 'bulk', action: 'move', ids: [A] },
    { type: 'bulk', action: 'copy', ids: [A], account: '../x' },
  ])
    assert.equal(parseToHost(m), undefined, JSON.stringify(m).slice(0, 80));
});

test('a bulk action on one session is that session’s own message', () => {
  assert.deepEqual(singleOf({ type: 'bulk', action: 'open', ids: [A] }), { type: 'open', id: A });
  assert.deepEqual(singleOf({ type: 'bulk', action: 'unarchive', ids: [A] }), {
    type: 'archive',
    id: A,
    archived: false,
  });
  assert.deepEqual(singleOf({ type: 'bulk', action: 'archive', ids: [A] }), {
    type: 'archive',
    id: A,
    archived: true,
  });
  assert.deepEqual(singleOf({ type: 'bulk', action: 'delete', ids: [A] }), { type: 'delete', id: A });
  assert.deepEqual(singleOf({ type: 'bulk', action: 'copyIds', ids: [A] }), { type: 'copyId', id: A });
  assert.deepEqual(singleOf({ type: 'bulk', action: 'copy', ids: [A], account: 'work' }), {
    type: 'copy',
    id: A,
    account: 'work',
  });
  assert.deepEqual(singleOf({ type: 'bulk', action: 'move', ids: [A], account: 'work' }), {
    type: 'move',
    id: A,
    account: 'work',
  });
});
