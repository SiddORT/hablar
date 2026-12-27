---
name: Generated API client declarations
description: TypeScript can resolve stale generated API client declarations until the client project reference is rebuilt.
---

When current generated API client source exports are missing from application type checks, rebuild the `lib/api-client-react` TypeScript project reference before changing callers or regenerating OpenAPI output.

**Why:** The checked-in workspace source and the existing declaration output can be out of sync, producing false missing-export errors.

**How to apply:** If a frontend type check reports missing exports that are present in `lib/api-client-react/src`, rebuild that reference first, then rerun the frontend type check.
