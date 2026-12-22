---
name: browser-core
description: Operate remote browsers via `nous browser` (vercel-labs/agent-browser) with 1-profile multi-tab leases, delta snapshots, Chinese IME `insert_text`, and SSO probes.
---

# Browser Core (`nous browser` / `agent-browser`)

Use `nous browser` for all routine web navigation, UI verification, form entry, and SSO-authenticated workflows across any connected node.

## Commands
```bash
# 1. Acquire a tab lease inside a persistent profile (shares 1 Chrome instance safely; no SingletonLock crash)
nous browser lease --node <nodeId> --profile work-sso --session <sessionId> --url https://example.com --json

# 2. Take compact accessibility snapshots (--delta saves tokens after initial snapshot)
nous browser action --node <nodeId> --lease <leaseId> --action snapshot --json
nous browser action --node <nodeId> --lease <leaseId> --action snapshot --delta --json

# 3. Click, fill, read text, or inject Chinese/OTP text via native CDP Input.insertText
nous browser action --node <nodeId> --lease <leaseId> --action click --target @e3 --json
nous browser action --node <nodeId> --lease <leaseId> --action insert_text --value "中文测试验证码" --json
nous browser action --node <nodeId> --lease <leaseId> --action get_text --target "#result" --json

# 4. Probe SSO cookie health (returns healthy | expired | error)
nous browser sso-probe --node <nodeId> --profile work-sso --url https://app.example.com --login-pattern "/login" --json

# 5. Always release tab lease when finished
nous browser release --node <nodeId> --lease <leaseId> --json
```

## Notes
- If `sso-probe` returns `expired`, ask the user to complete login via the Nous Web/Tauri Browser Takeover view (strict end-to-end `ack` pacing).
- Never shut down the shared Chrome host while sibling tabs remain active.
