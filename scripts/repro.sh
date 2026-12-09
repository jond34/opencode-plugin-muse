#!/usr/bin/env bash
# Rebuild dist/ from the committed lockfile and compare against the recorded hash.
set -euo pipefail
cd "$(dirname "$0")/.."

# 1.2.0 candidate: patches 1-5, the /connect and 1.2.0 fixes, the doctor
# capability removal, the queued-turn ack, the local title framing, the
# transcript-renderer rewrite, and the SDK 1.4.28 / plugin 2.4.6 pins. The
# published 0.1.9 and 1.0.0/1.0.1/1.1.0 recorded hashes stay in
# docs/provenance.md.
EXPECTED=cd20795318b8d13bbbc2ef88ec1225b9bd293fddd24b06d6d39617ce26f802a0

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
