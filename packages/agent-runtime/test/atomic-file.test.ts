import assert from 'node:assert/strict';
import { mkdir, mkdtemp, open, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { atomicJson } from '../src/session.js';

test('checkpoint replacement survives a concurrent reader of the previous snapshot', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-reader-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'checkpoint.json');
  await atomicJson(path, { closed: false });
  const reader = await open(path, 'r');
  try {
    await Promise.all([
      atomicJson(path, { closed: true }),
      delay(25).then(() => reader.close()),
    ]);
  } finally {
    await reader.close();
  }
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { closed: true });
});

test('a failed replacement reports the error and removes only its temporary file', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-replace-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'checkpoint.json');
  await mkdir(path);
  await assert.rejects(atomicJson(path, { closed: true }), { syscall: 'rename' });
  assert.deepEqual(await readdir(dir), ['checkpoint.json']);
  assert.deepEqual(await readdir(path), []);
});
