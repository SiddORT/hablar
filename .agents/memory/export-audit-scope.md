---
name: Export audit scope
description: Privacy and historical interpretation rules for waitlist export audit records.
---

Export audit records may retain the requested signup-date bounds, but must never include contact values. Keep a separate recorded marker so a new export with no bounds means “all contacts” while older events with missing metadata remain “not recorded.”

**Why:** A null date range has two meanings across the history: a new full-list export and an older event whose range was never logged. Treating both as full-list exports would make the audit history inaccurate.

**How to apply:** When changing contact-export audit storage or Activity Logs, preserve this distinction and continue filtering the audit response to event-safe metadata only.
