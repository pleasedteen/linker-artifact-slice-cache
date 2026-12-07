import { mkdir, open, readFile, rm, rename } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { CachePaths } from './paths.ts';
import { withLock } from './lock.ts';
import { recoverUnderLock } from './recovery.ts';
import {
  evictSegmentsForBytes,
  listReclaimableSegments,
  measureUsage,
  reserveSpaceUnderLock,
} from './capacity.ts';
import { resolveSource, writeStagedArtifact, type ResolvedSource } from './upload.ts';
import {
  commitAccessBatch,
  segmentGeneration,
  type AccessUpdate,
} from './access.ts';
import {
  assertFingerprint,
  assertNonNegativeInteger,
  constantTimeHexEqual,
  currentOwner,
  exists,
  randomId,
  readJsonFile,
  sha256Hex,
  writeJsonAtomic,
} from './util.ts';
import {
  AbortedCacheError,
  CacheChecksumError,
  CacheError,
  ConfigMismatchError,
  FingerprintMismatchError,
  InvalidRangeError,
  CacheMissError,
} from './errors.ts';
import {
  DEFAULT_CAPACITY_BYTES,
  PAGE_SIZE,
  SEGMENT_SIZE,
  type CacheConfig,
  type CacheUsage,
  type EvictionReport,
  type Manifest,
  type PutArtifactResult,
  type ReadRangeOptions,
  type RecoveryReport,
  type ReservationRecord,
  type SegmentMeta,
} from './types.ts';

export interface CreateCacheOptions {
  dir: string;
  capacityBytes?: number;
  /** Run crash recovery during construction. Defaults to true. */
  recover?: boolean;
}

export interface PutArtifactInput {
  /** Path to the complete artifact on disk. */
  sourcePath?: string;
  /** Complete artifact bytes, usually for tests. */
  data?: Buffer | Uint8Array;
  /** Complete artifact as a stream. A known `size` is required. */
  stream?: AsyncIterable<Buffer | Uint8Array>;
  size?: number;
  /** Expected SHA-256 fingerprint. If omitted it is computed while writing. */
  fingerprint?: string;
  signal?: AbortSignal;
  /** Override the random staging upload id (tests and crash fixtures). */
  uploadId?: string;
}

interface CommitInput {
  uploadId: string;
  fingerprint: string;
  size: number;
  segments: SegmentMeta[];
}

interface PageCoverage {
  globalPage: number;
  localPage: number;
  pageStart: number;
  readLength: number;
}

interface SegmentCoverage {
  seq: number;
  segment: Manifest['segments'][number];
  meta: SegmentMeta;
  handle: FileHandle;
  pages: PageCoverage[];
}

export class ArtifactCache {
  readonly paths: CachePaths;
  readonly config: CacheConfig;

  private constructor(paths: CachePaths, config: CacheConfig) {
    this.paths = paths;
    this.config = config;
  }

  static async create(options: CreateCacheOptions): Promise<ArtifactCache> {
    if (!options?.dir) {
      throw new CacheError('INVALID_ARGUMENT', 'Cache directory is required.');
    }
    const paths = new CachePaths(options.dir);
    await mkdir(paths.root, { recursive: true });
    await mkdir(paths.configFile.slice(0, paths.configFile.lastIndexOf('/')), { recursive: true });

    const existing = await readJsonFile<CacheConfig>(paths.configFile);
    const capacityBytes = options.capacityBytes ?? existing?.capacityBytes ?? DEFAULT_CAPACITY_BYTES;
    if (!Number.isSafeInteger(capacityBytes) || capacityBytes <= 0) {
      throw new CacheError('INVALID_ARGUMENT', 'capacityBytes must be a positive safe integer.', {
        capacityBytes,
      });
    }

    let config: CacheConfig;
    if (existing) {
      if (
        existing.version !== 1 ||
        existing.capacityBytes !== capacityBytes ||
        existing.segmentSize !== SEGMENT_SIZE ||
        existing.pageSize !== PAGE_SIZE
      ) {
        throw new ConfigMismatchError({
          existing,
          requested: {
            version: 1,
            capacityBytes,
            segmentSize: SEGMENT_SIZE,
            pageSize: PAGE_SIZE,
          },
          cacheDir: paths.root,
        });
      }
      config = existing;
    } else {
      config = {
        version: 1,
        capacityBytes,
        segmentSize: SEGMENT_SIZE,
        pageSize: PAGE_SIZE,
      };
      await writeJsonAtomic(paths.configFile, config);
    }

    const cache = new ArtifactCache(paths, config);
    if (options.recover !== false) {
      await cache.recover();
    }
    return cache;
  }

  get root(): string {
    return this.paths.root;
  }

