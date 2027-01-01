#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "==> Applying D1 migrations"
(cd "$ROOT/worker" && npm run db:migrate:remote)

echo "==> Deploying Worker"
(cd "$ROOT/worker" && npm run deploy)

echo "==> Building and deploying dashboard"
(cd "$ROOT/web" && npm run deploy)
