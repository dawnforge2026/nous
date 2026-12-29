import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "./hub-server.js";
import { HTML_REPORT_CSP } from "./services/session-export.js";

function authHeaders(token: string) {
  return {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };
}

describe("Hub Session Interactive HTML Replay Export (`html_report`)", () => {
  const hubs: HubServer[] = [];

  afterEach(async () => {
    for (const h of hubs.splice(0).reverse()) {
      await h.stop();
    }
  });

  async function createTestHub() {
    const apiToken = "nous_test_html_replay_token";
    const hub = new HubServer({
      dbPath: ":memory:",
      port: 0,
      apiToken,
      networkBoundary: "lan_with_relay",
      anomalyScanIntervalMs: 0,
      outboxPollMs: 25,
    });
    hubs.push(hub);
    const started = await hub.start();

    hub.orchestrator.upsertNode({
      id: "node-1",
      name: "Test Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk-node-1",
      capabilities: {
        acpProviders: ["claude-acp"],
        agentBrowser: false,
        herdrCore: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: ["/tmp"],
      status: "online",
    });

    const bot = hub.orchestrator.createBot({
      id: "bot-main",
      name: "Maintainer",
      defaultNodeId: "node-1",
      defaultProvider: "claude-acp",
      defaultModel: "claude-sonnet-4-5",
      homeDir: "/tmp/maintainer",
      permissionPolicy: "L1",
    });

    return { hub, baseUrl: started.baseUrl, apiToken, bot };
  }

  it("renders valid zero-network HTML5 replay with strict CSP, full XSS neutralization, and complete secret redaction across rollover chains", async () => {
    const { hub, baseUrl, apiToken, bot } = await createTestHub();

    const secretSk = "sk-proj-superSecretKeyValue1234567890";
    const secretBearer = "Bearer superSecretBearerToken9876543210";
    const secretExtcb = "extcb_a1b2c3d4e5f60718293a4b5c6d7e8f90";
    const secretFeishu = "FEISHU_APP_SECRET=fs_secret_value_123456789";

    const xssScript = "<script>alert(1)</script>";
    const xssBreakout = "</script><script>window.__xss=1</script>";
    const xssImg = '<img src=x onerror=alert(1)>';

    const gen1 = hub.orchestrator.createSession({
      botId: bot.id,
      title: `Audit ${xssScript} ${secretSk}`,
      branchName: "feat/html-replay",
    });

    const now = Date.now();
    hub.coreDb.db
      .prepare(
        `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, created_at)
         VALUES
           ('ev_h1_u', ?, 1, 1, 'user_msg', ?, ?),
           ('ev_h1_tc', ?, 1, 1, 'tool_call', ?, ?),
           ('ev_h1_tr', ?, 1, 1, 'tool_result', ?, ?),
           ('ev_h1_a', ?, 1, 1, 'assistant_final', ?, ?),
           ('ev_h1_cp', ?, 1, 1, 'checkpoint', ?, ?)`,
      )
      .run(
        gen1.id,
        JSON.stringify({ text: `Check ${xssImg} with ${secretBearer}` }),
        now - 10_000,
        gen1.id,
        JSON.stringify({
          callId: "call_1",
          name: "run_command",
          input: { cmd: `echo ${secretFeishu} ${xssScript}` },
        }),
        now - 9_000,
        gen1.id,
        JSON.stringify({
          callId: "call_1",
          output: `callback=${secretExtcb}\n${xssBreakout}\n${xssImg}`,
          isError: false,
          durationMs: 142,
        }),
        now - 8_000,
        gen1.id,
        JSON.stringify({
          finalText: [
            "## Summary Table",
            "",
            "| Key | Value |",
            "| --- | --- |",
            `| Attack | ${xssScript} |`,
            `| Link | [bad](javascript:alert(1)) |`,
            `| RemoteImg | ![pixel](https://evil.example.com/track.png) |`,
            "",
            "```ts",
            `const token = "${secretSk}";`,
            "```",
          ].join("\n"),
        }),
        now - 7_000,
        gen1.id,
        JSON.stringify({ turnIndex: 1, commitOid: "1234567890abcdef", filesChanged: 3 }),
        now - 6_500,
      );

    // Gen 2 rollover segment
    const gen2 = hub.orchestrator.createSession({
      botId: bot.id,
      title: "Replay Report Gen2",
      branchName: "feat/html-replay",
    });
    hub.coreDb.db
      .prepare(
        "UPDATE sessions SET rolled_over_to = ?, status = 'closed', turn_count = 1, total_input_tokens = 120000, total_cached_tokens = 90000, total_output_tokens = 8000 WHERE id = ?",
      )
      .run(gen2.id, gen1.id);
    hub.coreDb.db
      .prepare(
        `UPDATE sessions
         SET edge_kind = 'rollover', logical_lane_id = ?, parent_session_id = ?, root_session_id = ?,
             continuity_brief = ?, turn_count = 1, total_input_tokens = 40000, total_cached_tokens = 30000, total_output_tokens = 4000
         WHERE id = ?`,
      )
      .run(gen1.id, gen1.id, gen1.id, `Continuity note ${secretExtcb} ${xssImg}`, gen2.id);
    hub.coreDb.db
      .prepare(
        `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, created_at)
         VALUES ('ev_h2_a', ?, 2, 1, 'assistant_final', ?, ?)`,
      )
      .run(gen2.id, JSON.stringify({ finalText: "All checks passed cleanly." }), now - 1000);

    const res = await fetch(
      `${baseUrl}/api/v1/sessions/${gen2.id}/export?format=html_report&includeRolloverChain=true`,
      { headers: authHeaders(apiToken) },
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="[a-zA-Z0-9._-]+-replay\.html"$/);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");

    const html = await res.text();

    // 1. Valid HTML5 & exact zero-network CSP
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html).toContain(
      `<meta http-equiv="Content-Security-Policy" content="${HTML_REPORT_CSP}">`,
    );

    // 2. Zero external network resource URLs in script/link/img/css
    expect(html).not.toMatch(/<script\b[^>]*\bsrc=/i);
    expect(html).not.toMatch(/<link\b[^>]*\bhref=/i);
    expect(html).not.toMatch(/<img\b[^>]*\bsrc=["']?https?:/i);
    expect(html).not.toMatch(/url\(\s*["']?https?:/i);

    // 3. Full XSS neutralization
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("</script><script>");
    expect(html).not.toContain("<script>window.__xss=1</script>");
    expect(html).not.toContain("<img src=x onerror=alert(1)>");
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&lt;/script&gt;&lt;script&gt;window.__xss=1&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");

    // 4. Full secret redaction across ALL fields
    expect(html).not.toContain(secretSk);
    expect(html).not.toContain("superSecretBearerToken9876543210");
    expect(html).not.toContain(secretExtcb);
    expect(html).not.toContain("fs_secret_value_123456789");
    expect(html).toContain("[REDACTED_SECRET]");

    // 5. Rich interactive replay structure
    expect(html).toContain('id="replay-theme-toggle"');
    expect(html).toContain('id="filter-show-tools"');
    expect(html).toContain('id="filter-only-final"');
    expect(html).toContain('id="filter-expand-tools"');
    expect(html).toContain("Generation 1");
    expect(html).toContain("Generation 2");
    expect(html).toContain('<details class="tool-card"');
    expect(html).toContain("142ms");
    expect(html).toContain("@media print");
    expect(html).toContain("All checks passed cleanly.");
  });
});
