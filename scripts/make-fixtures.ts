#!/usr/bin/env node
import { mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.resolve(scriptDir, '..', 'fixtures');

function deterministicArtifact(size: number, seed: number): Buffer {
  const buffer = Buffer.alloc(size);
  for (let i = 0; i < size; i += 1) {
    // A stable non-repeating-looking pattern that still has byte-level structure.
    buffer[i] = (i * 31 + seed * 17 + ((i >>> 12) * 7) + (i & 255)) & 0xff;
  }
  return buffer;
}

const artifacts = [
  { name: 'sample-artifact-256k.bin', size: 256 * 1024, seed: 1 },
  { name: 'sample-artifact-512k.bin', size: 512 * 1024, seed: 2 },
  { name: 'sample-artifact-1m.bin', size: 1024 * 1024, seed: 3 },
] as const;

await mkdir(fixtureDir, { recursive: true });

const checksumLines: string[] = [];
const rangeFixtures: Record<string, unknown> = {};

for (const artifact of artifacts) {
  const data = deterministicArtifact(artifact.size, artifact.seed);
  const filePath = path.join(fixtureDir, artifact.name);
  await writeFile(filePath, data);
  const fingerprint = createHash('sha256').update(data).digest('hex');
  checksumLines.push(`${fingerprint}  ${artifact.name}`);

  const ranges = [
    { offset: 0, length: 4096, label: 'first-4k' },
    { offset: 128 * 1024 - 1, length: 4096, label: 'cross-128k-boundary' },
    { offset: artifact.size - 4096, length: 4096, label: 'last-4k' },
  ].filter((range) => range.offset + range.length <= artifact.size);

  rangeFixtures[artifact.name] = {
    fingerprint,
    size: artifact.size,
    ranges: ranges.map((range) => {
      const slice = data.subarray(range.offset, range.offset + range.length);
      return {
        ...range,
        sha256: createHash('sha256').update(slice).digest('hex'),
      };
    }),
  };
}

await writeFile(path.join(fixtureDir, 'checksums.sha256'), `${checksumLines.join('\n')}\n`);
await writeFile(path.join(fixtureDir, 'ranges.json'), `${JSON.stringify(rangeFixtures, null, 2)}\n`);

console.log(`Generated local fixtures in ${fixtureDir}`);
for (const line of checksumLines) console.log(line);
