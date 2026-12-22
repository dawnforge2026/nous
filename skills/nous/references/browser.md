# Nous Remote Browser (`nous browser` / `agent-browser` + On-Demand DevTools)

Use `nous browser` for all routine web navigation, UI verification, form entry, and SSO workflows across connected nodes.

## Standard Workflow (`agent-browser`)
```bash
# 1. Acquire a tab lease inside a persistent Chrome profile (shares 1 Chrome safely; no SingletonLock crash)
nous browser lease --node <nodeId> --profile work-sso --session <sessionId> --url https://example.com --json

# 2. Compact accessibility snapshots (--delta minimizes tokens after the initial snapshot)
nous browser action --node <nodeId> --lease <leaseId> --action snapshot --json
nous browser action --node <nodeId> --lease <leaseId> --action snapshot --delta --json

# 3. Click, fill, read text, or inject Chinese / OTP text via native CDP Input.insertText
nous browser action --node <nodeId> --lease <leaseId> --action click --target @e3 --json
nous browser action --node <nodeId> --lease <leaseId> --action insert_text --value "中文测试验证码" --json
nous browser action --node <nodeId> --lease <leaseId> --action get_text --target "#result" --json
nous browser action --node <nodeId> --lease <leaseId> --action errors --json

# 4. Probe SSO cookie health (healthy | expired | error)
nous browser sso-probe --node <nodeId> --profile work-sso --url https://app.example.com --login-pattern "/login" --json

# 5. Always release the tab lease when done (keeps shared Chrome host alive for sibling tabs)
nous browser release --node <nodeId> --lease <leaseId> --json
```

## Human Takeover & Deep Profiling
- If `sso-probe` returns `expired`, ask the user to log in via the Nous Web/Tauri **Browser Takeover** view (strict end-to-end `ack` pacing + Chinese IME / OTP bar).
- Only for deep CPU/memory profiling or Lighthouse audits, attach `chrome-devtools-mcp` on demand to the same local Chrome CDP port and detach right after collecting measurements (never store raw cookies or auth headers in artifacts).
