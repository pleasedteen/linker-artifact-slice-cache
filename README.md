# artifact-range-cache

A local, crash-safe byte-range cache for incremental linkers and debug-symbol
extractors. Those tools usually touch only a few KiB of very large artifacts;
this cache lets several independent Node.js build processes share one directory
without copying whole artifacts into each build workspace.

The implementation is TypeScript and uses only Node.js built-ins at runtime.
It provides:

- Content-fingerprint (`SHA-256`) based complete-artifact submission.
- Atomic publication: other processes cannot see an artifact until its complete
  segment set and manifest are committed.
- Arbitrary byte-range reads with per-`4 KiB` page verification.
- Distinct outcomes for **miss**, **checksum failure**, and **capacity
  exhaustion**.
- Fixed `128 KiB` reclaimable segments; a `<= 4 KiB` request reads at most two
  aligned `4 KiB` pages from artifact data (`<= 8 KiB` in the implementation,
  below the required `128 KiB` budget).
- Partial segment eviction for one artifact while its other segments remain
  independently readable.
- Eviction order: never successfully read segments first, then segments with
  the oldest successful-read time. Heat is recorded only after every covered
  page verifies, access write-backs merge monotonically (a late older read can
  never regress a newer success time), and one cross-segment read's heat is
  committed as a locked batch so reclamation sees it all-or-nothing.
- Generation-fenced access records: every committed segment instance has a
  unique generation, so a late write-back from a segment that was reclaimed and
  re-published can never mark the restored segment hot.
- Capacity accounting that includes committed data and live staging
  reservations; metadata is counted separately and excluded from the data cap.
- Cross-process locks (including a dedicated access-record lock shared by heat
  batches and reclamation), atomic metadata replacement, SIGSTOP concurrency
  resilience, and SIGKILL recovery without reading artifact contents.
- A CLI, a programmatic API, an optional HTTP front door, fixtures, a dual
  process demo, and a fast Node test suite (20 tests, including deterministic
  interleaved write-back and access-record write-failure reproductions).

## Requirements

- Node.js **22.18+** (the project is developed and verified on Node.js
  `v22.23.4`). Node's TypeScript stripping runs the `.ts` sources directly.
- Linux is the primary target because stale process detection uses
  `/proc/<pid>/stat`. The filesystem operations are otherwise portable.
- No runtime npm dependencies are required. `npm install` only installs
  TypeScript and Node type declarations for `npm run typecheck`.

## Run the required test command

From the project root:

```bash
npm test
```

This runs:

```bash
node --test --test-reporter=spec test/*.test.ts
```

The suite contains twenty tests and normally finishes in about 2–3 seconds in
this environment; the complete command is well under the requested 80 seconds.
A recent successful run ended with:

```text
✔ access merge is monotonic: a late older read cannot overwrite a newer success time
✔ interleaved batch write-backs converge on the newest successful-read time
✔ concurrent read write-backs are serialized and never lose or regress heat
✔ cross-segment heat is visible to reclamation as one batch during interleaved eviction
✔ failed verification returns no bytes and preserves all existing segment heat
✔ access record write failure leaves prior heat intact and reclamation uses persisted records
✔ filesystem access-record write failure is contained and reads still serve bytes
✔ reclaimed-and-restored segments are not heated by late old reads
✔ reopening the directory preserves never-read-first then oldest-success order
✔ concurrent reclamation and reads keep unrelated hot intervals readable and reclaim cold segments
✔ concurrent CLI processes interleave access write-backs and reclamation observes the records
✔ put commits a complete artifact and small ranges verify with bounded artifact reads
✔ callers distinguish miss, invalid range, checksum failure, and capacity exhaustion
✔ segments are reclaimed independently in never-read then oldest-success order
✔ a new write triggers partial eviction and surviving segments remain independent hits
✔ CLI supports concurrent independent processes, exact range output, and stable exit codes
✔ CLI reports capacity exhaustion with exit code 4
✔ a stopped slow writer leaves unrelated reads and cold-segment writes working
✔ SIGKILL reclaims unpublished staging without reading artifact contents and keeps committed segments
✔ optional HTTP server exposes put-path and verified range reads

ℹ tests 20
ℹ pass 20
ℹ fail 0
```

