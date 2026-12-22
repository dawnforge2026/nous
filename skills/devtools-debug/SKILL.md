---
name: devtools-debug
description: On-demand deep frontend profiling, heap snapshots, network waterfall inspection, and Lighthouse audits using chrome-devtools-mcp.
---

# DevTools Deep Debug (`chrome-devtools-mcp`)

Keep routine browsing on `browser-core` (`agent-browser`). Load this skill ONLY for deep performance profiling, memory leak hunting, or Lighthouse audits.

## Procedure
1. Attach `chrome-devtools-mcp` on demand to the same local Chrome CDP endpoint managed by `agent-browser`.
2. Capture targeted CPU profiles, heap allocations, or network traces without storing raw cookies or Authorization headers in session artifacts.
3. Summarize findings concisely, optionally emitting a zero-network `nous-visual` interactive HTML chart card in the assistant reply.
4. Detach the profiler immediately after collecting measurements so normal `agent-browser` sessions remain lean.
