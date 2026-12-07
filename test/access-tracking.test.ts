import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, readFile, chmod, open } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ArtifactCache } from '../src/cache.ts';
import {
  commitAccessBatch,
  mergeAccessRecord,
  segmentGeneration,
} from '../src/access.ts';
import { CacheChecksumError, CacheMissError } from '../src/errors.ts';
import { SEGMENT_SIZE, type AccessRecord, type SegmentMeta } from '../src/types.ts';
import { delay, readJsonFile, writeJsonAtomic } from '../src/util.ts';
import { patternArtifact } from './cache-helpers.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.resolve(here, '..', 'src', 'cli.ts');
const FP = 'a'.repeat(64);

async function makeRoot(label: string, t?: { after: (fn: () => Promise<void> | void) => void }): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), `arc-access-${label}-`));
  t?.after(async () => {
    // Restore permissions so the recursive cleanup can unlink read-only files.
    await chmod(path.join(root, 'state', 'access'), 0o755).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

function accessFile(cache: ArtifactCache, fingerprint: string, seq: number): string {
  return cache.paths.accessFile(fingerprint, seq);
}

async function readAccess(cache: ArtifactCache, fingerprint: string, seq: number): Promise<AccessRecord | null> {
  return readJsonFile<AccessRecord>(accessFile(cache, fingerprint, seq));
}

/**
 * Deterministic unit reproduction of interleaved write-back merging:
 * an older successful read whose record is persisted after a newer one must
 * not regress the newest success time.
 */
test('access merge is monotonic: a late older read cannot overwrite a newer success time', () => {
  const generation = 'segment-instance-1';
  const newest = mergeAccessRecord(null, { fingerprint: FP, seq: 1, generation, readAt: 5_000 });
  assert.equal(newest.lastReadAt, 5_000);
  assert.equal(newest.readCount, 1);
  assert.equal(newest.version, 2);

  // The older read's write-back lands after the newer record is durable.
  const lateOlder = mergeAccessRecord(newest, {
    fingerprint: FP,
    seq: 1,
    generation,
    readAt: 1_000,
  });
  assert.equal(lateOlder.lastReadAt, 5_000, 'older timestamp must not replace newer');
  assert.equal(lateOlder.readCount, 2);

  // A genuinely newer observation advances the time.
  const evenNewer = mergeAccessRecord(lateOlder, {
    fingerprint: FP,
    seq: 1,
    generation,
    readAt: 9_000,
  });
  assert.equal(evenNewer.lastReadAt, 9_000);
  assert.equal(evenNewer.readCount, 3);

  // Heat for a different segment incarnation starts fresh and never merges.
  const restoredInstance = mergeAccessRecord(evenNewer, {
    fingerprint: FP,
    seq: 1,
    generation: 'segment-instance-2',
    readAt: 10,
  });
  assert.equal(restoredInstance.lastReadAt, 10);
  assert.equal(restoredInstance.readCount, 1);
  assert.equal(restoredInstance.generation, 'segment-instance-2');
});

/**
 * Scripted interleaving through the real batch writer: two batches for the same
 * segment, the older success time committed second. The persisted record keeps
 * the newest time and both successful reads are counted.
 */
test('interleaved batch write-backs converge on the newest successful-read time', async (t) => {
  const root = await makeRoot('interleave', t);
  const cache = await ArtifactCache.create({ dir: root, capacityBytes: 8 * SEGMENT_SIZE });
  const data = patternArtifact(3 * SEGMENT_SIZE, 61);
  const put = await cache.putArtifact({ data });
  const fp = put.fingerprint;
  const meta = await readJsonFile<SegmentMeta>(cache.paths.segmentMetaFile(fp, 1));
  const generation = segmentGeneration(meta as SegmentMeta);

  const newer = await commitAccessBatch(cache.paths, [
    { fingerprint: fp, seq: 1, generation, readAt: 5_000 },
  ]);
  assert.equal(newer.errors.length, 0);

  const olderLate = await commitAccessBatch(cache.paths, [
    { fingerprint: fp, seq: 1, generation, readAt: 1_000 },
  ]);
  assert.equal(olderLate.errors.length, 0);

  const record = await readAccess(cache, fp, 1);
  assert.ok(record);
  assert.equal(record!.lastReadAt, 5_000);
  assert.equal(record!.readCount, 2);
  assert.equal(record!.generation, generation);

  // Reclamation ordering consumes the monotonic record: seq 1 is the only read
  // segment, so never-read segments 0 and 2 still come first.
  const order = (await cache.listReclaimableSegments()).map((candidate) => candidate.seq);
  assert.deepEqual(order, [0, 2, 1]);
});

/**
 * Real concurrent readRange calls (32 overlapping write-backs on one segment)
 * with injected per-write delays. Every verified read returns exact bytes and
 * the final record has the maximum observed success time and exactly one count
 * per successful read.
 */
test('concurrent read write-backs are serialized and never lose or regress heat', async (t) => {
  const root = await makeRoot('concurrent-writeback', t);
  const cache = await ArtifactCache.create({ dir: root, capacityBytes: 8 * SEGMENT_SIZE });
  const data = patternArtifact(4 * SEGMENT_SIZE, 62);
  const put = await cache.putArtifact({ data });
  const fp = put.fingerprint;

  const offset = SEGMENT_SIZE + 12_345;
  const length = 256;
  const observedReadAts: number[] = [];
  let writeErrors = 0;
  const readCount = 32;

  const bytesList = await Promise.all(
    Array.from({ length: readCount }, (_, index) =>
      cache.readRange(fp, offset, length, {
        accessHooks: {
          beforeWrite: async (context) => {
            observedReadAts.push(context.readAt);
            // Hold the batch lock briefly to widen the interleaving window.
            await delay(2 + (index % 5));
          },
          onWriteError: () => {
            writeErrors += 1;
          },
        },
      }),
    ),
  );

  for (const bytes of bytesList) {
    assert.deepEqual(bytes, data.subarray(offset, offset + length));
  }
  assert.equal(writeErrors, 0);
  assert.equal(observedReadAts.length, readCount);

  const record = await readAccess(cache, fp, 1);
  assert.ok(record);
  assert.equal(record!.readCount, readCount, 'each successful read is counted once');
  assert.equal(record!.lastReadAt, Math.max(...observedReadAts));
  assert.ok(record!.lastReadAt >= Math.min(...observedReadAts));
});

/**
 * A single cross-segment read heats both covered segments in one synchronized
 * batch. While that batch is in flight (gated inside its write hook),
 * reclamation blocks on the same access lock; once the batch is visible the
 * eviction order places the freshly read segments after all never-read ones
 * and the actual reclaim removes exactly the cold segment.
 */
test('cross-segment heat is visible to reclamation as one batch during interleaved eviction', async (t) => {
  const root = await makeRoot('batch-visibility', t);
  const cache = await ArtifactCache.create({ dir: root, capacityBytes: 8 * SEGMENT_SIZE });
  const data = patternArtifact(4 * SEGMENT_SIZE, 63);
  const put = await cache.putArtifact({ data });
  const fp = put.fingerprint;

  // Segment 3 has an older successful read; segments 0, 1, 2 are cold.
  await cache.readRange(fp, 3 * SEGMENT_SIZE + 10, 10);
  await delay(30);

  const crossOffset = 2 * SEGMENT_SIZE - 100; // tail page of segment 1 ...
  const crossLength = 2_000; // ... head page of segment 2 => covers [1, 2]

  let releaseBatch!: () => void;
  const batchGate = new Promise<void>((resolve) => {
    releaseBatch = resolve;
  });
  let markFirstWriteEntered!: () => void;
  const firstWriteEntered = new Promise<void>((resolve) => {
    markFirstWriteEntered = resolve;
  });

  const crossRead = cache.readRange(fp, crossOffset, crossLength, {
    accessHooks: {
      beforeWrite: async (context) => {
        if (context.seq === 1) {
          markFirstWriteEntered();
          await batchGate;
        }
      },
    },
  });

  await firstWriteEntered;

  // Reclamation starts while the cross-segment batch holds the access lock.
  let evictionSettled = false;
  const evictionPromise = cache
    .evict(SEGMENT_SIZE)
    .then((report) => {
      evictionSettled = true;
      return report;
    });

  // An unrelated interval in the already-hot segment 3 reads and verifies;
  // its heat batch queues behind the same synchronization point.
  const unrelatedRead = cache.readRange(fp, 3 * SEGMENT_SIZE + 20, 10);

  await delay(120);
  assert.equal(evictionSettled, false, 'reclamation must not scan a half-written batch');

  releaseBatch();

  const crossBytes = await crossRead;
  assert.deepEqual(crossBytes, data.subarray(crossOffset, crossOffset + crossLength));
  const unrelatedBytes = await unrelatedRead;
  assert.deepEqual(unrelatedBytes, data.subarray(3 * SEGMENT_SIZE + 20, 3 * SEGMENT_SIZE + 30));

  const evictionReport = await evictionPromise;
  // Full batch order after commit: never-read [0], then older segment 3 /
  // fresh batch segments 1 and 2. A one-segment reclaim takes seq 0 only.
  assert.deepEqual(
    evictionReport.evicted.map((segment) => segment.seq),
    [0],
  );

  const rec1 = await readAccess(cache, fp, 1);
  const rec2 = await readAccess(cache, fp, 2);
  assert.ok(rec1 && rec2);
  assert.equal(rec1!.lastReadAt, rec2!.lastReadAt, 'one read stamps one batch time on both segments');
  assert.equal(rec1!.readCount, 1);
  assert.equal(rec2!.readCount, 1);

  // The reclaimed cold segment is a miss; every batch-covered/unrelated
  // segment remains an independent hit.
  await assert.rejects(
    cache.readRange(fp, 10, 10),
    (error: unknown) => error instanceof CacheMissError,
  );
  const hit1 = await cache.readRange(fp, SEGMENT_SIZE + 10, 10);
  assert.deepEqual(hit1, data.subarray(SEGMENT_SIZE + 10, SEGMENT_SIZE + 20));
  const hit2 = await cache.readRange(fp, 2 * SEGMENT_SIZE + 10, 10);
  assert.deepEqual(hit2, data.subarray(2 * SEGMENT_SIZE + 10, 2 * SEGMENT_SIZE + 20));
  const hit3 = await cache.readRange(fp, 3 * SEGMENT_SIZE + 30, 10);
  assert.deepEqual(hit3, data.subarray(3 * SEGMENT_SIZE + 30, 3 * SEGMENT_SIZE + 40));
});

/**
 * A checksum failure on one page of a cross-segment read throws
 * CacheChecksumError, delivers no bytes, and leaves every covered segment's
 * heat exactly as it was before the failed attempt.
 */
test('failed verification returns no bytes and preserves all existing segment heat', async (t) => {
  const root = await makeRoot('read-failure', t);
  const cache = await ArtifactCache.create({ dir: root, capacityBytes: 8 * SEGMENT_SIZE });
  const data = patternArtifact(3 * SEGMENT_SIZE, 64);
  const put = await cache.putArtifact({ data });
  const fp = put.fingerprint;

  await cache.readRange(fp, SEGMENT_SIZE + 10, 10); // successful heat on seq 1
  const rec1Before = await readAccess(cache, fp, 1);
  assert.ok(rec1Before);
  const countBefore = rec1Before!.readCount;
  const timeBefore = rec1Before!.lastReadAt;
  await delay(25);

  // Corrupt one byte inside page 0 of segment 2 (the second segment of the
  // cross-segment range below).
  const dataFile2 = cache.paths.segmentDataFile(fp, 2);
  const handle = await open(dataFile2, 'r+');
  try {
    await handle.write(Buffer.from([data[2 * SEGMENT_SIZE + 200] ^ 0xff]), 0, 1, 200);
    await handle.sync();
  } finally {
    await handle.close();
  }

  const crossOffset = 2 * SEGMENT_SIZE - 100;
  const crossLength = 2_000;
  let delivered: Buffer | null = null;
  let failure: unknown = null;
  try {
    delivered = await cache.readRange(fp, crossOffset, crossLength);
  } catch (error) {
    failure = error;
  }

  assert.ok(failure instanceof CacheChecksumError);
  assert.equal((failure as CacheChecksumError).code, 'CACHE_CHECKSUM_FAILED');
  assert.equal(delivered, null, 'caller must not receive bytes on checksum failure');

  const rec1After = await readAccess(cache, fp, 1);
  assert.equal(rec1After!.readCount, countBefore, 'verified-earlier segment keeps its count');
  assert.equal(rec1After!.lastReadAt, timeBefore, 'verified-earlier segment keeps its time');
  assert.equal(await readAccess(cache, fp, 2), null, 'failed segment never gains heat');
  assert.equal(await readAccess(cache, fp, 0), null);
});

/**
 * Access-record write failure (injected per record) must not corrupt prior
 * heat and must not deny the already-verified bytes. Reclamation then follows
 * the records that actually persisted: the segment whose record failed is
 * still never-read and is reclaimed before the successfully heated segment.
 */
test('access record write failure leaves prior heat intact and reclamation uses persisted records', async (t) => {
  const root = await makeRoot('access-write-fault', t);
  const cache = await ArtifactCache.create({ dir: root, capacityBytes: 8 * SEGMENT_SIZE });
  const data = patternArtifact(4 * SEGMENT_SIZE, 65);
  const put = await cache.putArtifact({ data });
  const fp = put.fingerprint;

  // Seed successful heat on seq 1.
  const seedBytes = await cache.readRange(fp, SEGMENT_SIZE + 10, 10);
  assert.deepEqual(seedBytes, data.subarray(SEGMENT_SIZE + 10, SEGMENT_SIZE + 20));
  await delay(25);

  const crossOffset = 2 * SEGMENT_SIZE - 100; // covers seq 1 then seq 2
  const crossLength = 2_000;
  const hookContexts: Array<{ seq: number; readAt: number }> = [];
  const writeErrors: unknown[] = [];

  // The cross read succeeds verification; only seq 2's access write fails.
  const bytes = await cache.readRange(fp, crossOffset, crossLength, {
    accessHooks: {
      beforeWrite: async (context) => {
        hookContexts.push({ seq: context.seq, readAt: context.readAt });
        if (context.seq === 2) {
          throw new Error('injected access-record write failure');
        }
      },
      onWriteError: (context) => {
        writeErrors.push(context.error);
      },
    },
  });
  assert.deepEqual(bytes, data.subarray(crossOffset, crossOffset + crossLength));
  assert.equal(writeErrors.length, 1);
  assert.ok((writeErrors[0] as Error).message.includes('injected access-record write failure'));

  // Seq 1's batch record advanced monotonically; seq 2 has no durable record
  // because its atomic write was aborted before the rename.
  const rec1 = await readAccess(cache, fp, 1);
  assert.ok(rec1);
  const seq1Ctx = hookContexts.find((context) => context.seq === 1);
  assert.ok(seq1Ctx);
  assert.equal(rec1!.lastReadAt, seq1Ctx!.readAt);
  assert.equal(rec1!.readCount, 2);
  assert.equal(await readAccess(cache, fp, 2), null);

  // Persisted order: never-read [0, 2 (failed write), 3], then heated seq 1.
  const orderBeforeEvict = (await cache.listReclaimableSegments()).map((c) => c.seq);
  assert.deepEqual(orderBeforeEvict, [0, 2, 3, 1]);

  const report = await cache.evict(2 * SEGMENT_SIZE);
  assert.deepEqual(
    report.evicted.map((segment) => segment.seq),
    [0, 2],
    'the write-failed segment is cold and is actually reclaimed',
  );

  await assert.rejects(
    cache.readRange(fp, 10, 10),
    (error: unknown) => error instanceof CacheMissError,
  );
  await assert.rejects(
    cache.readRange(fp, 2 * SEGMENT_SIZE + 10, 10),
    (error: unknown) => error instanceof CacheMissError,
  );
  const seq1Hit = await cache.readRange(fp, SEGMENT_SIZE + 10, 10);
  assert.deepEqual(seq1Hit, data.subarray(SEGMENT_SIZE + 10, SEGMENT_SIZE + 20));
  const seq3Hit = await cache.readRange(fp, 3 * SEGMENT_SIZE + 10, 10);
  assert.deepEqual(seq3Hit, data.subarray(3 * SEGMENT_SIZE + 10, 3 * SEGMENT_SIZE + 20));

  const usage = await cache.usage();
  assert.equal(usage.committedDataBytes, 2 * SEGMENT_SIZE);
});

/**
 * Real OS-level access-record write failure: make the per-fingerprint access
 * directory read-only. The verified read still returns bytes and the EACCES is
 * observed; heat for that segment simply stays unrecorded.
 */
test('filesystem access-record write failure is contained and reads still serve bytes', async (t) => {
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  if (isRoot) {
    t.skip('root bypasses directory permission checks');
    return;
  }
  const root = await makeRoot('access-eacces', t);
  const cache = await ArtifactCache.create({ dir: root, capacityBytes: 8 * SEGMENT_SIZE });
  const data = patternArtifact(2 * SEGMENT_SIZE, 66);
  const put = await cache.putArtifact({ data });
  const fp = put.fingerprint;

  // Create the per-fingerprint access directory with one successful read.
  await cache.readRange(fp, 10, 10);
  const accessDir = path.join(root, 'state', 'access', fp);
  await chmod(accessDir, 0o555);
  try {
    const errors: unknown[] = [];
    const bytes = await cache.readRange(fp, SEGMENT_SIZE + 100, 4096, {
      accessHooks: {
        onWriteError: (context) => errors.push(context.error),
      },
    });
    assert.equal(bytes.length, 4096);
    assert.deepEqual(bytes, data.subarray(SEGMENT_SIZE + 100, SEGMENT_SIZE + 100 + 4096));
    assert.equal(errors.length, 1);
    assert.equal((errors[0] as NodeJS.ErrnoException).code, 'EACCES');
    assert.equal(await readAccess(cache, fp, 1), null);
  } finally {
    await chmod(accessDir, 0o755).catch(() => undefined);
  }
});

/**
 * Generation fencing end-to-end: segments are reclaimed by policy and the same
 * artifact is re-published (补回) with fresh segment generations. A late
 * write-back carrying the OLD generation is discarded by the batch writer; a
 * stale record that lands anyway is ignored by reclamation ordering and
 * pruned by recovery. The restored segment is therefore reclaimed as
 * never-read before a genuinely freshly read segment.
 */
test('reclaimed-and-restored segments are not heated by late old reads', async (t) => {
  const root = await makeRoot('generation-fence', t);
  const cache = await ArtifactCache.create({ dir: root, capacityBytes: 8 * SEGMENT_SIZE });
  const data = patternArtifact(3 * SEGMENT_SIZE, 67);
  const put = await cache.putArtifact({ data });
  const fp = put.fingerprint;

  // Distinct successful-read times: seq1 oldest, seq0 middle, seq2 newest.
  await cache.readRange(fp, SEGMENT_SIZE + 10, 10);
  await delay(30);
  await cache.readRange(fp, 10, 10);
  await delay(30);
  await cache.readRange(fp, 2 * SEGMENT_SIZE + 10, 10);

  const metaSeq1Before = await readJsonFile<SegmentMeta>(cache.paths.segmentMetaFile(fp, 1));
  const oldGenerationSeq1 = segmentGeneration(metaSeq1Before as SegmentMeta);

  const firstReclaim = await cache.evict(2 * SEGMENT_SIZE);
  assert.deepEqual(
    firstReclaim.evicted.map((segment) => segment.seq),
    [1, 0],
  );

  // Re-publish the identical artifact: missing segments are restored and ALL
  // segment instances receive brand-new generations.
  const republished = await cache.putArtifact({ data });
  assert.equal(republished.fingerprint, fp);
  assert.equal(republished.restoredSegments, 2);

  const metaSeq1After = await readJsonFile<SegmentMeta>(cache.paths.segmentMetaFile(fp, 1));
  const newGenerationSeq1 = segmentGeneration(metaSeq1After as SegmentMeta);
  assert.notEqual(oldGenerationSeq1, newGenerationSeq1);

  // The late write-back from the old read instance arrives after restoration.
  const lateBatch = await commitAccessBatch(cache.paths, [
    { fingerprint: fp, seq: 1, generation: oldGenerationSeq1, readAt: 1_234 },
  ]);
  assert.equal(lateBatch.written.length, 0);
  assert.equal(lateBatch.stale.length, 1);
  assert.equal(lateBatch.stale[0].reason, 'generation-changed');
  assert.equal(await readAccess(cache, fp, 1), null);

  // Even a stale record that reaches disk with an old generation and a huge
  // timestamp must not influence reclamation ordering for the new instance.
  await writeJsonAtomic(accessFile(cache, fp, 1), {
    version: 2,
    fingerprint: fp,
    seq: 1,
    generation: oldGenerationSeq1,
    lastReadAt: 9_999_999_999_999,
    lastReadIso: new Date(9_999_999_999_999).toISOString(),
    readCount: 99,
  });
  const fencedCandidate = (await cache.listReclaimableSegments()).find(
    (candidate) => candidate.seq === 1,
  );
  assert.ok(fencedCandidate);
  assert.equal(fencedCandidate!.lastReadAt, null, 'stale generation cannot heat restored seq 1');
  assert.equal(fencedCandidate!.reason, 'never-read');

  // Reopening-style recovery reconciles stale-generation records on disk.
  const recoveryReport = await cache.recover();
  assert.deepEqual(
    recoveryReport.removedStaleAccessRecords.sort(),
    [`${fp}:1`, `${fp}:2`].sort(),
  );
  assert.equal(await readAccess(cache, fp, 1), null);
  assert.equal(await readAccess(cache, fp, 2), null);

  // A genuine successful read of the restored seq 2 heats the new instance.
  const freshBytes = await cache.readRange(fp, 2 * SEGMENT_SIZE + 100, 64);
  assert.deepEqual(freshBytes, data.subarray(2 * SEGMENT_SIZE + 100, 2 * SEGMENT_SIZE + 164));

  const order = (await cache.listReclaimableSegments()).map((candidate) => candidate.seq);
  assert.deepEqual(order, [0, 1, 2]);

  const secondReclaim = await cache.evict(2 * SEGMENT_SIZE);
  assert.deepEqual(
    secondReclaim.evicted.map((segment) => segment.seq),
    [0, 1],
    'restored segments with only stale heat are reclaimed as never-read first',
  );

  await assert.rejects(
    cache.readRange(fp, SEGMENT_SIZE + 10, 10),
    (error: unknown) => error instanceof CacheMissError,
  );
  const seq2StillHot = await cache.readRange(fp, 2 * SEGMENT_SIZE + 100, 64);
  assert.deepEqual(seq2StillHot, data.subarray(2 * SEGMENT_SIZE + 100, 2 * SEGMENT_SIZE + 164));
});

/**
 * After closing and reopening the directory (a fresh ArtifactCache over the
 * same root), persistence still orders never-read segments first and the rest
 * by oldest successful-read time; actual eviction through the reopened cache
 * removes exactly the expected cold segments.
 */
test('reopening the directory preserves never-read-first then oldest-success order', async (t) => {
  const root = await makeRoot('reopen-order', t);
  const cache = await ArtifactCache.create({ dir: root, capacityBytes: 8 * SEGMENT_SIZE });
  const data = patternArtifact(4 * SEGMENT_SIZE, 68);
  const put = await cache.putArtifact({ data });
  const fp = put.fingerprint;

  await cache.readRange(fp, SEGMENT_SIZE + 10, 10); // seq 1 at t0
  await delay(30);
  await cache.readRange(fp, 2 * SEGMENT_SIZE + 10, 10); // seq 2 at t1

  // Simulate a new process reopening the shared directory.
  const reopened = await ArtifactCache.create({ dir: root, capacityBytes: 8 * SEGMENT_SIZE });
  const candidates = await reopened.listReclaimableSegments();
  assert.deepEqual(
    candidates.map((candidate) => candidate.seq),
    [0, 3, 1, 2],
  );
  assert.equal(candidates[0].lastReadAt, null);
  assert.equal(candidates[1].lastReadAt, null);
  assert.ok((candidates[2].lastReadAt as number) < (candidates[3].lastReadAt as number));

  const report = await reopened.evict(2 * SEGMENT_SIZE);
  assert.deepEqual(
    report.evicted.map((segment) => segment.seq),
    [0, 3],
  );

  await assert.rejects(
    reopened.readRange(fp, 10, 10),
    (error: unknown) => error instanceof CacheMissError,
  );
  await assert.rejects(
    reopened.readRange(fp, 3 * SEGMENT_SIZE + 10, 10),
    (error: unknown) => error instanceof CacheMissError,
  );
  const surviving = await reopened.readRange(fp, 2 * SEGMENT_SIZE + 20, 10);
  assert.deepEqual(surviving, data.subarray(2 * SEGMENT_SIZE + 20, 2 * SEGMENT_SIZE + 30));
});

/**
 * Many concurrent verified reads of hot unrelated intervals run while three
 * independent reclamations delete the never-read cold segments. Every hot read
 * returns exact bytes; the actual combined reclamation set is exactly the
 * cold segments, and surviving segments stay readable.
 */
test('concurrent reclamation and reads keep unrelated hot intervals readable and reclaim cold segments', async (t) => {
  const root = await makeRoot('evict-read-interleave', t);
  const cache = await ArtifactCache.create({ dir: root, capacityBytes: 10 * SEGMENT_SIZE });
  const data = patternArtifact(6 * SEGMENT_SIZE, 69);
  const put = await cache.putArtifact({ data });
  const fp = put.fingerprint;

  await cache.readRange(fp, 3 * SEGMENT_SIZE + 10, 16);
  await delay(20);
  await cache.readRange(fp, 4 * SEGMENT_SIZE + 10, 16);
  await delay(20);
  await cache.readRange(fp, 5 * SEGMENT_SIZE + 10, 16);

  const hotOffsets = [
    4 * SEGMENT_SIZE,
    4 * SEGMENT_SIZE + 4_096 * 7,
    5 * SEGMENT_SIZE + 4_096 * 3,
    5 * SEGMENT_SIZE + 4_096 * 20,
  ];

  const readerTasks = Array.from({ length: 6 }, async (_, task) => {
    for (let round = 0; round < 8; round += 1) {
      const offset = hotOffsets[(task + round) % hotOffsets.length];
      const bytes = await cache.readRange(fp, offset, 4_096);
      assert.deepEqual(bytes, data.subarray(offset, offset + 4_096));
    }
  });

  const evictionTasks = [0, 1, 2].map(() =>
    cache.evict(SEGMENT_SIZE).then((report) => report.evicted.map((segment) => segment.seq)),
  );

  const [, evictionResults] = await Promise.all([
    Promise.all(readerTasks),
    Promise.all(evictionTasks),
  ]);
  const evictedSeqs = evictionResults.flat().sort((a, b) => a - b);
  assert.deepEqual(evictedSeqs, [0, 1, 2]);

  const remaining = await cache.listReclaimableSegments();
  assert.deepEqual(
    remaining.map((candidate) => candidate.seq).sort((a, b) => a - b),
    [3, 4, 5],
  );
  assert.ok(remaining.every((candidate) => candidate.reason === 'oldest-read'));

  for (const seq of [0, 1, 2]) {
    await assert.rejects(
      cache.readRange(fp, seq * SEGMENT_SIZE + 100, 64),
      (error: unknown) => error instanceof CacheMissError,
    );
  }
  for (const seq of [3, 4, 5]) {
    const bytes = await cache.readRange(fp, seq * SEGMENT_SIZE + 100, 64);
    assert.deepEqual(bytes, data.subarray(seq * SEGMENT_SIZE + 100, seq * SEGMENT_SIZE + 164));
  }

  const usage = await cache.usage();
  assert.equal(usage.committedDataBytes, 3 * SEGMENT_SIZE);
  assert.equal(usage.reservedStagingBytes, 0);
});

interface CliRunResult {
  code: number | null;
  stdout: Buffer;
  stderr: string;
}

function runCli(args: string[], timeoutMs = 30_000): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI timed out: ${args.join(' ')}\n${stderr}`));
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(stdoutChunks), stderr });
    });
  });
}

/**
 * Real operating-system processes concurrently write back successful reads of
 * the same segment through the CLI. The cross-process access lock plus
 * monotonic merge yields exactly one count per read; a subsequent CLI
 * reclamation verifies the actual order across processes.
 */
test('concurrent CLI processes interleave access write-backs and reclamation observes the records', async (t) => {
  const root = await makeRoot('cli-access-race', t);
  const cache = await ArtifactCache.create({ dir: root, capacityBytes: 8 * SEGMENT_SIZE });
  const data = patternArtifact(4 * SEGMENT_SIZE, 70);
  const put = await cache.putArtifact({ data });
  const fp = put.fingerprint;
  const meta = await readJsonFile<SegmentMeta>(cache.paths.segmentMetaFile(fp, 1));
  const generation = segmentGeneration(meta as SegmentMeta);

  const offset = SEGMENT_SIZE + 100;
  const length = 4_096;
  const expected = data.subarray(offset, offset + length);
  const processCount = 8;

  const results = await Promise.all(
    Array.from({ length: processCount }, () =>
      runCli(['get', fp, String(offset), String(length), '--dir', root]),
    ),
  );
  for (const result of results) {
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.stdout, expected);
  }

  const record = await readAccess(cache, fp, 1);
  assert.ok(record);
  assert.equal(record!.generation, generation);
  assert.equal(record!.readCount, processCount, 'cross-process batches counted every successful read');

  const evict = await runCli(['evict', String(2 * SEGMENT_SIZE), '--dir', root]);
  assert.equal(evict.code, 0, evict.stderr);
  const evictJson = JSON.parse(evict.stdout.toString()) as {
    report: { evicted: Array<{ seq: number }> };
  };
  assert.deepEqual(
    evictJson.report.evicted.map((segment) => segment.seq),
    [0, 2],
  );

  await assert.rejects(
    cache.readRange(fp, 10, 10),
    (error: unknown) => error instanceof CacheMissError,
  );
  await assert.rejects(
    cache.readRange(fp, 2 * SEGMENT_SIZE + 10, 10),
    (error: unknown) => error instanceof CacheMissError,
  );
  const seq1 = await cache.readRange(fp, offset, length);
  assert.deepEqual(seq1, expected);
  const seq3 = await cache.readRange(fp, 3 * SEGMENT_SIZE + 10, 10);
  assert.deepEqual(seq3, data.subarray(3 * SEGMENT_SIZE + 10, 3 * SEGMENT_SIZE + 20));
});
