#!/usr/bin/env node
import { writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ArtifactCache } from './cache.ts';
import { CacheError } from './errors.ts';
import { formatBytes, sha256Hex } from './util.ts';
import type { PutArtifactResult } from './types.ts';

interface ParsedCli {
  command: string;
  positional: string[];
  flags: Record<string, string | boolean>;
}

function parseCli(argv: string[]): ParsedCli {
  const [command = 'help', ...rest] = argv;
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq >= 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = rest[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else if (arg.startsWith('-') && arg.length > 1) {
      flags[arg.slice(1)] = true;
    } else {
      positional.push(arg);
    }
  }
  return { command, positional, flags };
}

function stringFlag(flags: Record<string, string | boolean>, name: string, envName?: string): string | undefined {
  const value = flags[name];
  if (typeof value === 'string') return value;
  if (envName && process.env[envName]) return process.env[envName];
  return undefined;
}

function numberFlag(flags: Record<string, string | boolean>, name: string, envName?: string): number | undefined {
  const raw = stringFlag(flags, name, envName);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new CacheError('INVALID_ARGUMENT', `--${name} must be a non-negative integer, received ${raw}`);
  }
  return value;
}

function cacheDir(flags: Record<string, string | boolean>): string {
  return stringFlag(flags, 'dir', 'ARTIFACT_CACHE_DIR') ?? path.join(os.tmpdir(), 'artifact-range-cache');
}

