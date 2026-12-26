#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="$SCRIPT_DIR/../docker-compose.yml"

echo "[INFO] Checking Docker engine..."
docker info >/dev/null 2>&1 || {
    echo "[ERROR] Docker engine is not running."
    exit 1
}

echo "[INFO] Checking shared Docker network..."
docker network inspect ttkz-network >/dev/null 2>&1 \
    || docker network create --driver bridge ttkz-network

echo "[INFO] Validating Compose configuration..."
docker compose -f "$COMPOSE_FILE" config --quiet

echo "[INFO] Building and starting Brotherhood Bot..."
docker compose -f "$COMPOSE_FILE" up -d --build

echo "[INFO] Container status:"
docker compose -f "$COMPOSE_FILE" ps
