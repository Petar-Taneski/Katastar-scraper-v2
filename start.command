#!/bin/bash
# Double-click on macOS to start the app.
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is not installed. Download the LTS version from https://nodejs.org"
  read -r -p "Press Enter to close"
  exit 1
fi
[ -d node_modules ] || npm install --omit=dev
node src/server.js