The eleven `test/access-tracking.test.ts` cases reproduce the heat-tracking
edge cases directly: scripted and real concurrent interleaved write-backs
(including 32 overlapping `readRange` calls and eight concurrent CLI
processes), a gated cross-segment batch racing reclamation, checksum/read
failures leaving heat untouched, injected and filesystem-level access-record
write failures, generation fencing across eviction and re-publication,
ordering after reopening the directory, and concurrent reads during eviction
with assertions on the segments actually reclaimed.

Type checking is optional:

```bash
npm install
npm run typecheck
```

## Local fixtures

Deterministic fixtures are already included in [`fixtures/`](fixtures/README.md).
Regenerate them without network access:

```bash
npm run fixtures
(cd fixtures && sha256sum -c checksums.sha256)
```

The main dual-process demo uses `fixtures/sample-artifact-1m.bin` (1 MiB, eight
128 KiB segments).

## Start the cache and run two processes

The cache is a shared directory, not a required long-running daemon. Each build
process opens the same directory and uses file locks plus atomic filesystem
commits.

### One-command dual-process demo

```bash
npm run demo
```

This script:

1. Initializes `/tmp/artifact-range-cache-demo` with an 8 MiB data cap.
2. Publishes `fixtures/sample-artifact-1m.bin`.
3. Starts two independent `node src/cli.ts get ...` processes concurrently.
4. Writes each requested range to a separate file.
5. Compares both outputs against the original fixture.
6. Prints cache usage and the eviction-order preview.

Use a different shared directory or capacity:

```bash
ARTIFACT_CACHE_DIR=/tmp/my-build-cache \
ARTIFACT_CACHE_CAPACITY_BYTES=$((32 * 1024 * 1024)) \
npm run demo
```

### Manual two-terminal invocation

Terminal 1 — initialize and publish:

```bash
cd /workspace
export ARTIFACT_CACHE_DIR=/tmp/artifact-range-cache
export ARTIFACT_CACHE_CAPACITY_BYTES=$((8 * 1024 * 1024))

node src/cli.ts init
node src/cli.ts put fixtures/sample-artifact-1m.bin
```

The `put` command prints JSON including `fingerprint`. Save it:

```bash
FP=$(node src/cli.ts put fixtures/sample-artifact-1m.bin \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).fingerprint))')
echo "$FP"
```

Terminal A — read a range crossing a 128 KiB segment boundary:

```bash
cd /workspace
export ARTIFACT_CACHE_DIR=/tmp/artifact-range-cache
export ARTIFACT_CACHE_CAPACITY_BYTES=$((8 * 1024 * 1024))

node src/cli.ts get "$FP" 131071 4096 --out /tmp/range-a.bin
sha256sum /tmp/range-a.bin
```

Terminal B — concurrently read an unrelated interval:

```bash
cd /workspace
export ARTIFACT_CACHE_DIR=/tmp/artifact-range-cache
export ARTIFACT_CACHE_CAPACITY_BYTES=$((8 * 1024 * 1024))

node src/cli.ts get "$FP" 200000 4096 --out /tmp/range-b.bin
sha256sum /tmp/range-b.bin
```

Or run both in one shell:

```bash
node src/cli.ts get "$FP" 131071 4096 --out /tmp/range-a.bin &
node src/cli.ts get "$FP" 200000 4096 --out /tmp/range-b.bin &
wait
```

Without `--out`, `get` writes only the verified byte interval to stdout. This
makes it suitable for shell pipelines:

```bash
node src/cli.ts get "$FP" 12345 4096 > symbol-range.bin
```

CLI exit codes:

| Code | Meaning |
| ---: | --- |
| `0` | Success |
| `2` | `CACHE_MISS` |
| `3` | `CACHE_CHECKSUM_FAILED` |
| `4` | `CAPACITY_EXCEEDED` |
| `5` | Fingerprint mismatch |
| `6` | Invalid argument or configuration mismatch |
| `7` | Lock busy/timeout |
| `1` | Other internal error |

