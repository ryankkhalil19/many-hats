import assert from 'node:assert/strict';
import test from 'node:test';
import { UserError, errnoCode, errorDetails, errorText } from '../../src/core/errors';
import {
  accountNameProblem,
  extraOrUndefined,
  isAccountName,
  isExtraAccountName,
  isSessionId,
} from '../../src/core/ids';
import { A } from '../helpers/home';
import { failureText, removalDetail, sessionsText, titleList } from '../../src/ui/text';

test('account names: lowercase, short, safe in a path; "default" is the main login', () => {
  for (const bad of ['', 'Work', '-x', '_x', 'a b', '../x', 'x'.repeat(33), '.backups', 'a/b', 'é']) {
    assert.ok(accountNameProblem(bad), `"${bad}" must be refused`);
    assert.equal(isExtraAccountName(bad), false, bad);
  }
  for (const good of ['work', 'personal-2', 'a_b', '9', 'x'.repeat(32)]) {
    assert.equal(accountNameProblem(good), undefined, good);
    assert.ok(isExtraAccountName(good));
  }
  assert.match(accountNameProblem('default') ?? '', /main Claude Code login/);
  assert.equal(isAccountName('default'), true);
  assert.equal(isExtraAccountName('default'), false);
  assert.equal(isAccountName(42), false);
  assert.equal(extraOrUndefined('default'), undefined);
  assert.equal(extraOrUndefined(null), undefined);
  assert.equal(extraOrUndefined('work'), 'work');
});

test('session ids: exactly a UUID, so they are safe as file names', () => {
  assert.ok(isSessionId(A));
  assert.ok(isSessionId(A.toUpperCase()));
  for (const bad of ['', 'not-an-id', `${A}/../x`, `${A}x`, '../../etc/passwd', 7])
    assert.equal(isSessionId(bad), false, String(bad));
});

test('errors: user errors and bugs read well', () => {
  const e = new UserError('Nope.');
  assert.equal(errorText(e), 'Nope.');
  assert.equal(e.name, 'UserError');
  assert.equal(errorText('plain'), 'plain');
  assert.equal(errorText({ a: 1 }), '{"a":1}');
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  assert.equal(errorText(circular), '[object Object]');
  assert.match(errorDetails(new Error('boom')), /Error: boom\n\s+at /);
  assert.equal(errorDetails('x'), 'x');
  assert.equal(errnoCode(Object.assign(new Error('x'), { code: 'ENOENT' })), 'ENOENT');
  assert.equal(errnoCode(new Error('x')), undefined);
});

test('bulk messages: counts, a short list of titles, and what failed', () => {
  assert.equal(sessionsText(1), '1 session');
  assert.equal(sessionsText(0), '0 sessions');
  assert.equal(titleList(['a', 'b']), '• a\n• b');
  assert.equal(titleList(['a', 'b', 'c'], 2), '• a\n• b\n…and 1 more');
  assert.equal(
    failureText('move', [
      { title: 'a', why: 'There is no account "x".' },
      { title: 'b', why: 'There is no account "x".' },
    ]),
    'Couldn\'t move 2 sessions: There is no account "x".',
    'one reason for all: said once',
  );
  assert.equal(
    failureText('delete', [
      { title: 'a', why: 'open' },
      { title: 'b', why: 'gone' },
      { title: 'c', why: 'gone' },
      { title: 'd', why: 'locked' },
    ]),
    'Couldn\'t delete 4 sessions. "a": open; "b": gone; "c": gone; and 1 more',
  );
});

test('removing an account: the dialog counts in words that agree', () => {
  const one = removalDetail('dev', '~/.many-hats/accounts/dev', { conversations: 1, windows: 1, busy: 1 });
  assert.match(one, /moves ~\/\.many-hats\/accounts\/dev to the Trash\./);
  assert.match(
    one,
    /1 conversation belongs to it\. It’ll stop reopening on dev and start on the window’s account/,
  );
  assert.match(one, /New tabs in 1 window start on it\./);
  assert.match(
    one,
    /1 Claude process runs on it right now, in this or another window\. Close that tab first or it stops working\./,
  );
  const two = removalDetail('dev', '~/x', { conversations: 2, windows: 3, busy: 2 });
  assert.match(two, /2 conversations belong to it\. They’ll stop reopening/);
  assert.match(two, /New tabs in 3 windows start on it\./);
  assert.match(two, /2 Claude processes run on it .* Close those tabs first or they stop working\./);
  const none = removalDetail('dev', '~/x', { conversations: 0, windows: 0, busy: 0 });
  assert.doesNotMatch(none, /conversation|window|process/);
  assert.match(none, /Sign In Again or Refresh Usage fixes that and keeps all of this\.$/);
});
