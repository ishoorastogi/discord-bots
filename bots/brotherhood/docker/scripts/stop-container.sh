#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "[INFO] Stopping Brotherhood Bot..."
docker compose -f "$SCRIPT_DIR/../docker-compose.yml" stop
