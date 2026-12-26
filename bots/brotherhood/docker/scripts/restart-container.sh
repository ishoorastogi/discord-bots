#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "[INFO] Restarting Brotherhood Bot..."
docker compose -f "$SCRIPT_DIR/../docker-compose.yml" restart
