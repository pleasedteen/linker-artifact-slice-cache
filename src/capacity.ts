import { rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { CachePaths } from './paths.ts';
import {
  listDirectories,
  listFiles,
  readJsonFile,
} from './util.ts';
import { CapacityExceededError } from './errors.ts';
import type {
  AccessRecord,
  CacheUsage,
  EvictionReport,
  EvictedSegmentInfo,
  Manifest,
} from './types.ts';

const HEX_FINGERPRINT = /^[a-f0-9]{64}$/;

export async function measureUsage(paths: CachePaths, capacityBytes: number): Promise<CacheUsage> {
  let committedDataBytes = 0;
  let segmentCount = 0;
  let artifactCount = 0;

  for (const fingerprint of await listDirectories(paths.artifactsDir)) {
    if (!HEX_FINGERPRINT.test(fingerprint)) continue;
    artifactCount += 1;
    const segmentDir = paths.segmentsDir(fingerprint);
    for (const dataFileName of await listFiles(segmentDir, '.dat')) {
      try {
        const info = await stat(path.join(segmentDir, dataFileName));
        committedDataBytes += info.size;
        segmentCount += 1;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }

  let reservedStagingBytes = 0;
  let stagingUploadCount = 0;
  for (const reservationFile of await listFiles(paths.reservationsDir, '.json')) {
    const reservation = await readJsonFile<{ bytes?: number }>(path.join(paths.reservationsDir, reservationFile));
    const reservedBytes = reservation?.bytes;
    if (typeof reservedBytes === 'number' && Number.isSafeInteger(reservedBytes) && reservedBytes >= 0) {
      reservedStagingBytes += reservedBytes;
      stagingUploadCount += 1;
    }
  }

  const accountedDataBytes = committedDataBytes + reservedStagingBytes;
  return {
    capacityBytes,
    committedDataBytes,
    reservedStagingBytes,
    accountedDataBytes,
    freeBytes: Math.max(0, capacityBytes - accountedDataBytes),
    artifactCount,
    segmentCount,
    stagingUploadCount,
  };
}

export interface SegmentCandidate extends EvictedSegmentInfo {
  dataPath: string;
  metaPath: string;
  accessPath: string;
}

function compareCandidates(a: SegmentCandidate, b: SegmentCandidate): number {
  const aNever = a.lastReadAt === null;
  const bNever = b.lastReadAt === null;
  if (aNever !== bNever) return aNever ? -1 : 1;
  if (!aNever && !bNever && a.lastReadAt !== b.lastReadAt) {
    return (a.lastReadAt as number) - (b.lastReadAt as number);
  }
  return (
    a.fingerprint.localeCompare(b.fingerprint) ||
    a.seq - b.seq
  );
}

export async function listReclaimableSegments(paths: CachePaths): Promise<SegmentCandidate[]> {
  const candidates: SegmentCandidate[] = [];
  for (const fingerprint of await listDirectories(paths.artifactsDir)) {
    if (!HEX_FINGERPRINT.test(fingerprint)) continue;
    const manifest = await readJsonFile<Manifest>(paths.manifestFile(fingerprint));
    if (!manifest) continue;

    for (const segment of manifest.segments) {
      const dataPath = paths.segmentDataFile(fingerprint, segment.seq);
      const info = await stat(dataPath).catch(() => null);
      if (!info) continue;

      const access = await readJsonFile<AccessRecord>(paths.accessFile(fingerprint, segment.seq)).catch(
        () => null,
      );
      const lastReadAt = access && Number.isFinite(access.lastReadAt) ? access.lastReadAt : null;
      candidates.push({
        fingerprint,
        seq: segment.seq,
        bytes: info.size,
        lastReadAt,
        reason: lastReadAt === null ? 'never-read' : 'oldest-read',
        dataPath,
        metaPath: paths.segmentMetaFile(fingerprint, segment.seq),
        accessPath: paths.accessFile(fingerprint, segment.seq),
      });
    }
  }
  candidates.sort(compareCandidates);
  return candidates;
}

export async function evictSegmentsForBytes(
  paths: CachePaths,
  requestedBytes: number,
): Promise<EvictionReport> {
  const report: EvictionReport = {
    evicted: [],
    freedBytes: 0,
    requestedBytes: Math.max(0, requestedBytes),
  };
  if (requestedBytes <= 0) return report;

  const candidates = await listReclaimableSegments(paths);
  for (const candidate of candidates) {
    if (report.freedBytes >= requestedBytes) break;
    await rm(candidate.dataPath, { force: true });
    await rm(candidate.metaPath, { force: true });
    await rm(candidate.accessPath, { force: true });
    report.evicted.push({
      fingerprint: candidate.fingerprint,
      seq: candidate.seq,
      bytes: candidate.bytes,
      lastReadAt: candidate.lastReadAt,
      reason: candidate.reason,
    });
    report.freedBytes += candidate.bytes;
  }
  return report;
}

export async function reserveSpaceUnderLock(
  paths: CachePaths,
  capacityBytes: number,
  incomingBytes: number,
): Promise<EvictionReport> {
  const usage = await measureUsage(paths, capacityBytes);
  const deficit = usage.accountedDataBytes + incomingBytes - capacityBytes;
  if (deficit <= 0) {
    return { evicted: [], freedBytes: 0, requestedBytes: 0 };
  }

  const eviction = await evictSegmentsForBytes(paths, deficit);
  if (eviction.freedBytes < deficit) {
    throw new CapacityExceededError({
      capacityBytes,
      incomingBytes,
      usage: {
        committedDataBytes: usage.committedDataBytes,
        reservedStagingBytes: usage.reservedStagingBytes,
        accountedDataBytes: usage.accountedDataBytes,
      },
      deficitBytes: deficit,
      evictedSegments: eviction.evicted,
      freedBytes: eviction.freedBytes,
    });
  }
  return eviction;
}
