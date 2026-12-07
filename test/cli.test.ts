import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.resolve(here, '..', 'src', 'cli.ts');
const fixture1m = path.resolve(here, '..', 'fixtures', 'sample-artifact-1m.bin');
const fixture256k = path.resolve(here, '..', 'fixtures', 'sample-artifact-256k.bin');

const roots: string[] = [];
after(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

interface CliResult {
  code: number | null;
  stdout: Buffer;
  stderr: string;
}

function runCli(args: string[], timeoutMs = 30_000): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    const stdoutChunks: Buffer[] = [];
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI timed out: ${args.join(' ')}\n${Buffer.concat(stdoutChunks).toString()}\n${stderr}`));
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(stdoutChunks), stderr });
    });
  });
}

async function makeRoot(label: string): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), `arc-cli-${label}-`));
  roots.push(root);
  return root;
}

test('CLI supports concurrent independent processes, exact range output, and stable exit codes', async () => {
  const root = await makeRoot('dual');
  const capacity = '8388608';

  const init = await runCli(['init', '--dir', root, '--capacity-bytes', capacity]);
  assert.equal(init.code, 0, init.stderr);
  assert.match(init.stdout.toString(), /"ok": true/);

  const [putA, putB] = await Promise.all([
    runCli(['put', fixture1m, '--dir', root, '--capacity-bytes', capacity]),
    runCli(['put', fixture1m, '--dir', root, '--capacity-bytes', capacity]),
  ]);
  assert.equal(putA.code, 0, putA.stderr);
  assert.equal(putB.code, 0, putB.stderr);
  const putJsonA = JSON.parse(putA.stdout.toString()) as { fingerprint: string };
  const putJsonB = JSON.parse(putB.stdout.toString()) as { fingerprint: string };
  assert.equal(putJsonA.fingerprint, putJsonB.fingerprint);
  const fingerprint = putJsonA.fingerprint;

  const outA = path.join(root, 'range-a.bin');
  const outB = path.join(root, 'range-b.bin');
  const [getA, getB] = await Promise.all([
    runCli([
      'get',
      fingerprint,
      String(128 * 1024 - 1),
      '4096',
      '--dir',
      root,
      '--out',
      outA,
    ]),
    runCli(['get', fingerprint, '200000', '4096', '--dir', root, '--out', outB]),
  ]);
  assert.equal(getA.code, 0, getA.stderr);
  assert.equal(getB.code, 0, getB.stderr);

  const source = await readFile(fixture1m);
  const rangeA = await readFile(outA);
  const rangeB = await readFile(outB);
  assert.deepEqual(rangeA, source.subarray(128 * 1024 - 1, 128 * 1024 + 4095));
  assert.deepEqual(rangeB, source.subarray(200_000, 204_096));

  // Raw stdout mode is exactly the requested interval.
  const raw = await runCli(['get', fingerprint, '0', '16', '--dir', root]);
  assert.equal(raw.code, 0, raw.stderr);
  assert.deepEqual(raw.stdout, source.subarray(0, 16));

  const miss = await runCli(['get', 'a'.repeat(64), '0', '1', '--dir', root]);
  assert.equal(miss.code, 2);
  const missJson = JSON.parse(miss.stderr) as { error: { code: string } };
  assert.equal(missJson.error.code, 'CACHE_MISS');

  // Corrupt a cached page and expect checksum failure with no usable output file.
  const dataFile = path.join(root, 'artifacts', fingerprint, 'segments', '000000.dat');
  const corrupted = await readFile(dataFile);
  corrupted[5000] ^= 0xff;
  await writeFile(dataFile, corrupted);
  const checksum = await runCli(['get', fingerprint, '4096', '4096', '--dir', root]);
  assert.equal(checksum.code, 3);
  const checksumJson = JSON.parse(checksum.stderr) as { error: { code: string } };
  assert.equal(checksumJson.error.code, 'CACHE_CHECKSUM_FAILED');
});

test('CLI reports capacity exhaustion with exit code 4', async () => {
  const root = await makeRoot('capacity');
  const result = await runCli([
    'put',
    fixture256k,
    '--dir',
    root,
    '--capacity-bytes',
    String(128 * 1024),
  ]);
  assert.equal(result.code, 4);
  const payload = JSON.parse(result.stderr) as { error: { code: string; details: unknown } };
  assert.equal(payload.error.code, 'CAPACITY_EXCEEDED');
});
