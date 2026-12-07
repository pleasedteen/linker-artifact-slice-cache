#!/usr/bin/env node
/**
 * Example build-script integration.
 *
 * Usage:
 *   node examples/build-script.ts <artifact-file> <offset> <length> [--out <file>]
 *
 * Environment:
 *   ARTIFACT_CACHE_DIR=/path/to/shared/cache
 *   ARTIFACT_CACHE_CAPACITY_BYTES=67108864
 *
 * The script always submits the complete artifact by its SHA-256 fingerprint and
 * then reads only the requested byte interval. Multiple build processes can run
 * this command against the same ARTIFACT_CACHE_DIR.
 */
import { writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ArtifactCache } from '../src/cache.ts';
import {
  CacheChecksumError,
  CacheMissError,
  CapacityExceededError,
} from '../src/errors.ts';

const [artifactPath, offsetText, lengthText, ...rest] = process.argv.slice(2);
if (!artifactPath || offsetText === undefined || lengthText === undefined) {
  process.stderr.write(
    `Usage: node ${path.basename(process.argv[1] ?? 'build-script.ts')} <artifact-file> <offset> <length> [--out <file>]\n`,
  );
  process.exit(6);
}

const offset = Number(offsetText);
const length = Number(lengthText);
if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
  process.stderr.write('offset and length must be non-negative integers\n');
  process.exit(6);
}

const outIndex = rest.indexOf('--out');
const outFile = outIndex >= 0 ? rest[outIndex + 1] : undefined;
const cacheDir = process.env.ARTIFACT_CACHE_DIR ?? path.join(os.tmpdir(), 'artifact-range-cache');
const capacityBytes = Number(process.env.ARTIFACT_CACHE_CAPACITY_BYTES ?? 64 * 1024 * 1024);

try {
  const cache = await ArtifactCache.create({ dir: cacheDir, capacityBytes });
  const published = await cache.putArtifact({ sourcePath: artifactPath });

  const bytes = await cache.readRange(published.fingerprint, offset, length);

  if (outFile) {
    await writeFile(outFile, bytes);
    process.stdout.write(
      JSON.stringify(
        {
          ok: true,
          fingerprint: published.fingerprint,
          offset,
          length,
          bytes: bytes.length,
          outFile,
        },
        null,
        2,
      ) + '\n',
    );
  } else {
    process.stdout.write(bytes);
  }
} catch (error) {
  if (error instanceof CacheMissError) {
    process.stderr.write(`MISS: ${error.message}\n`);
    process.exit(2);
  }
  if (error instanceof CacheChecksumError) {
    process.stderr.write(`CHECKSUM_FAILURE: ${error.message}\n${JSON.stringify(error.details)}\n`);
    process.exit(3);
  }
  if (error instanceof CapacityExceededError) {
    process.stderr.write(`CAPACITY_EXCEEDED: ${error.message}\n${JSON.stringify(error.details, null, 2)}\n`);
    process.exit(4);
  }
  throw error;
}
