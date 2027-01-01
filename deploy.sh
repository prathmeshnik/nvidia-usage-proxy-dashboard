#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "==> Deploying Worker (applies D1 migrations first)"
(cd "$ROOT/worker" && npm run deploy)

echo "==> Building and deploying dashboard"
(cd "$ROOT/web" && npm run deploy)
