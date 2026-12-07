import { withLock } from './lock.ts';
import { delay, readJsonFile, writeJsonAtomic } from './util.ts';
import type { CachePaths } from './paths.ts';
import type {
  AccessRecord,
  AccessWriteHooks,
  SegmentMeta,
} from './types.ts';

/**
 * Stable identity of a segment instance. New publications mint a random
 * generation in {@link SegmentMeta.generation}; metas written by older builds
 * fall back to a content-derived legacy id so their existing heat still works.
 */
export function segmentGeneration(
  meta: Pick<SegmentMeta, 'generation' | 'sha256'>,
): string {
  return typeof meta.generation === 'string' && meta.generation.length > 0
    ? meta.generation
    : `legacy:${meta.sha256}`;
}

/**
 * Merge a successful-read observation into the persisted record.
 *
 * The rule is monotonic: a late write-back carrying an older success time can
 * never move `lastReadAt` backwards. The read count still advances once per
 * recorded successful read. Records for a different segment incarnation are
 * never merged (the caller fences on generation before reaching this point).
 */
export function mergeAccessRecord(
  previous: AccessRecord | null,
  update: {
    fingerprint: string;
    seq: number;
    generation: string;
    readAt: number;
  },
): AccessRecord {
  const sameInstance =
    previous !== null &&
    previous.fingerprint === update.fingerprint &&
    previous.seq === update.seq &&
    (previous.generation ?? null) === update.generation;

  const previousTime =
    sameInstance && Number.isFinite(previous.lastReadAt) ? previous.lastReadAt : null;
  const lastReadAt = previousTime === null ? update.readAt : Math.max(previousTime, update.readAt);
  const readCount = sameInstance
    ? (Number.isSafeInteger(previous.readCount) ? previous.readCount : 0) + 1
    : 1;

  return {
    version: 2,
    fingerprint: update.fingerprint,
    seq: update.seq,
    generation: update.generation,
    lastReadAt,
    lastReadIso: new Date(lastReadAt).toISOString(),
    readCount,
  };
}

export interface AccessUpdate {
  fingerprint: string;
  seq: number;
  /** Generation of the segment meta instance the read actually verified. */
  generation: string;
  /** Epoch ms at which the read completed verification successfully. */
  readAt: number;
}

export interface AccessBatchResult {
  /** Records persisted (or already current) for this batch. */
  written: Array<{
    fingerprint: string;
    seq: number;
    lastReadAt: number;
    readCount: number;
  }>;
  /** Updates discarded because the on-disk segment is a newer instance. */
  stale: Array<{
    fingerprint: string;
    seq: number;
    generation: string;
    currentGeneration: string | null;
    reason: string;
  }>;
  /** Per-record persistence failures; earlier records of the batch may be durable. */
  errors: Array<{ fingerprint: string; seq: number; error: unknown }>;
}

/**
 * Persist the heat changes of one successful read as a single synchronized
 * batch.
 *
 * Synchronization model:
 *
 * - The cross-process `access` mutex is held for the whole batch, so reclaim
 *   (`evictSegmentsForBytes`) — which scans and deletes under the same lock —
 *   observes either the complete previous heat state or the complete new
 *   batch, never a half-updated cross-segment read.
 * - Every update is generation-fenced against the segment meta currently on
 *   disk: a read that verified an earlier incarnation (for example before the
 *   segment was reclaimed and re-published) is discarded instead of heating
 *   the restored segment.
 * - The read-modify-write merge is monotonic, so out-of-order completion of
 *   concurrent write-backs cannot regress `lastReadAt`.
 *
 * Record-write failures are collected per record (atomic rename keeps the
 * previous record intact) and reported through `hooks.onWriteError`; they do
 * not invalidate the already-verified bytes of the read.
 */
export async function commitAccessBatch(
  paths: CachePaths,
  updates: AccessUpdate[],
  hooks: AccessWriteHooks = {},
): Promise<AccessBatchResult> {
  const result: AccessBatchResult = { written: [], stale: [], errors: [] };
  if (updates.length === 0) return result;

  await withLock(
    paths,
    'access',
    async () => {
      for (let index = 0; index < updates.length; index += 1) {
        const update = updates[index];
        const context = {
          ...update,
          index: index + 1,
          count: updates.length,
        };

        try {
          const meta = await readJsonFile<SegmentMeta>(
            paths.segmentMetaFile(update.fingerprint, update.seq),
          );
          const currentGeneration = meta ? segmentGeneration(meta) : null;
          if (currentGeneration !== update.generation) {
            const reason = meta ? 'generation-changed' : 'segment-missing';
            result.stale.push({
              fingerprint: update.fingerprint,
              seq: update.seq,
              generation: update.generation,
              currentGeneration,
              reason,
            });
            hooks.onStaleGeneration?.({ ...context, currentGeneration, reason });
            continue;
          }

          const accessFile = paths.accessFile(update.fingerprint, update.seq);
          const previous = await readJsonFile<AccessRecord>(accessFile);
          const record = mergeAccessRecord(previous, update);

          if (hooks.delayMs && hooks.delayMs > 0) {
            await delay(hooks.delayMs);
          }
          const hookOutcome = await hooks.beforeWrite?.(context);
          if (hookOutcome instanceof Error) throw hookOutcome;

          await writeJsonAtomic(accessFile, record);
          result.written.push({
            fingerprint: update.fingerprint,
            seq: update.seq,
            lastReadAt: record.lastReadAt,
            readCount: record.readCount,
          });
        } catch (error) {
          result.errors.push({ fingerprint: update.fingerprint, seq: update.seq, error });
          hooks.onWriteError?.({ ...context, error });
        }
      }
    },
    { pollMs: 5, timeoutMs: 20_000 },
  );

  return result;
}
