import assert from 'node:assert/strict';
import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';
import { isTempFile, sweepTempFiles, writeFileAtomic } from '../../src/infra/atomicFile';
import { run } from '../../src/infra/exec';
import { isWithin, readJsonOrUndefined, readTextOrUndefined } from '../../src/infra/fsx';
import { redactingLogger } from '../../src/infra/log';
import { redact } from '../../src/infra/redact';
import { age, tempDir } from '../helpers/home';

test('writeFileAtomic: private by default, folders created 0700, no temp file left', () => {
  const dir = tempDir();
  const file = path.join(dir, 'deep', 'er', 'record');
  writeFileAtomic(file, 'one\n');
  assert.equal(fs.readFileSync(file, 'utf8'), 'one\n');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  writeFileAtomic(file, Buffer.from('two\n'), { mode: 0o644 });
  assert.equal(fs.readFileSync(file, 'utf8'), 'two\n');
  assert.equal(fs.statSync(file).mode & 0o777, 0o644);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['record']);
});

test('writeFileAtomic: a failed write leaves the old file and no temp file', () => {
  const dir = tempDir();
  const file = path.join(dir, 'record');
  writeFileAtomic(file, 'old\n');
  fs.mkdirSync(path.join(dir, 'blocker'));
  // Renaming a file over a non-empty folder fails.
  fs.writeFileSync(path.join(dir, 'blocker', 'x'), '');
  assert.throws(() => writeFileAtomic(path.join(dir, 'blocker'), 'new'));
  assert.equal(fs.readFileSync(file, 'utf8'), 'old\n');
  assert.deepEqual(fs.readdirSync(dir).filter(isTempFile), []);
});

test('many writers at once: every read sees a whole file', async () => {
  const dir = tempDir();
  const file = path.join(dir, 'record');
  const script = `
    const { writeFileAtomic } = require(${JSON.stringify(path.join(__dirname, '..', '..', 'src', 'infra', 'atomicFile.ts'))});
    for (let i = 0; i < 150; i++) writeFileAtomic(${JSON.stringify(file)}, (i % 2 ? 'dev' : 'work') + ' moved 2026-11-06T22:00:00.000Z\\n');`;
  const writers = [1, 2, 3].map(() =>
    cp.spawn(process.execPath, ['--import', 'tsx', '-e', script], { stdio: 'inherit' }),
  );
  let finished = false;
  const done = Promise.all(writers.map((w) => new Promise((r) => w.on('exit', r)))).then(
    () => (finished = true),
  );
  let reads = 0;
  let bad = 0;
  while (!finished) {
    try {
      const text = fs.readFileSync(file, 'utf8');
      reads++;
      if (!/^(dev|work) moved \S+\n$/.test(text)) bad++;
    } catch {
      // not written yet
    }
    await new Promise((r) => setImmediate(r));
  }
  await done;
  assert.equal(bad, 0, `${bad} partial reads out of ${reads}`);
  assert.ok(reads > 0);
  assert.deepEqual(fs.readdirSync(dir), ['record'], 'no temp files left');
});

test('sweepTempFiles removes only stale temp files', () => {
  const dir = tempDir();
  const stale = path.join(dir, '.record.123.abcdef01.tmp');
  const fresh = path.join(dir, '.record.456.abcdef02.tmp');
  fs.writeFileSync(stale, '');
  fs.writeFileSync(fresh, '');
  fs.writeFileSync(path.join(dir, 'record'), '');
  age(stale, 2 * 3600e3);
  assert.equal(sweepTempFiles(dir), 1);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['.record.456.abcdef02.tmp', 'record']);
  assert.equal(sweepTempFiles(path.join(dir, 'missing')), 0);
});

test('fsx: reads that never throw, size limits, containment', () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'a.json'), '{"x":1}');
  fs.writeFileSync(path.join(dir, 'bad.json'), '{x');
  assert.deepEqual(readJsonOrUndefined(path.join(dir, 'a.json')), { x: 1 });
  assert.equal(readJsonOrUndefined(path.join(dir, 'bad.json')), undefined);
  assert.equal(readJsonOrUndefined(path.join(dir, 'missing.json')), undefined);
  assert.equal(readTextOrUndefined(path.join(dir, 'a.json'), 3), '{"x');
  assert.equal(isWithin(dir, path.join(dir, 'a', 'b')), true);
  assert.equal(isWithin(dir, dir), true);
  assert.equal(isWithin(dir, path.join(dir, '..', 'x')), false);
  assert.equal(isWithin(dir, `${dir}-sibling`), false);
});

