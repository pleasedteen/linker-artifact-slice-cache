import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/server.ts';
import type { Server } from 'node:http';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture1m = path.resolve(here, '..', 'fixtures', 'sample-artifact-1m.bin');

test('optional HTTP server exposes put-path and verified range reads', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'arc-server-'));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const server: Server = await startServer({
    dir: root,
    capacityBytes: 8 * 1024 * 1024,
    host: '127.0.0.1',
    port: 0,
  });
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json() as { ok: boolean }).ok, true);

  const putResponse = await fetch(`${base}/put-path`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sourcePath: fixture1m }),
  });
  const putText = await putResponse.text();
  assert.equal(putResponse.status, 200, putText);
  const put = JSON.parse(putText) as { fingerprint: string; size: number };
  assert.equal(put.size, 1024 * 1024);

  const source = await readFile(fixture1m);
  const offset = 128 * 1024 - 1;
  const length = 4096;
  const rangeResponse = await fetch(
    `${base}/range?fingerprint=${put.fingerprint}&offset=${offset}&length=${length}`,
  );
  assert.equal(rangeResponse.status, 200);
  assert.equal(rangeResponse.headers.get('x-cache-status'), 'hit');
  const range = Buffer.from(await rangeResponse.arrayBuffer());
  assert.deepEqual(range, source.subarray(offset, offset + length));

  const missResponse = await fetch(
    `${base}/range?fingerprint=${'a'.repeat(64)}&offset=0&length=1`,
  );
  assert.equal(missResponse.status, 404);
  const miss = (await missResponse.json()) as { error: { code: string } };
  assert.equal(miss.error.code, 'CACHE_MISS');
});
