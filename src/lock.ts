import { mkdir, open, readFile, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { CacheBusyError } from './errors.ts';
import {
  currentOwner,
  delay,
  isProcessAlive,
  processStartTicks,
} from './util.ts';
import type { LockOwner } from './types.ts';
import { CachePaths } from './paths.ts';

export type ReleaseLock = () => Promise<void>;

interface LockFileContents extends LockOwner {
  token: string;
}

async function readLockOwner(lockPath: string): Promise<LockFileContents | null> {
  try {
    return JSON.parse(await readFile(lockPath, 'utf8')) as LockFileContents;
  } catch {
    // The creator may still be writing the tiny owner record. The caller waits
    // briefly and retries; a persistently invalid file is reclaimed as stale.
    return null;
  }
}

export interface AcquireLockOptions {
  timeoutMs?: number;
  pollMs?: number;
  staleAfterMs?: number;
}

/**
 * Cross-process mutex implemented with an O_EXCL lock file.
 *
 * The lock is never held while reading a slow source artifact or while waiting
 * on a consumer. A killed holder leaves its owner record behind; the next
 * acquirer detects that its PID/start-time is gone and reclaims the lock.
 */
export async function acquireLock(
  paths: CachePaths,
  name: string,
  options: AcquireLockOptions = {},
): Promise<ReleaseLock> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const pollMs = options.pollMs ?? 20;
  const staleAfterMs = options.staleAfterMs ?? 1_000;
  const lockPath = paths.lockFile(name);
  await mkdir(path.dirname(lockPath), { recursive: true });
  const owner: LockFileContents = currentOwner();
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(lockPath, 'wx');
      await handle.writeFile(`${JSON.stringify(owner, null, 2)}\n`, 'utf8');
      await handle.close();
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        const current = await readLockOwner(lockPath);
        if (current?.token === owner.token) {
          await unlink(lockPath).catch(() => undefined);
        }
      };
    } catch (error) {
      await handle?.close().catch(() => undefined);
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }

    const existing = await readLockOwner(lockPath);
    let stale = false;
    if (!existing) {
      const info = await stat(lockPath).catch(() => null);
      stale = !info || Date.now() - info.mtimeMs > staleAfterMs;
    } else if (!isProcessAlive(existing.pid, existing.startedAt ?? null)) {
      stale = true;
    }

    if (stale) {
      await unlink(lockPath).catch(() => undefined);
      continue;
    }

    if (Date.now() >= deadline) {
      throw new CacheBusyError({ lock: name, lockPath, timeoutMs });
    }
    await delay(pollMs);
  }
}

export async function withLock<T>(
  paths: CachePaths,
  name: string,
  operation: () => Promise<T>,
  options?: AcquireLockOptions,
): Promise<T> {
  const release = await acquireLock(paths, name, options);
  try {
    return await operation();
  } finally {
    await release();
  }
}

export function describeLockOwner(pid: number): string | null {
  const startedAt = processStartTicks(pid);
  return startedAt === null ? null : `pid=${pid} startTicks=${startedAt}`;
}