Errors are printed as readable JSON on stderr.

### Build-script example

[`examples/build-script.ts`](examples/build-script.ts) shows the intended
build-script flow:

```bash
ARTIFACT_CACHE_DIR=/tmp/artifact-range-cache \
  node examples/build-script.ts \
  fixtures/sample-artifact-1m.bin 131071 4096 \
  --out /tmp/build-range.bin
```

### Optional local HTTP server

A long-running HTTP front door is included for build scripts that prefer HTTP.
The shared directory remains the source of truth and can still be used directly
by CLI/API processes while the server runs.

```bash
# Defaults to 127.0.0.1:8787 and /tmp/artifact-range-cache.
npm start

# Or pass explicit options:
npm run serve -- --dir /tmp/artifact-range-cache --host 127.0.0.1 --port 8787
```

In another shell:

```bash
curl -s -X POST http://127.0.0.1:8787/put-path \
  -H 'content-type: application/json' \
  -d '{"sourcePath":"/workspace/fixtures/sample-artifact-1m.bin"}'

curl -sD /tmp/range.headers \
  'http://127.0.0.1:8787/range?fingerprint=<SHA256>&offset=131071&length=4096' \
  -o /tmp/range.bin

curl -s http://127.0.0.1:8787/stats
```

The HTTP range response includes `x-cache-status: hit` and `x-range-sha256`.
The server test in `test/server.test.ts` exercises this flow.

## Programmatic API

```ts
import { ArtifactCache } from './src/cache.ts';
import {
  CacheChecksumError,
  CacheMissError,
  CapacityExceededError,
} from './src/errors.ts';

const cache = await ArtifactCache.create({
  dir: process.env.ARTIFACT_CACHE_DIR ?? '/tmp/artifact-range-cache',
  capacityBytes: 64 * 1024 * 1024,
});

// The complete artifact is streamed and segmented. Its SHA-256 is computed
// while writing; pass fingerprint only if the caller already knows it and
// wants the cache to verify it.
const published = await cache.putArtifact({
  sourcePath: '/path/to/linker-output.bin',
});

try {
  const meter = { artifactBytesRead: 0, pageReads: 0, segmentReads: 0 };
  const range = await cache.readRange(
    published.fingerprint,
    symbolOffset,
    4096,
    { meter },
  );
  // `range` is returned only after every covered page has verified.
  process.stdout.write(range);
} catch (error) {
  if (error instanceof CacheMissError) {
    // The segment/artifact was evicted or never published: rebuild or copy
    // the needed range from the original artifact.
  } else if (error instanceof CacheChecksumError) {
    // Corruption/tampering detected: do not use any bytes from this request.
  } else if (error instanceof CapacityExceededError) {
    // Put-side capacity decision; includes usage and eviction details.
  } else {
    throw error;
  }
}

const usage = await cache.usage();
const recovery = await cache.recover();
const evictionReport = await cache.evict(128 * 1024);
```

`putArtifact` also accepts `data: Buffer | Uint8Array` and a known-size
`stream` for tests and custom producers.

## Storage layout

```text
<cache-dir>/
├── config/cache.json                         # Shared capacity/segment configuration
├── artifacts/
│   └── <sha256-fingerprint>/
│       ├── manifest.json                    # Atomic visibility commit point
│       └── segments/
│           ├── 000000.dat                    # 128 KiB artifact data segment
│           ├── 000000.meta.json             # Page hashes, segment hash, root
│           ├── 000001.dat
│           └── 000001.meta.json
├── staging/
│   └── <upload-id>/                         # Unpublished complete upload
│       ├── owner.json
│       ├── 000000.dat
│       └── 000000.meta.json
├── state/
│   ├── reservations/<upload-id>.json         # Capacity reservation + owner
│   └── access/<fingerprint>/<seq>.json       # Generation-fenced last successful read time/count
└── locks/
    ├── capacity.lock                         # O_EXCL cross-process mutex + owner
    └── access.lock                           # Serializes heat batches vs. reclamation scans
```

