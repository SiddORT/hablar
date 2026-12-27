---
name: Page scroll measurement
description: The web app scrolls inside an app container, so document-level "fits without scrolling" checks pass falsely
---

To check that a screen needs no scrolling, compare scrollHeight and clientHeight of the app's scroll container (`.app-scrollport`), not of the document element.

**Why:** the document never grows with page content, so a document-level check passed while the form overflowed by more than 200px.

**How to apply:** use it in any browser fit test or layout probe. Sideways and vertical overflow both.
