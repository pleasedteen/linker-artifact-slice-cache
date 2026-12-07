import { mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { CachePaths } from './paths.ts';
import { segmentGeneration } from './access.ts';
import {
  directorySizeBytes,
  isProcessAlive,
  listDirectories,
  listFiles,
  readJsonFile,
  removePathIfExists,
} from './util.ts';
import type { AccessRecord, RecoveryReport, ReservationRecord, SegmentMeta } from './types.ts';

const HEX_FINGERPRINT = /^[a-f0-9]{64}$/;

/**
 * Reconcile filesystem state after process termination.
 *
 * This only inspects directory/metadata records and unlinks unreferenced
 * directories. It never reads artifact payload bytes. Active uploads owned by
 * live processes (including stopped processes) are preserved.
 */
export async function recoverUnderLock(paths: CachePaths): Promise<RecoveryReport> {
  const report: RecoveryReport = {
    reclaimedUploads: [],
    removedArtifactDirectories: [],
    removedOrphanStagingDirectories: [],
    removedOrphanSegmentMetadata: [],
    removedStaleAccessRecords: [],
    bytesReclaimed: 0,
  };

  await Promise.all([
    mkdir(paths.artifactsDir, { recursive: true }),
    mkdir(paths.stagingDir, { recursive: true }),
    mkdir(paths.reservationsDir, { recursive: true }),
    mkdir(paths.accessDir, { recursive: true }),
    mkdir(paths.locksDir, { recursive: true }),
  ]);

  // 1. Reclaim staging uploads whose reservation owner is no longer alive.
  const reservationFiles = await listFiles(paths.reservationsDir, '.json');
  const knownUploads = new Set<string>();
  for (const fileName of reservationFiles) {
    const uploadId = fileName.slice(0, -'.json'.length);
    knownUploads.add(uploadId);
    const reservation = await readJsonFile<ReservationRecord>(path.join(paths.reservationsDir, fileName));
    const owner = reservation?.owner;
    const alive = owner ? isProcessAlive(owner.pid, owner.startedAt ?? null) : false;

    if (!alive) {
      const stagingDir = paths.uploadDir(uploadId);
      const bytes = await directorySizeBytes(stagingDir);
      await removePathIfExists(stagingDir);
      await removePathIfExists(path.join(paths.reservationsDir, fileName));
      report.reclaimedUploads.push(uploadId);
      report.bytesReclaimed += bytes;
    }
  }

  // 2. Remove staging directories without a reservation (crash before record).
  for (const uploadId of await listDirectories(paths.stagingDir)) {
    if (knownUploads.has(uploadId)) continue;
    const stagingDir = paths.uploadDir(uploadId);
    const bytes = await directorySizeBytes(stagingDir);
    await rm(stagingDir, { recursive: true, force: true });
    report.removedOrphanStagingDirectories.push(uploadId);
    report.bytesReclaimed += bytes;
  }

  // 3. Remove incomplete artifact publications. A manifest is the visibility
  //    commit point; without it the whole artifact directory is unpublished.
  for (const fingerprint of await listDirectories(paths.artifactsDir)) {
    if (!HEX_FINGERPRINT.test(fingerprint)) continue;
    if (await readJsonFile(paths.manifestFile(fingerprint)) === null) {
      // readJsonFile returns null both for ENOENT and for invalid JSON? It throws
      // on parse errors. A corrupt manifest is therefore handled as an error by
      // callers rather than silently deleting committed data.
      const artifactDir = paths.artifactDir(fingerprint);
      const bytes = await directorySizeBytes(artifactDir);
      await rm(artifactDir, { recursive: true, force: true });
      report.removedArtifactDirectories.push(fingerprint);
      report.bytesReclaimed += bytes;
    }
  }

  // 4. Remove sidecar metadata left behind if eviction/crash removed .dat first.
  //    Also drop access records that belong to a previous segment instance
  //    (evicted and re-published with a new generation): a late old read's
  //    heat must not survive a directory reopen and mark the restored segment.
  for (const fingerprint of await listDirectories(paths.artifactsDir)) {
    if (!HEX_FINGERPRINT.test(fingerprint)) continue;
    const segmentDir = paths.segmentsDir(fingerprint);
    const metaFiles = await listFiles(segmentDir, '.meta.json');
    for (const metaFileName of metaFiles) {
      const seqText = metaFileName.match(/^(\d{6})\.meta\.json$/)?.[1];
      if (!seqText) continue;
      const seq = Number(seqText);
      const dataExists = await stat(paths.segmentDataFile(fingerprint, seq))
        .then(() => true)
        .catch(() => false);
      const metaPath = path.join(segmentDir, metaFileName);
      if (!dataExists) {
        await removePathIfExists(metaPath);
        await removePathIfExists(paths.accessFile(fingerprint, seq));
        report.removedOrphanSegmentMetadata.push(`${fingerprint}:${seq}`);
        continue;
      }

      const meta = await readJsonFile<SegmentMeta>(metaPath).catch(() => null);
      const accessPath = paths.accessFile(fingerprint, seq);
      const access = await readJsonFile<AccessRecord>(accessPath).catch(() => null);
      if (meta && access) {
        const currentGeneration = segmentGeneration(meta);
        const recordGeneration = access.generation ?? null;
        if (recordGeneration !== currentGeneration) {
          await removePathIfExists(accessPath);
          report.removedStaleAccessRecords.push(`${fingerprint}:${seq}`);
        }
      }
    }
  }

  return report;
}
