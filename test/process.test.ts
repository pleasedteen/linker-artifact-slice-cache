import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, readFile, readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ArtifactCache } from '../src/cache.ts';
import { SEGMENT_SIZE } from '../src/types.ts';
import { delay } from '../src/util.ts';
import { patternArtifact } from './cache-helpers.ts';
import { slowArtifact } from './helpers/slow-pattern.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const slowWriterHelper = path.join(here, 'helpers', 'slow-writer.ts');

interface SpawnedWriter {
  child: ChildProcess;
  readyFile: string;
  doneFile: string;
  stdout: () => string;
  stderr: () => string;
  output: { stdout: string; stderr: string };
}

async function makeRoot(label: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), `arc-process-${label}-`));
}

function spawnSlowWriter(
  root: string,
  options: { capacityBytes: number; size: number; chunkSize?: number; delayMs?: number } = {
    capacityBytes: 8 * SEGMENT_SIZE,
    size: 3 * SEGMENT_SIZE,
  },
): SpawnedWriter {
  const readyFile = path.join(root, 'slow-writer.ready');
  const doneFile = path.join(root, 'slow-writer.done');
  const output = { stdout: '', stderr: '' };
  const child = spawn(
    process.execPath,
    [
      slowWriterHelper,
      '--root',
      root,
      '--capacity-bytes',
      String(options.capacityBytes),
      '--size',
      String(options.size),
      '--chunk-size',
      String(options.chunkSize ?? 4096),
      '--delay-ms',
      String(options.delayMs ?? 10),
      '--ready-file',
      readyFile,
      '--done-file',
      doneFile,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  child.stdout?.on('data', (chunk: Buffer) => {
    output.stdout += chunk.toString();
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    output.stderr += chunk.toString();
  });
  return {
    child,
    readyFile,
    doneFile,
    output,
    stdout: () => output.stdout,
    stderr: () => output.stderr,
  };
}

async function waitForFile(file: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await stat(file);
      return;
    } catch {
      await delay(10);
    }
  }
  throw new Error(`Timed out waiting for file: ${file}`);
}

async function processState(pid: number): Promise<string | null> {
  try {
    const status = await readFile(`/proc/${pid}/status`, 'utf8');
    return /^State:\s+(\S+)/m.exec(status)?.[1] ?? null;
  } catch {
    return null;
  }
}

async function waitForProcessState(pid: number, state: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await processState(pid)) === state) return;
    await delay(10);
  }
  throw new Error(`Process ${pid} did not reach state ${state}; current=${await processState(pid)}`);
}

interface ChildExit {
  code: number | null;
  signal: string | null;
}

