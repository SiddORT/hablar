---
name: Preview cookie rewriting
description: A browser cookie attribute mismatch caused by the development preview transport.
---

Treat the external development preview's cookie attributes as potentially
rewritten. A direct application response emitted SameSite=Strict, while the
routed HTTPS response and browser stored SameSite=None with Secure and HttpOnly
preserved.

**Why:** A focused sign-in browser check appeared to contradict the backend's
cookie assertion. Comparing the two responses identified transport rewriting,
not a reason to weaken the application's cookie settings.

**How to apply:** Before changing session cookie policy to fix a preview-only
report, compare the direct application's attributes with the routed HTTPS
response without printing cookie values. Preserve server-side Origin/intent
checks regardless of requested SameSite policy. Verify production separately
rather than assuming its proxy behaves like development Preview.