test('redact: emails, tokens and the home folder never leave in a report', () => {
  const home = '/Users/someone';
  const text = [
    'signed in as me@example.com',
    'token sk-ant-oat01-AbCdEf123456 and ghp_abcdefghijklmnopqrstuvwxyz0123',
    // Built from parts so the repository holds no token-shaped string.
    `jwt ${['eyJhbGciOiJub25lIn0', 'eyJ0ZXN0IjoibWFueS1oYXRzIn0', 'c2lnbmF0dXJlLWZvci10ZXN0cw'].join('.')}`,
    'api_key=supersecretvalue123',
    'path /Users/someone/.many-hats/accounts/work and /Users/someoneelse/x',
  ].join('\n');
  const out = redact(text, home);
  assert.doesNotMatch(out, /me@example\.com|sk-ant-oat01-AbCdEf|ghp_abc|eyJhbGci|supersecretvalue/);
  assert.match(out, /<email>/);
  assert.match(out, /~\/\.many-hats\/accounts\/work/);
  assert.match(out, /\/Users\/someoneelse\/x/, 'a longer user name is not the home folder');
  const lines: string[] = [];
  const log = redactingLogger({
    debug: (m) => lines.push(m),
    info: (m) => lines.push(m),
    warn: (m) => lines.push(m),
    error: (m) => lines.push(m),
  });
  log.info('hello me@example.com');
  log.error('sk-ant-api03-zzzzzzzz');
  assert.deepEqual(lines, ['hello <email>', '<redacted>']);
});

test('run: output on success, an error with a timeout', async () => {
  assert.equal((await run('/bin/echo', ['hi'])).trim(), 'hi');
  // Its input is closed at once: cat reads it and ends, instead of waiting until the timeout.
  const started = Date.now();
  assert.equal(await run('/bin/cat', [], { timeoutMs: 5000 }), '');
  assert.ok(Date.now() - started < 4000, 'cat saw the end of its input');
  await assert.rejects(run('/bin/sleep', ['5'], { timeoutMs: 100 }));
  await assert.rejects(run('/definitely/not/here', []));
});

test('run: stopped, it fails only once the program has exited; one that ignores SIGTERM is killed after the grace', async () => {
  const dir = tempDir();
  const ready = path.join(dir, 'ready');
  const wrote = path.join(dir, 'wrote');
  const until = async (p: string): Promise<void> => {
    for (let i = 0; i < 400 && !fs.existsSync(p); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(fs.existsSync(p), p);
  };
  // Writes a file as it stops, a moment after SIGTERM. Nothing else holds its output.
  const slow = `trap 'kill $! 2>/dev/null; sleep 0.3; touch "${wrote}"; exit 143' TERM; touch "${ready}"; sleep 30 >/dev/null 2>&1 & wait`;
  const stop = new AbortController();
  const going = run('/bin/sh', ['-c', slow], { signal: stop.signal, graceMs: 5000 });
  await until(ready);
  const at = Date.now();
  stop.abort();
  await assert.rejects(going, (e: Error) => e.name === 'AbortError');
  assert.ok(fs.existsSync(wrote), 'what it wrote while stopping was done before the run failed');
  assert.ok(Date.now() - at < 4000, 'it was waited for, not killed after the grace');

  // A timeout stops it the same way, and fails even when the program exits cleanly on SIGTERM.
  for (const f of [ready, wrote]) fs.rmSync(f);
  await assert.rejects(run('/bin/sh', ['-c', slow], { timeoutMs: 1000, graceMs: 5000 }), (e: Error) => {
    assert.equal((e as { killed?: unknown }).killed, true);
    return true;
  });
  assert.ok(fs.existsSync(wrote));
  fs.rmSync(ready);
  const clean = `trap 'kill $! 2>/dev/null; exit 0' TERM; touch "${ready}"; printf partial; sleep 30 >/dev/null 2>&1 & wait`;
  await assert.rejects(run('/bin/sh', ['-c', clean], { timeoutMs: 1000 }), /took longer than 1000 ms/);

  const stubborn = async (script: string): Promise<number> => {
    if (fs.existsSync(ready)) fs.rmSync(ready);
    const stopping = new AbortController();
    const going = run('/bin/sh', ['-c', `touch "${ready}"; ${script}`], {
      signal: stopping.signal,
      graceMs: 300,
    });
    await until(ready);
    const from = Date.now();
    stopping.abort();
    await assert.rejects(going, (e: Error) => e.name === 'AbortError');
    return Date.now() - from;
  };
  assert.ok((await stubborn("trap '' TERM; exec sleep 30")) < 5000, 'killed after the grace');
  // What it started holds its output open after it's gone: not waited for.
  assert.ok((await stubborn("trap 'exit 143' TERM; sleep 7 & wait")) < 5000, 'not waited for');
  await assert.rejects(
    run('/bin/echo', ['hi'], { signal: AbortSignal.abort() }),
    (e: Error) => e.name === 'AbortError',
  );
});