Only `*.dat` artifact/staging payload files count toward `capacityBytes`.
Manifests, checksums, access records, reservations, configuration, and locks are
management information and are excluded from the data cap.

## Correctness and concurrency design

### Publication visibility

1. The caller supplies a complete file/buffer/known-size stream.
2. The cache acquires the short-lived capacity lock, runs metadata recovery,
   checks capacity, evicts eligible segments if necessary, and creates a
   reservation.
3. The artifact is streamed into unique `staging/<upload-id>/` segment files.
   Only one 128 KiB segment is assembled in memory at a time.
4. At commit, the capacity lock is taken again and all staged segment files are
   renamed into `artifacts/<fingerprint>/segments/`.
5. `manifest.json` is written to a temporary file and atomically renamed.
   That rename is the point where other processes can discover the artifact.
6. Staging directory and reservation are removed.

Before step 5, readers looking for the fingerprint do not find a manifest and
report a miss.

### Verification and read amplification

- Artifact fingerprint: SHA-256 over the complete submitted bytes.
- Each `4 KiB` page has its own SHA-256.
- Each 128 KiB segment has a SHA-256 and a Merkle-style root over its page
  hashes.
- The manifest anchors segment hashes and page roots.
- A range is mapped to aligned pages. Every covered page is read and hashed
  before the exact requested bytes are copied into the returned buffer.
- If any page or metadata anchor fails, `CacheChecksumError` is thrown and no
  range buffer is delivered.

For a request of at most 4096 bytes, the half-open interval can intersect at
most two 4 KiB pages. The cache reads those aligned pages directly with
positional `read` calls; worst-case artifact payload I/O is therefore 8192
bytes, which is within the required 128 KiB bound. The test suite instruments
actual `FileHandle.read` byte counts and asserts the bound for fixed boundary
ranges and 60 randomized ranges.

### Capacity and eviction

Capacity accounting is:

```text
accountedDataBytes =
  sum(stat.size of artifacts/**/*.dat)
  + sum(reservation.bytes for active reservation records)
```

Reservations reserve the full known upload size before slow streaming begins.
This is deliberately conservative for a process that is slow or stopped after
creating its reservation: its future staging bytes cannot silently exceed the
cap.

When a new write needs space, the cache holds the capacity mutex only while
scanning metadata, deleting segments, and creating the reservation. It selects
all present committed segments and sorts them by:

1. `lastReadAt === null` (never successfully read), ascending by fingerprint
   and sequence for determinism;
2. then `lastReadAt` ascending (oldest successful read first).

Segments are deleted independently as `*.dat` plus their metadata/access files.
The manifest intentionally remains as the segment index; a later read of an
evicted sequence receives `CACHE_MISS`, while reads of surviving sequences
continue normally.

#### Successful-read heat and concurrent write-backs

Heat is derived **only** from reads that finished every page verification and
assembled the exact output buffer. A miss, an invalid range, an aborted read,
or a checksum failure throws before any access record is touched, so every
covered segment keeps its previous heat. A checksum failure also means the
caller receives no bytes at all.

The access-record path (`src/access.ts`) enforces four rules:

1. **Monotonic merge.** Each record keeps `lastReadAt = max(previous, new)`.
   Concurrent read completions write back asynchronously and may land out of
   order; an earlier successful read can never overwrite a newer success time,
   and each recorded success increments `readCount` exactly once because the
   read-modify-write is serialized.
2. **Whole-batch visibility for cross-segment reads.** One `readRange` that
   spans several segments builds one batch of updates and commits it inside
   the cross-process `access.lock`. Reclamation scans candidates and deletes
   segments under the same lock, so it observes either the complete previous
   heat state or the complete new batch — never a mix where some segments of a
   cross-segment read look hot and others cold.
