import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  mkdir,
  readFile,
  stat,
  writeFile,
  rename,
  rm,
  readdir,
} from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { FINGERPRINT_RE } from './types.ts';
import { InvalidArgumentError } from './errors.ts';

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function randomId(): string {
  return randomUUID().replace(/-/g, '');
}

export function sha256Hex(data: Buffer | Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function sha256Buffer(data: Buffer | Uint8Array): Buffer {
  return createHash('sha256').update(data).digest();
}

export function constantTimeHexEqual(a: string, b: string): boolean {
  if (!/^[a-f0-9]{64}$/.test(a) || !/^[a-f0-9]{64}$/.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

export function assertFingerprint(value: string): asserts value is string {
  if (typeof value !== 'string' || !FINGERPRINT_RE.test(value)) {
    throw new InvalidArgumentError('Fingerprint must be a lowercase 64-character SHA-256 hex string.', {
      received: String(value),
    });
  }
}

export function assertNonNegativeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new InvalidArgumentError(`${name} must be a non-negative safe integer.`, { value });
  }
}

export async function readJsonFile<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await readFile(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.tmp-${process.pid}-${randomId()}`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await rename(temporary, filePath);
}

export async function exists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

export async function removePathIfExists(filePath: string): Promise<void> {
  await rm(filePath, { recursive: true, force: true });
}

export function processStartTicks(pid: number): number | null {
  try {
    const statText = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const lastParen = statText.lastIndexOf(')');
    const tail = statText.slice(lastParen + 2).split(' ');
    // After the comm field, tail[0] is state (process field 3).
    // starttime is process field 22, hence tail index 19.
    const start = Number(tail[19]);
    return Number.isFinite(start) ? start : null;
  } catch {
    return null;
  }
}

export function isProcessAlive(pid: number, expectedStartedAt: number | null = null): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
  if (expectedStartedAt !== null) {
    const currentStartedAt = processStartTicks(pid);
    if (currentStartedAt !== null && currentStartedAt !== expectedStartedAt) return false;
  }
  return true;
}

export function currentOwner() {
  return {
    pid: process.pid,
    token: randomId(),
    startedAt: processStartTicks(process.pid),
    createdAt: new Date().toISOString(),
  };
}

export async function directorySizeBytes(directory: string): Promise<number> {
  let total = 0;
  let entries: import('node:fs').Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      total += await directorySizeBytes(full);
    } else if (entry.isFile()) {
      try {
        const info = await stat(full);
        total += info.size;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }
  return total;
}

export async function listDirectories(directory: string): Promise<string[]> {
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export async function listFiles(directory: string, suffix?: string): Promise<string[]> {
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && (!suffix || entry.name.endsWith(suffix)))
      .map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export function formatBytes(bytes: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 || unit === 0 ? 0 : 2)} ${units[unit]}`;
}
