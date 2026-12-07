#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd -- "${SCRIPT_DIR}/.." && pwd)"
CLI="${PROJECT_DIR}/src/cli.ts"
FIXTURE="${FIXTURE:-${PROJECT_DIR}/fixtures/sample-artifact-1m.bin}"
ROOT="${ARTIFACT_CACHE_DIR:-/tmp/artifact-range-cache-demo}"
CAPACITY="${ARTIFACT_CACHE_CAPACITY_BYTES:-8388608}"

echo "== Artifact range cache dual-process demo =="
echo "project:   ${PROJECT_DIR}"
echo "fixture:   ${FIXTURE}"
echo "cache dir: ${ROOT}"
echo "capacity:  ${CAPACITY} bytes (data only)"
echo

mkdir -p "${ROOT}"
node "${CLI}" init --dir "${ROOT}" --capacity-bytes "${CAPACITY}" >/dev/null

PUT_JSON="$(node "${CLI}" put "${FIXTURE}" --dir "${ROOT}" --capacity-bytes "${CAPACITY}")"
FINGERPRINT="$(printf '%s' "${PUT_JSON}" | node -e 'let input="";process.stdin.on("data",d=>input+=d).on("end",()=>process.stdout.write(JSON.parse(input).fingerprint))')"
echo "Process 1 published fixture fingerprint:"
echo "  ${FINGERPRINT}"
echo

RANGE_A_OFFSET=$((128 * 1024 - 1))
RANGE_LENGTH=4096
RANGE_A_OUT="${ROOT}/dual-range-a.bin"
RANGE_B_OUT="${ROOT}/dual-range-b.bin"

echo "Starting two independent Node CLI processes concurrently..."
node "${CLI}" get "${FINGERPRINT}" "${RANGE_A_OFFSET}" "${RANGE_LENGTH}" \
  --dir "${ROOT}" --capacity-bytes "${CAPACITY}" --out "${RANGE_A_OUT}" >"${ROOT}/get-a.json" &
PID_A=$!
node "${CLI}" get "${FINGERPRINT}" 200000 "${RANGE_LENGTH}" \
  --dir "${ROOT}" --capacity-bytes "${CAPACITY}" --out "${RANGE_B_OUT}" >"${ROOT}/get-b.json" &
PID_B=$!

wait "${PID_A}"
wait "${PID_B}"

echo "Process A read offset ${RANGE_A_OFFSET} length ${RANGE_LENGTH}:"
cat "${ROOT}/get-a.json"
echo "Process B read offset 200000 length ${RANGE_LENGTH}:"
cat "${ROOT}/get-b.json"

node --input-type=module - "${FIXTURE}" "${RANGE_A_OUT}" "${RANGE_B_OUT}" "${RANGE_A_OFFSET}" <<'NODE'
import { readFile } from 'node:fs/promises';
const [fixturePath, aPath, bPath, aOffsetText] = process.argv.slice(2);
const source = await readFile(fixturePath);
const a = await readFile(aPath);
const b = await readFile(bPath);
const aOffset = Number(aOffsetText);
const aExpected = source.subarray(aOffset, aOffset + 4096);
const bExpected = source.subarray(200000, 204096);
if (!a.equals(aExpected)) throw new Error('range A mismatch');
if (!b.equals(bExpected)) throw new Error('range B mismatch');
console.log('Verification: both concurrent processes returned exactly the requested source bytes.');
NODE

echo
echo "Cache statistics and eviction order preview:"
node "${CLI}" stats --dir "${ROOT}" --capacity-bytes "${CAPACITY}" | node -e '
let input="";process.stdin.on("data",d=>input+=d).on("end",()=>{
  const stats=JSON.parse(input);
  console.log(JSON.stringify({usage:stats.usage, policyOrderPreview:stats.policyOrderPreview},null,2));
});'

echo
echo "Demo complete. Inspect the shared directory with:"
echo "  find '${ROOT}' -maxdepth 4 -type f | sort"
echo "  node '${CLI}' stats --dir '${ROOT}'"