3. **Generation fencing.** Every segment meta carries a random `generation`
   minted at publication; re-publishing after eviction mints new generations
   for all segments. A write-back is accepted only when its read's generation
   matches the meta currently on disk; a late old read for a reclaimed-and-
   restored segment is discarded. Reclamation ordering additionally ignores
   any access record whose generation does not match the current meta, and
   `recover()` prunes such stale records when a directory is reopened. The
   restored instance therefore stays in the never-successfully-read group
   until a fresh read succeeds.
4. **Bookkeeping failures are contained.** Each record is written via an
   atomic temp-file-plus-rename, so a failed write (injected fault,
   `EACCES`, I/O error) leaves the previous record intact and is reported to
   the optional `accessHooks.onWriteError` observer. The verified range bytes
   are still returned; reclamation simply orders by the records that did
   persist. Data reads never take the capacity lock, and the short access
   critical sections do not block unrelated intervals from being verified and
   served.

After reopening a directory, the same ordering is reconstructed purely from
the on-disk metas and generation-matched access records: never-read segments
first (fingerprint/sequence tie-break), then oldest `lastReadAt`.

If all eligible segments are reclaimed and the request still cannot fit, the
operation throws `CapacityExceededError` with capacity, usage, deficit, and
eviction details.

### Slow, paused, and killed processes

- Source streaming and range verification do not hold the capacity lock.
- Range reads do not take the capacity lock at all.
- The lock file contains PID and Linux process start time. A dead holder's lock
  is reclaimed by the next acquirer; a live but stopped process is still
  considered alive.
- A SIGSTOP'd slow writer keeps its reservation and staging directory. Other
  processes can still read unrelated ranges. The process test also performs a
  new write whose deficit is exactly covered by evicting a never-read cold
  segment while the writer remains stopped.
- After `SIGKILL`, the stale reservation and staging directory remain on disk
  until recovery. Opening a cache with `ArtifactCache.create` (the default) or
  calling `cache.recover()` removes records whose owner PID/start-time is gone,
  plus unpublished artifact directories without a manifest.
- Recovery walks metadata and unlinks files; it never hashes or reads artifact
  payloads. Committed manifests and non-evicted segments remain readable.

The process tests spawn real child Node processes and use real `SIGSTOP` and
`SIGKILL` signals rather than mocking concurrency.

## Project layout

```text
src/
  cache.ts        # ArtifactCache API, range verification, commit, read heat batches
  access.ts       # Generation-fenced monotonic access-record batches and merge
  cli.ts          # init/put/get/stats/recover/evict/serve commands
  server.ts       # Optional HTTP API
  capacity.ts     # Usage accounting and eviction ordering
  recovery.ts     # Crash/stale staging and incomplete publication recovery
  lock.ts         # Cross-process O_EXCL lock with stale-owner detection
  upload.ts       # Streaming segmentation and checksum generation
  paths.ts        # On-disk path layout
  types.ts        # Constants and shared types
  errors.ts       # Distinct cache error codes
  util.ts         # Hashing, atomic JSON, process liveness, filesystem helpers
test/
  cache.test.ts           # Core correctness, errors, amplification, eviction
  access-tracking.test.ts # Interleaved write-backs, batch visibility, write faults,
                          # generation fencing, reopen ordering, concurrent reclaim
  cli.test.ts             # CLI and concurrent OS-process invocation
  process.test.ts         # SIGSTOP/SIGKILL multi-process scenarios
  server.test.ts          # Optional HTTP server
  helpers/            # Slow writer fixture process and patterns
scripts/
  make-fixtures.ts    # Deterministic fixture generator
  dual-process-demo.sh# Two-process demonstration
examples/
  build-script.ts     # Build-script integration example
fixtures/             # Generated local artifacts and expected ranges
```

## Notes

- The cache is local to one machine and one filesystem; it is not a network
  cache or a consistency protocol across hosts.
- All processes using one directory should use the same
  `capacityBytes`, `segmentSize`, and `pageSize`. The first `init`/API call
  persists the configuration; a later conflicting configuration fails with
  `CONFIG_MISMATCH` rather than silently changing accounting rules.
- The default capacity is 64 MiB. Tests and demos use smaller explicit caps to
  exercise eviction quickly.
