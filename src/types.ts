export const SEGMENT_SIZE = 128 * 1024; // 128 KiB: the independently reclaimable unit.
export const PAGE_SIZE = 4 * 1024; // 4 KiB integrity/read page.
export const SMALL_RANGE_LIMIT = 4 * 1024;
export const SMALL_READ_BUDGET = 128 * 1024;
export const DEFAULT_CAPACITY_BYTES = 64 * 1024 * 1024;
export const FINGERPRINT_RE = /^[a-f0-9]{64}$/;

export interface CacheConfig {
  version: 1;
  capacityBytes: number;
  segmentSize: number;
  pageSize: number;
}

export interface LockOwner {
  pid: number;
  token: string;
  startedAt: number | null;
  createdAt: string;
}

export interface ReservationRecord {
  id: string;
  bytes: number;
  createdAt: string;
  owner: LockOwner;
  status: 'writing' | 'committing';
}

export interface SegmentMeta {
  version: 1;
  fingerprint: string;
  seq: number;
  offset: number;
  length: number;
  sha256: string;
  pagesRoot: string;
  pages: string[];
  /**
   * Unique identity of this committed segment instance. Every publication (and
   * every re-publication after eviction) mints a new generation, so a late
   * access write-back from an older instance can never heat a restored segment.
   */
  generation: string;
  createdAt: string;
}

export interface ManifestSegment {
  seq: number;
  offset: number;
  length: number;
  dataFile: string;
  metaFile: string;
  sha256: string;
  pagesRoot: string;
  pageCount: number;
}

export interface Manifest {
  version: 1;
  fingerprint: string;
  algorithm: 'sha256';
  size: number;
  segmentSize: number;
  pageSize: number;
  createdAt: string;
  segments: ManifestSegment[];
}

export interface AccessRecord {
  /**
   * Version 2 records are generation-fenced and merged monotonically.
   * Version 1 records (written by older builds) are still readable and are
   * treated as heat for a legacy segment instance that has no generation.
   */
  version: 1 | 2;
  fingerprint: string;
  seq: number;
  /** Segment instance generation this heat belongs to. */
  generation?: string;
  /** Epoch milliseconds of the newest successful read recorded for this instance. */
  lastReadAt: number;
  lastReadIso: string;
  readCount: number;
}

/** Context passed to access write-back instrumentation/fault hooks. */
export interface AccessWriteContext {
  fingerprint: string;
  seq: number;
  generation: string;
  readAt: number;
  /** 1-based position of this record within the read's batch. */
  index: number;
  count: number;
}

export interface AccessWriteErrorContext extends AccessWriteContext {
  error: unknown;
}

/**
 * Optional hooks for the access-record write-back path. They exist to make
 * interleaved write-backs and record-write failures reproducible in tests;
 * production callers never need them.
 */
export interface AccessWriteHooks {
  /** Extra delay (ms) before persisting each record, widening race windows. */
  delayMs?: number;
  /**
   * Invoked immediately before a record is atomically written. Return a value
   * (or throw) to fail that record's write with the returned/raised error.
   */
  beforeWrite?: (
    context: AccessWriteContext,
  ) => void | Error | Promise<void | Error>;
  /** Invoked after a record failed to persist (including injected faults). */
  onWriteError?: (context: AccessWriteErrorContext) => void;
  /** Invoked when a batch update is discarded because its generation is stale. */
  onStaleGeneration?: (
    context: AccessWriteContext & { currentGeneration: string | null; reason: string },
  ) => void;
}

export interface PutArtifactResult {
  fingerprint: string;
  size: number;
  segmentCount: number;
  reused: boolean;
  restoredSegments: number;
  uploadId: string;
}

export interface ReadMeter {
  artifactBytesRead: number;
  pageReads: number;
  segmentReads: number;
}

export interface ReadRangeOptions {
  signal?: AbortSignal;
  meter?: ReadMeter;
  /** Instrumentation/fault injection for successful-read heat write-backs. */
  accessHooks?: AccessWriteHooks;
}

export interface CacheUsage {
  capacityBytes: number;
  committedDataBytes: number;
  reservedStagingBytes: number;
  accountedDataBytes: number;
  freeBytes: number;
  artifactCount: number;
  segmentCount: number;
  stagingUploadCount: number;
}

export interface RecoveryReport {
  reclaimedUploads: string[];
  removedArtifactDirectories: string[];
  removedOrphanStagingDirectories: string[];
  removedOrphanSegmentMetadata: string[];
  /** Access records discarded because their segment generation is stale. */
  removedStaleAccessRecords: string[];
  bytesReclaimed: number;
}

export interface EvictedSegmentInfo {
  fingerprint: string;
  seq: number;
  bytes: number;
  lastReadAt: number | null;
  reason: 'never-read' | 'oldest-read';
}

export interface EvictionReport {
  evicted: EvictedSegmentInfo[];
  freedBytes: number;
  requestedBytes: number;
}
