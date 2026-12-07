export type CacheErrorCode =
  | 'CACHE_MISS'
  | 'CACHE_CHECKSUM_FAILED'
  | 'CAPACITY_EXCEEDED'
  | 'FINGERPRINT_MISMATCH'
  | 'INVALID_RANGE'
  | 'INVALID_ARGUMENT'
  | 'CONFIG_MISMATCH'
  | 'CACHE_BUSY'
  | 'ABORTED'
  | 'IO_ERROR';

export interface CacheErrorDetails {
  [key: string]: unknown;
}

export class CacheError extends Error {
  readonly code: CacheErrorCode;
  readonly details?: CacheErrorDetails;

  constructor(code: CacheErrorCode, message: string, details?: CacheErrorDetails) {
    super(message);
    this.name = 'CacheError';
    this.code = code;
    if (details) this.details = details;
  }
}

export class CacheMissError extends CacheError {
  constructor(details: CacheErrorDetails = {}) {
    super(
      'CACHE_MISS',
      'The requested fingerprint/range is not present in the cache.',
      details,
    );
    this.name = 'CacheMissError';
  }
}

export class CacheChecksumError extends CacheError {
  constructor(details: CacheErrorDetails = {}) {
    super(
      'CACHE_CHECKSUM_FAILED',
      'The requested interval failed integrity verification; no bytes were returned.',
      details,
    );
    this.name = 'CacheChecksumError';
  }
}

export class CapacityExceededError extends CacheError {
  constructor(details: CacheErrorDetails) {
    super(
      'CAPACITY_EXCEEDED',
      'The cache capacity limit cannot be satisfied after reclaiming eligible segments.',
      details,
    );
    this.name = 'CapacityExceededError';
  }
}

export class FingerprintMismatchError extends CacheError {
  constructor(details: CacheErrorDetails) {
    super('FINGERPRINT_MISMATCH', 'The submitted artifact does not match its content fingerprint.', details);
    this.name = 'FingerprintMismatchError';
  }
}

export class InvalidRangeError extends CacheError {
  constructor(details: CacheErrorDetails) {
    super('INVALID_RANGE', 'The requested byte range is invalid or outside the artifact.', details);
    this.name = 'InvalidRangeError';
  }
}

export class InvalidArgumentError extends CacheError {
  constructor(message: string, details: CacheErrorDetails = {}) {
    super('INVALID_ARGUMENT', message, details);
    this.name = 'InvalidArgumentError';
  }
}

export class ConfigMismatchError extends CacheError {
  constructor(details: CacheErrorDetails) {
    super('CONFIG_MISMATCH', 'An existing cache directory was created with different configuration.', details);
    this.name = 'ConfigMismatchError';
  }
}

export class CacheBusyError extends CacheError {
  constructor(details: CacheErrorDetails = {}) {
    super('CACHE_BUSY', 'Could not acquire a cache lock before the timeout.', details);
    this.name = 'CacheBusyError';
  }
}

export class AbortedCacheError extends CacheError {
  constructor(details: CacheErrorDetails = {}) {
    super('ABORTED', 'The cache operation was aborted.', details);
    this.name = 'AbortedCacheError';
  }
}

export function isCacheError(value: unknown): value is CacheError {
  return value instanceof CacheError;
}
