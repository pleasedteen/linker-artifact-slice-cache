export function slowWriterChunk(index: number, length: number): Buffer {
  const chunk = Buffer.alloc(length);
  for (let offset = 0; offset < length; offset += 1) {
    chunk[offset] = (index * 131 + offset * 7 + length + ((offset * 13) & 255)) & 0xff;
  }
  return chunk;
}

export function slowArtifact(size: number, chunkSize = 4096): Buffer {
  const result = Buffer.alloc(size);
  let position = 0;
  for (let index = 0; position < size; index += 1) {
    const length = Math.min(chunkSize, size - position);
    slowWriterChunk(index, length).copy(result, position);
    position += length;
  }
  return result;
}
