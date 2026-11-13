#!/usr/bin/env bash
# Start the stencil creator: builds the frontend if needed, then serves app + API.
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -d frontend/dist ] && [ -f frontend/package.json ]; then
  echo "Building frontend..."
  npm --prefix frontend install
  npm --prefix frontend run build
fi

PORT="${PORT:-8000}"
echo "Stencil Creator: http://127.0.0.1:${PORT}"
exec .venv/bin/uvicorn stencil.api:app --app-dir backend --host 127.0.0.1 --port "${PORT}"
