#!/usr/bin/env bash
# Deploy the hub (schema is idempotent, so re-applying is safe).
set -euo pipefail
cd "$(dirname "$0")/.."
npx wrangler whoami >/dev/null 2>&1 || npx wrangler login
npm test
npx wrangler d1 execute agent-mesh-db --remote --file=schema.sql -y
npx wrangler deploy