  async recover(): Promise<RecoveryReport> {
    return withLock(this.paths, 'capacity', () => recoverUnderLock(this.paths));
  }

  async usage(): Promise<CacheUsage> {
    return measureUsage(this.paths, this.config.capacityBytes);
  }

  async listReclaimableSegments() {
    return listReclaimableSegments(this.paths);
  }

  async evict(bytes: number): Promise<EvictionReport> {
    assertNonNegativeInteger(bytes, 'bytes');
    return withLock(this.paths, 'capacity', () => evictSegmentsForBytes(this.paths, bytes));
  }

  async putArtifact(input: PutArtifactInput): Promise<PutArtifactResult> {
    if (!input) throw new CacheError('INVALID_ARGUMENT', 'putArtifact input is required.');
    if (input.fingerprint) assertFingerprint(input.fingerprint);
    if (input.signal?.aborted) throw new AbortedCacheError();

    const source: ResolvedSource = await resolveSource(input);
    const uploadId = input.uploadId ?? `up-${process.pid}-${randomId()}`;
    const owner = currentOwner();
    const reservation: ReservationRecord = {
      id: uploadId,
      bytes: source.size,
      createdAt: new Date().toISOString(),
      owner,
      status: 'writing',
    };

    await withLock(this.paths, 'capacity', async () => {
      await recoverUnderLock(this.paths);
      await reserveSpaceUnderLock(this.paths, this.config.capacityBytes, source.size);
      await writeJsonAtomic(this.paths.reservationFile(uploadId), reservation);
      await mkdir(this.paths.uploadDir(uploadId), { recursive: true });
      await writeJsonAtomic(this.paths.uploadOwnerFile(uploadId), owner);
    });

    let staged;
    try {
      staged = await writeStagedArtifact(this.paths, uploadId, source, input.signal);
    } catch (error) {
      await this.discardUpload(uploadId);
      throw error;
    }

    if (input.fingerprint && !constantTimeHexEqual(input.fingerprint, staged.fingerprint)) {
      await this.discardUpload(uploadId);
      throw new FingerprintMismatchError({
        expectedFingerprint: input.fingerprint,
        actualFingerprint: staged.fingerprint,
        size: source.size,
      });
    }

    const fingerprint = input.fingerprint ?? staged.fingerprint;
    const committed = await this.commitUpload({
      uploadId,
      fingerprint,
      size: source.size,
      segments: staged.segments,
    });

    return { ...committed, uploadId };
  }

  async loadManifest(fingerprint: string): Promise<Manifest> {
    assertFingerprint(fingerprint);
    let raw: string;
    try {
      raw = await readFile(this.paths.manifestFile(fingerprint), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new CacheMissError({ fingerprint, reason: 'manifest-not-found' });
      }
      throw error;
    }

    let manifest: Manifest;
    try {
      manifest = JSON.parse(raw) as Manifest;
    } catch (error) {
      throw new CacheChecksumError({
        fingerprint,
        reason: 'manifest-json-invalid',
        message: (error as Error).message,
      });
    }

    if (manifest.version !== 1 || manifest.fingerprint !== fingerprint) {
      throw new CacheChecksumError({ fingerprint, reason: 'manifest-fingerprint-mismatch' });
    }
    if (manifest.segmentSize !== this.config.segmentSize || manifest.pageSize !== this.config.pageSize) {
      throw new ConfigMismatchError({
        fingerprint,
        manifestSegmentSize: manifest.segmentSize,
        manifestPageSize: manifest.pageSize,
        config: this.config,
      });
    }
    return manifest;
  }