function capacity(flags: Record<string, string | boolean>): number | undefined {
  return numberFlag(flags, 'capacity-bytes', 'ARTIFACT_CACHE_CAPACITY_BYTES');
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function help(): void {
  process.stdout.write(`artifact-range-cache — shared, crash-safe byte-range artifact cache

Usage:
  node src/cli.ts init [--dir DIR] [--capacity-bytes N]
  node src/cli.ts put <artifact-file> [--fingerprint SHA256] [--dir DIR] [--capacity-bytes N]
  node src/cli.ts get <fingerprint> <offset> <length> [--out FILE] [--dir DIR]
  node src/cli.ts stats [--dir DIR]
  node src/cli.ts recover [--dir DIR]
  node src/cli.ts evict <bytes> [--dir DIR]
  node src/cli.ts serve [--port PORT] [--host HOST] [--dir DIR] [--capacity-bytes N]

Environment:
  ARTIFACT_CACHE_DIR                    Shared cache directory
  ARTIFACT_CACHE_CAPACITY_BYTES        Data-only capacity (staging and committed bytes count)

Read exit codes:
  0 success; 2 miss; 3 checksum failure; 4 capacity exceeded;
  5 fingerprint mismatch; 6 invalid argument/config; 7 lock busy; 1 other error.

For get without --out, the verified byte interval is written to stdout.
`);
}

async function main(): Promise<number> {
  const parsed = parseCli(process.argv.slice(2));
  if (parsed.command === 'help' || parsed.flags.help === true || parsed.flags.h === true) {
    help();
    return 0;
  }

  const dir = cacheDir(parsed.flags);
  const cap = capacity(parsed.flags);

  switch (parsed.command) {
    case 'init': {
      const cache = await ArtifactCache.create({ dir, capacityBytes: cap });
      const usage = await cache.usage();
      printJson({ ok: true, command: 'init', dir: cache.root, config: cache.config, usage });
      return 0;
    }

    case 'put': {
      const sourcePath = parsed.positional[0];
      if (!sourcePath) throw new CacheError('INVALID_ARGUMENT', 'put requires an artifact file path.');
      const fingerprint = stringFlag(parsed.flags, 'fingerprint');
      const cache = await ArtifactCache.create({ dir, capacityBytes: cap });
      const result: PutArtifactResult = await cache.putArtifact({ sourcePath, fingerprint });
      printJson({
        ok: true,
        command: 'put',
        ...result,
        sourcePath: path.resolve(sourcePath),
        humanSize: formatBytes(result.size),
      });
      return 0;
    }

    case 'get': {
      const [fingerprint, offsetText, lengthText] = parsed.positional;
      if (!fingerprint || offsetText === undefined || lengthText === undefined) {
        throw new CacheError('INVALID_ARGUMENT', 'get requires <fingerprint> <offset> <length>.');
      }
      const offset = Number(offsetText);
      const length = Number(lengthText);
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
        throw new CacheError('INVALID_ARGUMENT', 'offset and length must be non-negative integers.');
      }
      const cache = await ArtifactCache.create({ dir, capacityBytes: cap });
      const bytes = await cache.readRange(fingerprint, offset, length);
      const out = stringFlag(parsed.flags, 'out');
      if (out) {
        await writeFile(out, bytes);
        printJson({
          ok: true,
          command: 'get',
          fingerprint,
          offset,
          length,
          bytes: bytes.length,
          sha256: sha256Hex(bytes),
          out: path.resolve(out),
        });
      } else {
        process.stdout.write(bytes);
      }
      return 0;
    }

    case 'stats': {
      const cache = await ArtifactCache.create({ dir, capacityBytes: cap });
      const segments = await cache.listReclaimableSegments();
      const usage = await cache.usage();
      printJson({
        ok: true,
        command: 'stats',
        dir: cache.root,
        config: cache.config,
        usage: { ...usage, capacityHuman: formatBytes(usage.capacityBytes), accountedHuman: formatBytes(usage.accountedDataBytes) },
        reclaimableSegmentCount: segments.length,
        policyOrderPreview: segments.slice(0, 10).map((segment) => ({
          fingerprint: segment.fingerprint,
          seq: segment.seq,
          bytes: segment.bytes,
          lastReadAt: segment.lastReadAt,
          reason: segment.reason,
        })),
      });
      return 0;
    }

    case 'recover': {
      const cache = await ArtifactCache.create({ dir, capacityBytes: cap, recover: false });
      const report = await cache.recover();
      printJson({ ok: true, command: 'recover', dir: cache.root, report });
      return 0;
    }

    case 'evict': {
      const bytes = numberFlag(parsed.flags, 'bytes') ?? Number(parsed.positional[0] ?? '0');
      if (!Number.isSafeInteger(bytes) || bytes < 0) {
        throw new CacheError('INVALID_ARGUMENT', 'evict requires a non-negative byte count.');
      }
      const cache = await ArtifactCache.create({ dir, capacityBytes: cap });
      const report = await cache.evict(bytes);
      printJson({ ok: true, command: 'evict', dir: cache.root, report });
      return 0;
    }

    case 'serve': {
      const { startServer } = await import('./server.ts');
      const port = numberFlag(parsed.flags, 'port') ?? Number(process.env.PORT ?? 8787);
      const host = stringFlag(parsed.flags, 'host') ?? '127.0.0.1';
      const server = await startServer({ dir, capacityBytes: cap, host, port });
      const address = server.address();
      printJson({
        ok: true,
        command: 'serve',
        url: `http://${host}:${typeof address === 'object' && address ? address.port : port}`,
        dir,
        note: 'The server runs until SIGINT/SIGTERM; the shared directory can also be used directly by other processes.',
      });
      const shutdown = (signal: string) => {
        process.stderr.write(`Received ${signal}, shutting down cache server...\n`);
        server.closeAllConnections?.();
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(1), 2_000).unref();
      };
      process.on('SIGINT', () => shutdown('SIGINT'));
      process.on('SIGTERM', () => shutdown('SIGTERM'));
      await new Promise<void>(() => {});
      return 0;
    }

    default:
      throw new CacheError('INVALID_ARGUMENT', `Unknown command: ${parsed.command}. Run 'node src/cli.ts help'.`);
  }
}

function exitCodeForError(error: unknown): number {
  if (error instanceof CacheError) {
    switch (error.code) {
      case 'CACHE_MISS':
        return 2;
      case 'CACHE_CHECKSUM_FAILED':
        return 3;
      case 'CAPACITY_EXCEEDED':
        return 4;
      case 'FINGERPRINT_MISMATCH':
        return 5;
      case 'CACHE_BUSY':
        return 7;
      case 'ABORTED':
        return 130;
      default:
        return 6;
    }
  }
  return 1;
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    const code = exitCodeForError(error);
    const payload =
      error instanceof CacheError
        ? {
            ok: false,
            error: {
              code: error.code,
              name: error.name,
              message: error.message,
              details: error.details,
            },
          }
        : {
            ok: false,
            error: {
              code: 'INTERNAL_ERROR',
              name: (error as Error)?.name ?? 'Error',
              message: (error as Error)?.message ?? String(error),
            },
          };
    process.stderr.write(`${JSON.stringify(payload, null, 2)}\n`);
    process.exit(code);
  });
