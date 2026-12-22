---
name: browser-core
description: Operate remote browsers via vercel-labs/agent-browser with 1-profile multi-tab leases, delta snapshots, and live takeover.
---

# Browser Core (`agent-browser`)

Use this skill for all routine web navigation, UI verification, form entry, and SSO-authenticated workflows.

## Procedure
1. Acquire a tab lease on a persistent profile (`browser.acquire`) so concurrent sessions share one Chrome instance without `SingletonLock` collisions.
2. Prefer `snapshot` with `delta: true` and `click`/`fill` with `observe: true` to minimize token cost and capture console/HTTP failures automatically.
3. For Chinese IME or OTP/password input, always use `insert_text` (`agent-browser keyboard inserttext` / CDP `Input.insertText`).
4. If `browser.sso_probe` reports `expired`, request human takeover via the Web/Tauri Browser Takeover view (strict end-to-end `ack` pacing).
5. Always release the tab lease (`browser.release`) on completion without shutting down the shared profile host while other tabs are active.
