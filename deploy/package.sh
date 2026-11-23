#!/usr/bin/env bash
# Build a CareConnect release archive for the server installer.  Usage: bash deploy/package.sh
set -euo pipefail
cd "$(dirname "$0")/.."
VER="$(date +%Y.%m.%d)"
OUT="dist/careconnect-$VER.tar.gz"
mkdir -p dist
tar --exclude='./data' --exclude='./dist' --exclude='./.git' --exclude='.DS_Store' \
    -czf "$OUT" -s "#^\./#careconnect-$VER/#" . 2>/dev/null \
  || tar --exclude='./data' --exclude='./dist' --exclude='./.git' --exclude='.DS_Store' \
         --transform "s#^\./#careconnect-$VER/#" -czf "$OUT" .
cp deploy/install-server.sh dist/
( cd dist && shasum -a 256 "careconnect-$VER.tar.gz" install-server.sh > SHA256SUMS )
echo "Release: $OUT"
echo "Copy dist/careconnect-$VER.tar.gz and dist/install-server.sh to the Debian 12 server, then run:"
echo "  sudo bash install-server.sh careconnect-$VER.tar.gz"