function waitForExit(child: ChildProcess, timeoutMs = 15_000): Promise<ChildExit> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('Timed out waiting for child process exit'));
    }, timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function listFilesRecursive(directory: string): Promise<string[]> {
  const result: string[] = [];
  async function walk(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else result.push(full);
    }
  }
  try {
    await walk(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return result;
}

test('a stopped slow writer leaves unrelated reads and cold-segment writes working', async (t) => {
  const root = await makeRoot('paused');
  t.after(async () => rm(root, { recursive: true, force: true }));

  const capacityBytes = 6 * SEGMENT_SIZE;
  const cache = await ArtifactCache.create({ dir: root, capacityBytes });

  const coldSize = 2 * SEGMENT_SIZE;
  const coldData = patternArtifact(coldSize, 41);
  const coldPut = await cache.putArtifact({ data: coldData });
  await cache.readRange(coldPut.fingerprint, SEGMENT_SIZE + 16, 16);

  const writer = spawnSlowWriter(root, {
    capacityBytes,
    size: 3 * SEGMENT_SIZE,
    chunkSize: 4096,
    delayMs: 5,
  });

  try {
    await waitForFile(writer.readyFile);
    const writerPid = Number((await readFile(writer.readyFile, 'utf8')).trim());
    assert.ok(Number.isInteger(writerPid) && writerPid > 0);

    writer.child.kill('SIGSTOP');
    await waitForProcessState(writerPid, 'T');

    // Independent ranges from another artifact remain readable while the writer is stopped.
    // All of these ranges stay in cold segment 1; segment 0 remains never-read.
    const offsets = [
      SEGMENT_SIZE,
      SEGMENT_SIZE + 1000,
      SEGMENT_SIZE + 1234,
      SEGMENT_SIZE + 50_000,
      SEGMENT_SIZE + 120_000,
    ];
    const reads = await Promise.all(
      offsets.map((offset) => cache.readRange(coldPut.fingerprint, offset, 256)),
    );
    reads.forEach((bytes, index) => {
      const offset = offsets[index];
      assert.deepEqual(bytes, coldData.subarray(offset, offset + 256));
    });

    // The stopped writer's reservation counts against capacity, but evicting one
    // never-read cold segment supplies exactly enough room for another write.
    const incomingData = patternArtifact(2 * SEGMENT_SIZE, 42);
    const incomingPut = await cache.putArtifact({ data: incomingData });
    assert.equal(incomingPut.segmentCount, 2);

    await assert.rejects(
      cache.readRange(coldPut.fingerprint, 10, 10),
      (error: unknown) => error instanceof Error && error.name === 'CacheMissError',
    );
    const coldSegmentOne = await cache.readRange(
      coldPut.fingerprint,
      SEGMENT_SIZE + 16,
      16,
    );
    assert.deepEqual(coldSegmentOne, coldData.subarray(SEGMENT_SIZE + 16, SEGMENT_SIZE + 32));

    const incomingRange = await cache.readRange(incomingPut.fingerprint, 50_000, 4096);
    assert.deepEqual(incomingRange, incomingData.subarray(50_000, 54_096));

    const reservations = await readdir(path.join(root, 'state', 'reservations'));
    assert.equal(reservations.length, 1, 'the stopped writer still owns its staging reservation');

    writer.child.kill('SIGCONT');
    await waitForFile(writer.doneFile, 20_000);
    const completed = JSON.parse(await readFile(writer.doneFile, 'utf8')) as {
      fingerprint: string;
      size: number;
      segmentCount: number;
    };
    assert.equal(completed.size, 3 * SEGMENT_SIZE);
    assert.equal(completed.segmentCount, 3);

    const exit = await waitForExit(writer.child, 10_000);
    assert.equal(exit.code, 0, `slow writer failed: ${writer.stderr()}\n${writer.stdout()}`);

    const expected = slowArtifact(3 * SEGMENT_SIZE, 4096);
    const firstPage = await cache.readRange(completed.fingerprint, 0, 4096);
    assert.deepEqual(firstPage, expected.subarray(0, 4096));
    const crossing = await cache.readRange(completed.fingerprint, SEGMENT_SIZE - 1, 4096);
    assert.deepEqual(crossing, expected.subarray(SEGMENT_SIZE - 1, SEGMENT_SIZE + 4095));

    const usage = await cache.usage();
    assert.ok(usage.accountedDataBytes <= capacityBytes);
    assert.equal(usage.reservedStagingBytes, 0);
  } finally {
    if (writer.child.exitCode === null) {
      writer.child.kill('SIGKILL');
      await waitForExit(writer.child).catch(() => undefined);
    }
  }
});

test('SIGKILL reclaims unpublished staging without reading artifact contents and keeps committed segments', async (t) => {
  const root = await makeRoot('kill-recovery');
  t.after(async () => rm(root, { recursive: true, force: true }));

  const capacityBytes = 4 * SEGMENT_SIZE;
  const cache = await ArtifactCache.create({ dir: root, capacityBytes });

  const committedData = patternArtifact(2 * SEGMENT_SIZE, 51);
  const committedPut = await cache.putArtifact({ data: committedData });
  await cache.readRange(committedPut.fingerprint, 20_000, 4096);

  const writer = spawnSlowWriter(root, {
    capacityBytes,
    size: 2 * SEGMENT_SIZE,
    chunkSize: SEGMENT_SIZE,
    delayMs: 100,
  });

  try {
    await waitForFile(writer.readyFile);
    const writerPid = Number((await readFile(writer.readyFile, 'utf8')).trim());

    // Wait until the first 128 KiB staged segment has actually been written.
    const stagingFiles = async (): Promise<string[]> =>
      listFilesRecursive(path.join(root, 'staging'));
    const deadline = Date.now() + 10_000;
    let files = await stagingFiles();
    while (!files.some((file) => file.endsWith('.dat')) && Date.now() < deadline) {
      await delay(25);
      files = await stagingFiles();
    }
    assert.ok(files.some((file) => file.endsWith('.dat')), 'expected staged .dat data before kill');

    writer.child.kill('SIGKILL');
    const exit = await waitForExit(writer.child, 10_000);
    assert.equal(exit.code, null, `expected signal termination, got code ${exit.code}: ${writer.stderr()}`);
    assert.equal(exit.signal, 'SIGKILL');
    const stateAfterKill = await processState(writerPid);
    assert.ok(stateAfterKill === null);

    const reservationsBefore = await readdir(path.join(root, 'state', 'reservations'));
    assert.equal(reservationsBefore.length, 1);
    const stagingBefore = await listFilesRecursive(path.join(root, 'staging'));
    assert.ok(stagingBefore.some((file) => file.endsWith('.dat')));

    // A new process opening the same directory performs metadata-only recovery.
    const recoveredCache = await ArtifactCache.create({ dir: root, capacityBytes, recover: false });
    const report = await recoveredCache.recover();
    assert.equal(report.reclaimedUploads.length, 1);
    assert.ok(report.bytesReclaimed > 0);

    const reservationsAfter = await readdir(path.join(root, 'state', 'reservations')).catch(() => []);
    assert.equal(reservationsAfter.length, 0);
    const stagingAfter = await listFilesRecursive(path.join(root, 'staging'));
    assert.equal(stagingAfter.length, 0);

    const usage = await recoveredCache.usage();
    assert.equal(usage.committedDataBytes, 2 * SEGMENT_SIZE);
    assert.equal(usage.reservedStagingBytes, 0);

    const committedRange = await recoveredCache.readRange(
      committedPut.fingerprint,
      20_000,
      4096,
    );
    assert.deepEqual(committedRange, committedData.subarray(20_000, 24_096));

    const followUp = patternArtifact(10_000, 52);
    const followUpPut = await recoveredCache.putArtifact({ data: followUp });
    const followUpRange = await recoveredCache.readRange(followUpPut.fingerprint, 10, 100);
    assert.deepEqual(followUpRange, followUp.subarray(10, 110));
  } finally {
    if (writer.child.exitCode === null) {
      writer.child.kill('SIGKILL');
      await waitForExit(writer.child).catch(() => undefined);
    }
  }
});
