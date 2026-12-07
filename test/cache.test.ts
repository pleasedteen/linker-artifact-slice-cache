import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, open } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ArtifactCache } from '../src/cache.ts';
import {
  CacheChecksumError,
  CapacityExceededError,
  CacheMissError,
  InvalidRangeError,
} from '../src/errors.ts';
import { SEGMENT_SIZE, type ReadMeter } from '../src/types.ts';
import { delay, sha256Hex } from '../src/util.ts';

const roots: string[] = [];

async function makeRoot(label: string): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), `arc-${label}-`));
  roots.push(root);
  return root;
}

after(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

function patternArtifact(size: number, seed = 7): Buffer {
  const buffer = Buffer.alloc(size);
  for (let i = 0; i < size; i += 1) {
    buffer[i] = (i * 31 + seed * 17 + ((i >>> 12) * 7) + (i & 255)) & 0xff;
  }
  return buffer;
}

function pseudoRandomRanges(size: number, count: number): Array<[number, number]> {
  let state = 0x12345678;
  const next = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
  const ranges: Array<[number, number]> = [];
  for (let i = 0; i < count; i += 1) {
    const length = 1 + Math.floor(next() * 4096);
    const offset = Math.floor(next() * (size - length + 1));
    ranges.push([offset, length]);
  }
  return ranges;
}

test('put commits a complete artifact and small ranges verify with bounded artifact reads', async () => {
  const root = await makeRoot('range');
  const cache = await ArtifactCache.create({ dir: root, capacityBytes: 16 * 1024 * 1024 });
  const size = 500_000;
  const data = patternArtifact(size, 11);

  const put = await cache.putArtifact({ data });
  assert.equal(put.fingerprint, sha256Hex(data));
  assert.equal(put.size, size);
  assert.equal(put.segmentCount, Math.ceil(size / SEGMENT_SIZE));
  assert.equal(put.reused, false);

  const fixedRanges: Array<[number, number]> = [
    [0, 1],
    [0, 4096],
    [100, 4096],
    [SEGMENT_SIZE - 1, 4096],
    [SEGMENT_SIZE, 4096],
    [SEGMENT_SIZE + 4095, 4096],
    [size - 1, 1],
    [size - 4096, 4096],
  ];
  const ranges = [...fixedRanges, ...pseudoRandomRanges(size, 60)];

  for (const [offset, length] of ranges) {
    const meter: ReadMeter = { artifactBytesRead: 0, pageReads: 0, segmentReads: 0 };
    const bytes = await cache.readRange(put.fingerprint, offset, length, { meter });
    assert.deepEqual(bytes, data.subarray(offset, offset + length), `range ${offset}:${length}`);
    assert.ok(
      meter.artifactBytesRead <= 128 * 1024,
      `read ${meter.artifactBytesRead} artifact bytes for range ${offset}:${length}`,
    );
    assert.ok(meter.pageReads <= 2, `touched ${meter.pageReads} pages for ${offset}:${length}`);
  }
});

test('callers distinguish miss, invalid range, checksum failure, and capacity exhaustion', async () => {
  const root = await makeRoot('errors');
  const cache = await ArtifactCache.create({ dir: root, capacityBytes: 4 * 1024 * 1024 });
  const data = patternArtifact(300_000, 15);
  const put = await cache.putArtifact({ data });

  await assert.rejects(
    cache.readRange('a'.repeat(64), 0, 1),
    (error: unknown) => error instanceof CacheMissError && error.code === 'CACHE_MISS',
  );

  await assert.rejects(
    cache.readRange(put.fingerprint, put.size, 1),
    (error: unknown) => error instanceof InvalidRangeError && error.code === 'INVALID_RANGE',
  );

  // Corrupt one byte inside page 0. The range is fully covered by that page.
  const dataFile = cache.paths.segmentDataFile(put.fingerprint, 0);
  const handle = await open(dataFile, 'r+');
  await handle.write(Buffer.from([data[200] ^ 0xff]), 0, 1, 200);
  await handle.sync();
  await handle.close();

  let checksumError: unknown;
  try {
    await cache.readRange(put.fingerprint, 100, 100);
  } catch (error) {
    checksumError = error;
  }
  assert.ok(checksumError instanceof CacheChecksumError);
  assert.equal((checksumError as CacheChecksumError).code, 'CACHE_CHECKSUM_FAILED');

  // An artifact larger than the whole data cap cannot be reserved.
  const capacityRoot = await makeRoot('capacity');
  const capacityCache = await ArtifactCache.create({
    dir: capacityRoot,
    capacityBytes: SEGMENT_SIZE,
  });
  await capacityCache.putArtifact({ data: patternArtifact(SEGMENT_SIZE, 1) });
  await assert.rejects(
    capacityCache.putArtifact({ data: patternArtifact(SEGMENT_SIZE * 2, 2) }),
    (error: unknown) => {
      assert.ok(error instanceof CapacityExceededError);
      assert.equal(error.code, 'CAPACITY_EXCEEDED');
      assert.ok((error.details?.deficitBytes as number) > 0);
      return true;
    },
  );
});

test('segments are reclaimed independently in never-read then oldest-success order', async () => {
  const root = await makeRoot('eviction');
  const cache = await ArtifactCache.create({
    dir: root,
    capacityBytes: 6 * SEGMENT_SIZE,
  });

  const artifact = patternArtifact(4 * SEGMENT_SIZE, 21);
  const put = await cache.putArtifact({ data: artifact });
  const fp = put.fingerprint;

  await cache.readRange(fp, SEGMENT_SIZE + 10, 10); // segment 1 success at t0
  await delay(30);
  await cache.readRange(fp, 2 * SEGMENT_SIZE + 20, 10); // segment 2 success at t1

  const candidates = await cache.listReclaimableSegments();
  assert.deepEqual(
    candidates.map((candidate) => candidate.seq),
    [0, 3, 1, 2],
  );
  assert.equal(candidates[0].reason, 'never-read');
  assert.equal(candidates[2].reason, 'oldest-read');

  const neverReadEviction = await cache.evict(2 * SEGMENT_SIZE);
  assert.deepEqual(
    neverReadEviction.evicted.map((segment) => segment.seq),
    [0, 3],
  );

  await assert.rejects(
    cache.readRange(fp, 10, 10),
    (error: unknown) => error instanceof CacheMissError,
  );
  await assert.rejects(
    cache.readRange(fp, 3 * SEGMENT_SIZE + 10, 10),
    (error: unknown) => error instanceof CacheMissError,
  );

  const oldestReadEviction = await cache.evict(SEGMENT_SIZE);
  assert.deepEqual(
    oldestReadEviction.evicted.map((segment) => segment.seq),
    [1],
  );

  await assert.rejects(
    cache.readRange(fp, SEGMENT_SIZE + 10, 10),
    (error: unknown) => error instanceof CacheMissError,
  );

  const remaining = await cache.readRange(fp, 2 * SEGMENT_SIZE + 20, 10);
  assert.deepEqual(
    remaining,
    artifact.subarray(2 * SEGMENT_SIZE + 20, 2 * SEGMENT_SIZE + 30),
  );
});

test('a new write triggers partial eviction and surviving segments remain independent hits', async () => {
  const root = await makeRoot('partial-write');
  const cache = await ArtifactCache.create({
    dir: root,
    capacityBytes: 5 * SEGMENT_SIZE,
  });

  const cold = patternArtifact(4 * SEGMENT_SIZE, 31);
  const coldPut = await cache.putArtifact({ data: cold });
  await cache.readRange(coldPut.fingerprint, SEGMENT_SIZE + 16, 16);

  const incoming = patternArtifact(2 * SEGMENT_SIZE, 32);
  const incomingPut = await cache.putArtifact({ data: incoming });
  assert.equal(incomingPut.segmentCount, 2);

  await assert.rejects(
    cache.readRange(coldPut.fingerprint, 10, 10),
    (error: unknown) => error instanceof CacheMissError,
  );

  const coldSegment1 = await cache.readRange(
    coldPut.fingerprint,
    SEGMENT_SIZE + 16,
    16,
  );
  assert.deepEqual(
    coldSegment1,
    cold.subarray(SEGMENT_SIZE + 16, SEGMENT_SIZE + 32),
  );

  for (const seq of [2, 3]) {
    const bytes = await cache.readRange(
      coldPut.fingerprint,
      seq * SEGMENT_SIZE + 100,
      64,
    );
    assert.deepEqual(bytes, cold.subarray(seq * SEGMENT_SIZE + 100, seq * SEGMENT_SIZE + 164));
  }

  const incomingRange = await cache.readRange(incomingPut.fingerprint, 12_345, 4096);
  assert.deepEqual(incomingRange, incoming.subarray(12_345, 12_345 + 4096));

  const usage = await cache.usage();
  assert.ok(usage.accountedDataBytes <= cache.config.capacityBytes);
  assert.equal(usage.reservedStagingBytes, 0);
});
