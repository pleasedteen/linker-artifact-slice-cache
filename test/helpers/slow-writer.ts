import { writeFile } from 'node:fs/promises';
import { ArtifactCache } from '../../src/cache.ts';
import { slowWriterChunk } from './slow-pattern.ts';

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const root = arg('root', '/tmp/arc-slow-writer');
const capacityBytes = Number(arg('capacity-bytes', String(8 * 1024 * 1024)));
const size = Number(arg('size', String(3 * 128 * 1024)));
const chunkSize = Number(arg('chunk-size', '4096'));
const delayMs = Number(arg('delay-ms', '20'));
const readyFile = arg('ready-file', '/tmp/arc-slow-writer.ready');
const doneFile = arg('done-file', '') || undefined;

const cache = await ArtifactCache.create({ dir: root, capacityBytes });
const chunkCount = Math.ceil(size / chunkSize);
let announcedReady = false;

const slowStream: AsyncIterable<Buffer> = {
  async *[Symbol.asyncIterator]() {
    for (let index = 0; index < chunkCount; index += 1) {
      const length = Math.min(chunkSize, size - index * chunkSize);
      const chunk = slowWriterChunk(index, length);

      if (!announcedReady) {
        announcedReady = true;
        await writeFile(readyFile, `${process.pid}\n`, 'utf8');
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      yield chunk;
    }
  },
};

const result = await cache.putArtifact({ stream: slowStream, size });
if (doneFile) {
  await writeFile(doneFile, `${JSON.stringify(result)}\n`, 'utf8');
}
process.stdout.write(`${JSON.stringify(result)}\n`);