  /**
   * Read an exact byte interval. Every covered 4 KiB page is checksummed before
   * the assembled buffer is returned. A failure throws and the caller receives
   * no bytes. For ranges <= 4 KiB, only the intersecting aligned pages are
   * read from segment data (at most two pages / 8 KiB in the worst case).
   */
  async readRange(
    fingerprint: string,
    offset: number,
    length: number,
    options: ReadRangeOptions = {},
  ): Promise<Buffer> {
    assertFingerprint(fingerprint);
    assertNonNegativeInteger(offset, 'offset');
    assertNonNegativeInteger(length, 'length');
    if (length === 0) return Buffer.alloc(0);

    const manifest = await this.loadManifest(fingerprint);
    if (offset + length > manifest.size) {
      throw new InvalidRangeError({
        fingerprint,
        offset,
        length,
        artifactSize: manifest.size,
      });
    }
    if (options.signal?.aborted) throw new AbortedCacheError();

    const firstPage = Math.floor(offset / this.config.pageSize);
    const lastPage = Math.floor((offset + length - 1) / this.config.pageSize);
    const groups = new Map<number, SegmentCoverage>();

    for (let globalPage = firstPage; globalPage <= lastPage; globalPage += 1) {
      const pageStart = globalPage * this.config.pageSize;
      const seq = Math.floor(pageStart / this.config.segmentSize);
      const segment = manifest.segments[seq];
      if (!segment || segment.seq !== seq || segment.offset !== seq * this.config.segmentSize) {
        throw new CacheMissError({
          fingerprint,
          offset,
          length,
          segmentSeq: seq,
          reason: 'segment-record-missing',
        });
      }

      const localPage = Math.floor((pageStart - segment.offset) / this.config.pageSize);
      const pageLength = Math.min(this.config.pageSize, manifest.size - pageStart);
      const segmentPageLength = Math.min(
        this.config.pageSize,
        segment.length - localPage * this.config.pageSize,
      );
      if (localPage >= segment.pageCount || pageLength !== segmentPageLength) {
        throw new CacheMissError({
          fingerprint,
          segmentSeq: seq,
          localPage,
          reason: 'page-record-missing',
        });
      }

      let group = groups.get(seq);
      if (!group) {
        group = { seq, segment, meta: null as unknown as SegmentMeta, handle: null as unknown as FileHandle, pages: [] };
        groups.set(seq, group);
      }
      group.pages.push({ globalPage, localPage, pageStart, readLength: segmentPageLength });
    }

    const covers = [...groups.values()];
    const handles: FileHandle[] = [];
    const meter = options.meter ?? { artifactBytesRead: 0, pageReads: 0, segmentReads: 0 };

    try {
      for (const cover of covers) {
        const metaPath = this.paths.segmentMetaFile(fingerprint, cover.seq);
        const meta = await readJsonFile<SegmentMeta>(metaPath);
        if (!meta) {
          throw new CacheMissError({ fingerprint, segmentSeq: cover.seq, reason: 'segment-meta-missing' });
        }
        if (
          meta.version !== 1 ||
          meta.fingerprint !== fingerprint ||
          meta.seq !== cover.seq ||
          meta.length !== cover.segment.length ||
          meta.sha256 !== cover.segment.sha256 ||
          meta.pagesRoot !== cover.segment.pagesRoot ||
          meta.pages.length !== cover.segment.pageCount
        ) {
          throw new CacheChecksumError({
            fingerprint,
            segmentSeq: cover.seq,
            reason: 'segment-metadata-anchor-mismatch',
          });
        }

        const pagesRoot = constantTimeHexEqual(
          sha256Hex(Buffer.concat(meta.pages.map((page) => Buffer.from(page, 'hex')))),
          meta.pagesRoot,
        );
        if (!pagesRoot) {
          throw new CacheChecksumError({ fingerprint, segmentSeq: cover.seq, reason: 'pages-root-mismatch' });
        }

        let handle: FileHandle;
        try {
          handle = await open(this.paths.segmentDataFile(fingerprint, cover.seq), 'r');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            throw new CacheMissError({ fingerprint, segmentSeq: cover.seq, reason: 'segment-data-evicted-or-missing' });
          }
          throw error;
        }
        handles.push(handle);
        cover.meta = meta;
        cover.handle = handle;
        meter.segmentReads += 1;
      }

      const output = Buffer.alloc(length);
      for (const cover of covers) {
        for (const page of cover.pages) {
          if (options.signal?.aborted) throw new AbortedCacheError();
          const pageBuffer = Buffer.alloc(page.readLength);
          const readResult = await cover.handle.read(
            pageBuffer,
            0,
            page.readLength,
            page.localPage * this.config.pageSize,
          );
          if (readResult.bytesRead !== page.readLength) {
            throw new CacheChecksumError({
              fingerprint,
              offset,
              length,
              segmentSeq: cover.seq,
              page: page.globalPage,
              reason: 'short-read',
              expectedBytes: page.readLength,
              actualBytes: readResult.bytesRead,
            });
          }

          meter.artifactBytesRead += readResult.bytesRead;
          meter.pageReads += 1;
          const actualPageHash = sha256Hex(pageBuffer);
          const expectedPageHash = cover.meta.pages[page.localPage];
          if (!constantTimeHexEqual(actualPageHash, expectedPageHash)) {
            throw new CacheChecksumError({
              fingerprint,
              offset,
              length,
              segmentSeq: cover.seq,
              page: page.globalPage,
              localPage: page.localPage,
              reason: 'page-checksum-mismatch',
            });
          }

          const copyStart = Math.max(offset, page.pageStart);
          const copyEnd = Math.min(offset + length, page.pageStart + page.readLength);
          pageBuffer.copy(
            output,
            copyStart - offset,
            copyStart - page.pageStart,
            copyEnd - page.pageStart,
          );
        }
      }

      // Heat is recorded only after every covered page has verified and the
      // exact output buffer is assembled. The whole cross-segment batch is
      // committed together under the access lock (see access.ts), so a failed
      // verification above never touches any segment's heat.
      const readAt = Date.now();
      await this.recordReadHeat(
        fingerprint,
        covers,
        readAt,
        options.accessHooks,
      );
      return output;
    } finally {
      await Promise.all(
        handles.map((handle) => handle.close().catch(() => undefined)),
      );
    }
  }

  /**
   * Write the successful-read heat for every segment covered by one read as a
   * single generation-fenced, monotonic batch. Bookkeeping failures are
   * reported through the hooks (and collected by the batch writer) but never
   * revoke the bytes that were already verified and returned.
   */
  private async recordReadHeat(
    fingerprint: string,
    covers: SegmentCoverage[],
    readAt: number,
    hooks?: ReadRangeOptions['accessHooks'],
  ): Promise<void> {
    const updates: AccessUpdate[] = covers.map((cover) => ({
      fingerprint,
      seq: cover.seq,
      generation: segmentGeneration(cover.meta),
      readAt,
    }));
    try {
      await commitAccessBatch(this.paths, updates, hooks);
    } catch (error) {
      hooks?.onWriteError?.({
        fingerprint,
        seq: -1,
        generation: '',
        readAt,
        index: 0,
        count: updates.length,
        error,
      });
    }
  }

  private async commitUpload(input: CommitInput): Promise<Omit<PutArtifactResult, 'uploadId'>> {
    const { uploadId, fingerprint, size, segments } = input;
    return withLock(this.paths, 'capacity', async () => {
      await recoverUnderLock(this.paths);

      const manifestPath = this.paths.manifestFile(fingerprint);
      const existingManifest = await readJsonFile<Manifest>(manifestPath);
      if (existingManifest) {
        if (
          existingManifest.fingerprint !== fingerprint ||
          existingManifest.size !== size ||
          existingManifest.segmentSize !== this.config.segmentSize ||
          existingManifest.pageSize !== this.config.pageSize
        ) {
          throw new CacheError('CONFIG_MISMATCH', 'Existing manifest conflicts with the submitted artifact.', {
            fingerprint,
            existing: {
              size: existingManifest.size,
              segmentSize: existingManifest.segmentSize,
              pageSize: existingManifest.pageSize,
            },
            submitted: { size, segmentSize: this.config.segmentSize, pageSize: this.config.pageSize },
          });
        }
      }

      const segmentsDir = this.paths.segmentsDir(fingerprint);
      await mkdir(segmentsDir, { recursive: true });
      let restoredSegments = 0;

      for (const meta of segments) {
        const dataDestination = this.paths.segmentDataFile(fingerprint, meta.seq);
        const metaDestination = this.paths.segmentMetaFile(fingerprint, meta.seq);
        const wasComplete = (await exists(dataDestination)) && (await exists(metaDestination));

        await rename(this.paths.stagedDataFile(uploadId, meta.seq), dataDestination);
        await rename(this.paths.stagedMetaFile(uploadId, meta.seq), metaDestination);

        if (existingManifest && !wasComplete) restoredSegments += 1;
      }

      if (!existingManifest) {
        const manifest: Manifest = {
          version: 1,
          fingerprint,
          algorithm: 'sha256',
          size,
          segmentSize: this.config.segmentSize,
          pageSize: this.config.pageSize,
          createdAt: new Date().toISOString(),
          segments: segments.map((meta) => ({
            seq: meta.seq,
            offset: meta.offset,
            length: meta.length,
            dataFile: `segments/${String(meta.seq).padStart(6, '0')}.dat`,
            metaFile: `segments/${String(meta.seq).padStart(6, '0')}.meta.json`,
            sha256: meta.sha256,
            pagesRoot: meta.pagesRoot,
            pageCount: meta.pages.length,
          })),
        };
        // Atomic rename of manifest.json is the cross-process visibility point.
        await writeJsonAtomic(manifestPath, manifest);
      }

      await rm(this.paths.uploadDir(uploadId), { recursive: true, force: true });
      await rm(this.paths.reservationFile(uploadId), { force: true });

      return {
        fingerprint,
        size,
        segmentCount: segments.length,
        reused: Boolean(existingManifest),
        restoredSegments,
      };
    });
  }

  private async discardUpload(uploadId: string): Promise<void> {
    await rm(this.paths.uploadDir(uploadId), { recursive: true, force: true }).catch(() => undefined);
    await rm(this.paths.reservationFile(uploadId), { force: true }).catch(() => undefined);
  }
}
