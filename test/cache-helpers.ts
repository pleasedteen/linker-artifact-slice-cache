export function patternArtifact(size: number, seed = 7): Buffer {
  const buffer = Buffer.alloc(size);
  for (let i = 0; i < size; i += 1) {
    buffer[i] = (i * 31 + seed * 17 + ((i >>> 12) * 7) + (i & 255)) & 0xff;
  }
  return buffer;
}
