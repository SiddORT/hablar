#!/bin/bash
set -e
pnpm install --frozen-lockfile
# Rebuild shared API clients before loading newly merged admin pages.
pnpm --filter @workspace/api-spec run codegen
# Preserve tracked SQL (including append-only audit triggers); schema push
# cannot reproduce database functions/triggers and may prompt on legacy tables.
uv run --locked python artifacts/api-server/migrate.py setup
