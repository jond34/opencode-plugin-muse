#!/usr/bin/env bash
# Rebuild dist/ from the committed lockfile and compare against the recorded hash.
set -euo pipefail
cd "$(dirname "$0")/.."

# 1.2.0 candidate: patches 1-5, the /connect and 1.2.0 fixes, the doctor
# capability removal, the queued-turn ack, the local title framing, the
# transcript-renderer rewrite, and the SDK 1.4.28 / plugin 2.4.6 pins. The
# published 0.1.9 and 1.0.0/1.0.1/1.1.0 recorded hashes stay in
# docs/provenance.md.
EXPECTED=0c2af59889e0aeb73a6d92248cc122752c9f3d90420a6f40e6573c5e3cf72d46

[[ -f package-lock.json ]] || { echo "missing package-lock.json" >&2; exit 1; }

npm ci --no-audit --no-fund
rm -rf dist
npx tsc -p tsconfig.json

ACTUAL="$(find dist -type f | sort | xargs sha256sum | sha256sum | cut -d' ' -f1)"
COUNT="$(find dist -type f | wc -l | tr -d ' ')"

echo "expected $EXPECTED"
echo "actual   $ACTUAL  ($COUNT files)"

if [[ "$ACTUAL" == "$EXPECTED" ]]; then
  echo PASS
else
  echo FAIL
  exit 1
fi
