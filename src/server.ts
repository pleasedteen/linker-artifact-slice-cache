import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { ArtifactCache } from './cache.ts';
import { CacheError } from './errors.ts';
import { sha256Hex } from './util.ts';

export interface ServerOptions {
  dir: string;
  capacityBytes?: number;
  host?: string;
  port?: number;
}

function statusForError(error: unknown): number {
  if (error instanceof CacheError) {
    switch (error.code) {
      case 'CACHE_MISS':
        return 404;
      case 'CACHE_CHECKSUM_FAILED':
        return 422;
      case 'CAPACITY_EXCEEDED':
        return 507;
      case 'FINGERPRINT_MISMATCH':
      case 'INVALID_RANGE':
      case 'INVALID_ARGUMENT':
        return 400;
      case 'CONFIG_MISMATCH':
        return 409;
      case 'CACHE_BUSY':
        return 503;
      case 'ABORTED':
        return 499;
      default:
        return 500;
    }
  }
  return 500;
}

function sendJson(response: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body, null, 2);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  response.end(payload);
}

function readJsonBody(request: http.IncomingMessage, limitBytes = 1024 * 1024): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new CacheError('INVALID_ARGUMENT', 'Request body is too large.'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (error) {
        reject(new CacheError('INVALID_ARGUMENT', 'Request body must be JSON.', { cause: String(error) }));
      }
    });
    request.on('error', reject);
  });
}

/**
 * Optional HTTP front door for build scripts that prefer a long-lived local
 * process. The authoritative multi-process cache remains the shared directory;
 * CLI and in-process users can use the same root concurrently with this server.
 */
export async function startServer(options: ServerOptions): Promise<http.Server> {
  const cache = await ArtifactCache.create({
    dir: options.dir,
    capacityBytes: options.capacityBytes,
  });

  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
      const pathname = url.pathname;
      const method = request.method ?? 'GET';

      if (method === 'GET' && pathname === '/health') {
        sendJson(response, 200, { ok: true, service: 'artifact-range-cache', dir: cache.root });
        return;
      }

      if (method === 'GET' && pathname === '/stats') {
        const usage = await cache.usage();
        sendJson(response, 200, { ok: true, config: cache.config, usage });
        return;
      }

      if (method === 'POST' && pathname === '/recover') {
        const report = await cache.recover();
        sendJson(response, 200, { ok: true, report });
        return;
      }

      if (method === 'POST' && pathname === '/put-path') {
        const body = (await readJsonBody(request)) as {
          sourcePath?: string;
          fingerprint?: string;
        };
        if (!body.sourcePath) {
          throw new CacheError('INVALID_ARGUMENT', 'put-path requires sourcePath.');
        }
        const result = await cache.putArtifact({
          sourcePath: body.sourcePath,
          fingerprint: body.fingerprint,
        });
        sendJson(response, 200, { ok: true, ...result });
        return;
      }

      if (method === 'GET' && pathname === '/range') {
        const fingerprint = url.searchParams.get('fingerprint') ?? '';
        const offset = Number(url.searchParams.get('offset') ?? '');
        const length = Number(url.searchParams.get('length') ?? '');
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
          throw new CacheError('INVALID_ARGUMENT', 'offset and length must be non-negative integers.');
        }
        const bytes = await cache.readRange(fingerprint, offset, length);
        response.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': bytes.length,
          'x-cache-status': 'hit',
          'x-cache-fingerprint': fingerprint,
          'x-cache-offset': String(offset),
          'x-cache-length': String(length),
          'x-range-sha256': sha256Hex(bytes),
        });
        response.end(bytes);
        return;
      }

      sendJson(response, 404, {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: 'Use GET /health, GET /stats, POST /recover, POST /put-path, or GET /range.',
        },
      });
    } catch (error) {
      const status = statusForError(error);
      if (response.headersSent) {
        response.destroy();
        return;
      }
      sendJson(response, status, {
        ok: false,
        error:
          error instanceof CacheError
            ? { code: error.code, message: error.message, details: error.details }
            : { code: 'INTERNAL_ERROR', message: (error as Error).message },
      });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 8787, options.host ?? '127.0.0.1', () => resolve());
  });

  return server;
}

export function serverAddress(server: http.Server): AddressInfo {
  return server.address() as AddressInfo;
}
