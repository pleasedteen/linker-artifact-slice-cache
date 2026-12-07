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
  version: 1;
  fingerprint: string;
  seq: number;
  lastReadAt: number;
  lastReadIso: string;
  readCount: number;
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
