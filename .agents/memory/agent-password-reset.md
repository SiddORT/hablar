---
name: Agent password reset links
description: How invitations and password resets share one active agent credential link.
---

Agent invitations and password resets use the same per-agent link record. Issuing either replaces the previous token, while each link has a distinct keyed-hash purpose and is accepted only by its matching endpoint.

**Why:** This keeps one outstanding credential-setting link per agent, allows either link to invalidate the other, and avoids a second token store.

**How to apply:** When adding another agent credential link, decide whether it belongs in this one-link slot; preserve distinct token purposes, single-use consumption, active-agent checks, and session revocation.
