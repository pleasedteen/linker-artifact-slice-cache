import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { createReadStream } from 'node:fs';
import { CachePaths } from './paths.ts';
import {
  randomId,
  sha256Hex,
  writeJsonAtomic,
} from './util.ts';
import {
  PAGE_SIZE,
  SEGMENT_SIZE,
  type SegmentMeta,
} from './types.ts';
import { AbortedCacheError, CacheError } from './errors.ts';

export interface ResolvedSource {
  size: number;
  chunks: AsyncIterable<Buffer>;
}

export interface StagedArtifact {
  fingerprint: string;
  size: number;
  segments: SegmentMeta[];
}

export async function resolveSource(input: {
  sourcePath?: string;
  data?: Buffer | Uint8Array;
  stream?: AsyncIterable<Buffer | Uint8Array>;
  size?: number;
  signal?: AbortSignal;
}): Promise<ResolvedSource> {
  if (input.sourcePath) {
    const { stat } = await import('node:fs/promises');
    const info = await stat(input.sourcePath);
    if (!info.isFile()) {
      throw new CacheError('INVALID_ARGUMENT', `Source is not a regular file: ${input.sourcePath}`);
    }
    const stream: Readable = createReadStream(input.sourcePath, {
      highWaterMark: 64 * 1024,
      signal: input.signal,
    });
    return { size: info.size, chunks: stream as AsyncIterable<Buffer> };
  }

  if (input.data !== undefined) {
    const data = Buffer.isBuffer(input.data) ? input.data : Buffer.from(input.data);
    return {
      size: data.length,
      chunks: {
        async *[Symbol.asyncIterator]() {
          yield data;
        },
      },
    };
  }

  if (input.stream) {
    const streamSize = input.size;
    if (typeof streamSize !== 'number' || !Number.isSafeInteger(streamSize) || streamSize < 0) {
      throw new CacheError(
        'INVALID_ARGUMENT',
        'A streaming source must provide a known non-negative size for capacity accounting.',
      );
    }
    const sourceStream = input.stream;
    return {
      size: streamSize,
      chunks: {
        async *[Symbol.asyncIterator]() {
          for await (const chunk of sourceStream) {
            yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          }
        },
      },
    };
  }

  throw new CacheError('INVALID_ARGUMENT', 'putArtifact requires sourcePath, data, or stream.');
}

/**
 * Stream a complete artifact into fixed-size segment files. Only one 128 KiB
 * segment is assembled in memory at a time. Page checksums are calculated for
 * 4 KiB pages so small ranges only need the pages they intersect.
 */
export async function writeStagedArtifact(
  paths: CachePaths,
  uploadId: string,
  source: ResolvedSource,
  signal?: AbortSignal,
): Promise<StagedArtifact> {
  const wholeHash = createHash('sha256');
  const segments: SegmentMeta[] = [];
  let totalBytes = 0;

  let segmentParts: Buffer[] = [];
  let segmentLength = 0;

  const finishSegment = async (): Promise<void> => {
    const seq = segments.length;
    const data = Buffer.concat(segmentParts, segmentLength);
    const segmentSha = sha256Hex(data);
    const pages: string[] = [];
    for (let start = 0; start < data.length; start += PAGE_SIZE) {
      pages.push(sha256Hex(data.subarray(start, Math.min(start + PAGE_SIZE, data.length))));
    }
    const pagesRoot = sha256Hex(Buffer.concat(pages.map((page) => Buffer.from(page, 'hex'))));
    const meta: SegmentMeta = {
      version: 1,
      fingerprint: '', // filled after the whole-artifact hash is known
      seq,
      offset: seq * SEGMENT_SIZE,
      length: data.length,
      sha256: segmentSha,
      pagesRoot,
      pages,
      // Fresh instance identity for every staging/publication attempt; access
      // records are fenced against it so stale late write-backs cannot heat
      // a segment that was reclaimed and re-published.
      generation: randomId(),
      createdAt: new Date().toISOString(),
    };

    await writeFile(paths.stagedDataFile(uploadId, seq), data);
    segments.push(meta);
    segmentParts = [];
    segmentLength = 0;
  };

  const appendChunk = async (chunk: Buffer): Promise<void> => {
    if (signal?.aborted) throw new AbortedCacheError();
    wholeHash.update(chunk);
    totalBytes += chunk.length;

    let position = 0;
    while (position < chunk.length) {
      const available = SEGMENT_SIZE - segmentLength;
      const take = Math.min(available, chunk.length - position);
      const part = Buffer.from(chunk.subarray(position, position + take));
      segmentParts.push(part);
      segmentLength += take;
      position += take;

      if (segmentLength === SEGMENT_SIZE) {
        await finishSegment();
      }
    }
  };

  for await (const chunk of source.chunks) {
    await appendChunk(chunk);
  }

  if (signal?.aborted) throw new AbortedCacheError();
  if (totalBytes !== source.size) {
    throw new CacheError(
      'IO_ERROR',
      `Source size mismatch: stat/header says ${source.size} bytes but stream produced ${totalBytes}.`,
      { expectedSize: source.size, actualSize: totalBytes },
    );
  }

  if (segmentLength > 0) {
    await finishSegment();
  }

  const fingerprint = wholeHash.digest('hex');
  for (const meta of segments) {
    meta.fingerprint = fingerprint;
    await writeJsonAtomic(paths.stagedMetaFile(uploadId, meta.seq), meta);
  }

  return { fingerprint, size: totalBytes, segments };
}
