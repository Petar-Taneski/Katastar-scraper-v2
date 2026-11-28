#!/bin/bash
# Builds dist/KatastarApp-<version>-windows.zip: the app plus the official Node.js for
# Windows, so it runs on a Windows laptop with no installation and no admin rights.
# Run on macOS or Linux:  npm run package:win
set -euo pipefail

NODE_VERSION="${NODE_VERSION:-22.11.0}"   # Node.js LTS used inside the zip
cd "$(dirname "$0")/.."

APP_VERSION=$(node -p "require('./package.json').version")
OUT=dist
STAGE="$OUT/KatastarApp"
CACHE="$OUT/.cache"
ZIP_NODE="node-v$NODE_VERSION-win-x64.zip"
ZIP_APP="KatastarApp-$APP_VERSION-windows.zip"

rm -rf "$STAGE"
mkdir -p "$STAGE/node" "$CACHE"

echo "1/4 Node.js $NODE_VERSION for Windows (from nodejs.org)"
if [ ! -f "$CACHE/$ZIP_NODE" ]; then
  curl -fL --progress-bar -o "$CACHE/$ZIP_NODE.part" "https://nodejs.org/dist/v$NODE_VERSION/$ZIP_NODE"
  mv "$CACHE/$ZIP_NODE.part" "$CACHE/$ZIP_NODE"
fi
curl -fsSL -o "$CACHE/SHASUMS256-$NODE_VERSION.txt" "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt"
expected=$(awk -v f="$ZIP_NODE" '$2 == f { print $1 }' "$CACHE/SHASUMS256-$NODE_VERSION.txt")
actual=$(shasum -a 256 "$CACHE/$ZIP_NODE" | awk '{ print $1 }')
if [ -z "$expected" ] || [ "$expected" != "$actual" ]; then
  echo "Checksum mismatch for $ZIP_NODE: expected '$expected', got '$actual'. Deleting the download." >&2
  rm -f "$CACHE/$ZIP_NODE"
  exit 1
fi
echo "    checksum OK"
unzip -q -j "$CACHE/$ZIP_NODE" "node-v$NODE_VERSION-win-x64/node.exe" "node-v$NODE_VERSION-win-x64/LICENSE" -d "$STAGE/node"

echo "2/4 App files"
cp -R src public resources package.json package-lock.json README.md start.bat "$STAGE/"

echo "3/4 Libraries (production only; plain JavaScript, so they work on Windows as-is)"
(cd "$STAGE" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --prefer-offline --loglevel=error)

echo "4/4 Zip"
(cd "$OUT" && rm -f "$ZIP_APP" && zip -qr "$ZIP_APP" KatastarApp)
rm -rf "$STAGE"
echo
echo "Done: $OUT/$ZIP_APP ($(du -h "$OUT/$ZIP_APP" | cut -f1))"
echo "On the laptop: unzip into Documents, open the KatastarApp folder, double-click start.bat."
