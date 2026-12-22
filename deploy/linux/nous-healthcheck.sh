#!/usr/bin/env bash
set -euo pipefail

HUB_URL="${1:-${NOUS_HUB_URL:-http://127.0.0.1:8787}}"
curl -fsS --max-time 5 "${HUB_URL%/}/healthz" >/dev/null
echo "OK: Nous Hub healthy at ${HUB_URL}"
