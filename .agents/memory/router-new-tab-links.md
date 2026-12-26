---
name: Router links and new tabs
description: The web app's router Link navigates in the same tab even with target="_blank"
---

For links that must open a new tab, use a plain anchor prefixed with the app's base path, not the router's Link.

**Why:** the router intercepted the click despite target="_blank", so a half-filled form was lost. Checking the href and target attributes does not catch this.

**How to apply:** verify new-tab links by clicking them in a browser and confirming a second page opens.
