---
name: Issue-choice browser tests
description: Browser-test guidance for dynamically ordered issue options and native checkbox accessibility.
---

When testing agent issue choices, target the rendered checkbox by its position in the rendered list rather than assuming the API preserves issue creation order.

**Why:** Issue data can arrive in a different order than the test creates it, so hard-coded names can make keyboard-focus assertions target the wrong option.

**How to apply:** Assert Tab reaches the rendered checkbox, Space changes its native checked state, and its associated label and visual selection state remain available.
