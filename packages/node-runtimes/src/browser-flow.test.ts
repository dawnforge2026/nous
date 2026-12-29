import { createServer, type Server } from "node:http";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { BrowserFlow } from "@nous/protocol";
import { BrowserBridge, BrowserGuardError } from "./browser-bridge.js";
import { findBrowserExecutable, resolveAgentBrowserBinary } from "./doctor.js";

const AB_BIN = resolveAgentBrowserBinary();
const CHROME_BIN = findBrowserExecutable();
const HAS_LIVE_BROWSER = Boolean(AB_BIN && CHROME_BIN);

function buildFlowFixtureHtml(opts: { driftSubmit?: boolean; hideModal?: boolean } = {}): string {
  const submitId = opts.driftSubmit ? "filter-submit-v2" : "filter-submit";
  const submitLabel = opts.driftSubmit ? "Run Filter V2" : "Apply Filter";
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Nous Flow Fixture</title></head>
<body>
  ${
    opts.hideModal
      ? ""
      : `<div id="promo-modal" role="dialog">
    <span>Welcome Banner</span>
    <button id="promo-dismiss" data-testid="promo-close" type="button">Dismiss Modal</button>
  </div>`
  }
  <form id="filter-form">
    <input id="search-input" data-testid="search-box" type="text" aria-label="Search" />
    <select id="category-select" aria-label="Category">
      <option value="all">All</option>
      <option value="core">Core</option>
      <option value="edge">Edge</option>
    </select>
    <input id="secret-password" type="password" aria-label="Password" value="InitialSecret#1" />
    <button id="${submitId}" data-testid="${submitId}" type="submit">${submitLabel}</button>
  </form>
  <div id="summary-banner">Total=4 | Query=</div>
  <table id="data-table">
    <tbody id="data-tbody"></tbody>
  </table>
  <script>
    const ROWS = [
      { id: 1, title: "Alpha Core 1", category: "core", href: "/item/1?token=secret_row_tok_1" },
      { id: 2, title: "Beta Edge 2", category: "edge", href: "/item/2?token=secret_row_tok_2" },
      { id: 3, title: "Alpha Core 3", category: "core", href: "/item/3?token=secret_row_tok_3" },
      { id: 4, title: "Gamma Edge 4", category: "edge", href: "/item/4?token=secret_row_tok_4" },
    ];
    let filtered = ROWS.slice();
    function render(q) {
      document.getElementById("data-tbody").innerHTML = filtered.map((r) =>
        '<tr><td><a class="row-link" href="' + r.href + '">' + r.title + '</a></td><td>' + r.category + '</td></tr>'
      ).join("");
      document.getElementById("summary-banner").textContent = "Total=" + filtered.length + " | Query=" + (q || "");
    }
    const dismissBtn = document.getElementById("promo-dismiss");
    if (dismissBtn) {
      dismissBtn.addEventListener("click", () => {
        const m = document.getElementById("promo-modal");
        if (m) m.remove();
      });
    }
    document.getElementById("filter-form").addEventListener("submit", (ev) => {
      ev.preventDefault();
      const q = (document.getElementById("search-input").value || "").trim().toLowerCase();
      const cat = document.getElementById("category-select").value;
      filtered = ROWS.filter((r) => {
        if (cat !== "all" && r.category !== cat) return false;
        if (q && !r.title.toLowerCase().includes(q)) return false;
        return true;
      });
      render(q);
    });
    render("");
  </script>
</body>
</html>`;
}

describe.skipIf(!HAS_LIVE_BROWSER)("BrowserFlow Runner & Trajectory Compiler (PR-3 live CDP)", () => {
  let server: Server;
  let baseUrl = "";
  let workRoot = "";
  const bridges: BrowserBridge[] = [];

  beforeAll(async () => {
    const rawRoot = join(
      tmpdir(),
      `nous-flow-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    mkdirSync(rawRoot, { recursive: true });
    workRoot = realpathSync(rawRoot);

    server = createServer((req, res) => {
      const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
      const driftSubmit = parsed.searchParams.get("drift") === "1";
      const hideModal = parsed.searchParams.get("nomodal") === "1";
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(buildFlowFixtureHtml({ driftSubmit, hideModal }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    for (const b of bridges.splice(0)) {
      await b.dispose().catch(() => undefined);
    }
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const makeBridge = (name: string) => {
    let cliSpawns = 0;
    const profilesDir = join(workRoot, name);
    mkdirSync(profilesDir, { recursive: true });
    const bridge = new BrowserBridge({
      binaryPath: AB_BIN!,
      profilesDir,
      enableCdpHotChannel: true,
      onCliSpawn: () => {
        cliSpawns += 1;
      },
    });
    bridges.push(bridge);
    return {
      bridge,
      getSpawns: () => cliSpawns,
      resetSpawns: () => {
        cliSpawns = 0;
      },
    };
  };

  it("replays a parameterized BrowserFlow with 0 CLI spawns over CDP, supports multi-candidate locators & optional/dismiss_if_present skipping", async () => {
    const { bridge, getSpawns, resetSpawns } = makeBridge("happy");
    const lease = await bridge.acquireTabLease({
      profileId: "flow_happy",
      sessionId: "sess-flow-1",
      initialUrl: `${baseUrl}/`,
      allowedDomains: ["127.0.0.1"],
    });

    const flow: BrowserFlow = {
      slug: "filter-fixture",
      name: "Filter Fixture",
      description: "0-LLM deterministic filter workflow",
      version: 1,
      allowedDomains: ["127.0.0.1"],
      inputs: [
        { key: "query", label: "Query", type: "string", required: true },
        { key: "cat", label: "Category", type: "select", options: ["all", "core", "edge"], defaultValue: "core" },
      ],
      steps: [
        { id: "open", op: "open", url: `${baseUrl}/?q={{inputs.query}}` },
        {
          id: "dismiss",
          op: "dismiss_if_present",
          locators: ["#does-not-exist", '[data-testid="promo-close"]'],
          timeoutMs: 800,
        },
        {
          id: "optional-skip",
          op: "click",
          locators: ["#non-existent-optional-banner"],
          optional: true,
          timeoutMs: 250,
        },
        {
          id: "fill-query",
          op: "fill",
          locators: ["#missing-input", 'role=textbox[name="Search"]'],
          value: "{{inputs.query}}",
        },
        {
          id: "select-cat",
          op: "select",
          locators: ["css=#category-select"],
          value: "{{inputs.cat}}",
          by: "value",
        },
        {
          id: "submit",
          op: "click",
          locators: ["#stale-btn-selector", 'text="Apply Filter"'],
        },
        {
          id: "wait-rows",
          op: "wait",
          waitMode: "selector",
          locators: ["#data-tbody tr a.row-link"],
          timeoutMs: 3_000,
        },
        {
          id: "summary",
          op: "text",
          locators: ["#summary-banner"],
          saveAs: "summary",
        },
        {
          id: "extract-rows",
          op: "extract",
          extract: {
            selector: "#data-tbody tr a.row-link",
            fields: ["text", "href"],
            limit: 10,
            maxFieldChars: 200,
          },
          saveAs: "rows",
        },
        {
          id: "extract-pw",
          op: "extract",
          extract: {
            selector: "#secret-password",
            fields: ["value"],
            limit: 1,
            maxFieldChars: 100,
          },
          saveAs: "pw",
        },
      ],
      assertions: [
        { type: "url_contains", value: "q={{inputs.query}}" },
        { type: "selector_visible", locators: ["#summary-banner"] },
        { type: "selector_hidden", locators: ["#promo-modal"] },
        { type: "text_contains", value: "Total=2", locators: ["#summary-banner"] },
        { type: "extracted_min_rows", key: "rows", min: 2 },
      ],
      tags: ["test"],
      selfHealCount: 0,
    };

    // Warm CDP URL cache once with a get_url call, then verify 0 CLI spawns on full replay!
    await bridge.executeAction({ leaseId: lease.leaseId, action: "get_url" });
    resetSpawns();

    const res = await bridge.runFlow({
      leaseId: lease.leaseId,
      flow,
      inputs: { query: "alpha", cat: "core" },
    });

    expect(res.status).toBe("completed");
    expect(res.stepsExecuted).toBe(flow.steps.length);
    expect(res.assertionsPassed).toBe(5);
    expect(res.outputs.summary).toBe("Total=2 | Query=alpha");
    expect(Array.isArray(res.outputs.rows)).toBe(true);
    expect((res.outputs.rows as Array<{ href: string }>).length).toBe(2);
    expect((res.outputs.rows as Array<{ href: string }>)[0]?.href).toContain("[REDACTED]");
    expect((res.outputs.pw as Array<{ value: string }>)[0]?.value).toBe("[REDACTED]");
    expect(res.stateSummary.hotChannelOps).toBeGreaterThan(0);
    expect(res.stateSummary.cliFallbackOps).toBe(0);
    expect(getSpawns()).toBe(0);

    // Verify dismiss_if_present skips cleanly when modal is absent
    resetSpawns();
    const resNoModal = await bridge.runFlow({
      leaseId: lease.leaseId,
      flow: {
        ...flow,
        steps: [
          { id: "open", op: "open", url: `${baseUrl}/?nomodal=1&q={{inputs.query}}` },
          ...flow.steps.slice(1),
        ],
      },
      inputs: { query: "alpha", cat: "core" },
    });
    expect(resNoModal.status).toBe("completed");
    expect(getSpawns()).toBe(0);
  }, 45_000);

  it("returns needs_heal with exact failedStepIndex & redacted snapshot on UI drift, and fails hard on BROWSER_DOMAIN_BLOCKED", async () => {
    const { bridge } = makeBridge("drift-and-security");
    const lease = await bridge.acquireTabLease({
      profileId: "flow_drift",
      sessionId: "sess-drift-1",
      initialUrl: `${baseUrl}/?drift=1`,
      allowedDomains: ["127.0.0.1"],
    });

    const driftedFlow: BrowserFlow = {
      slug: "drifted-flow",
      name: "Drifted Flow",
      description: "",
      version: 1,
      allowedDomains: ["127.0.0.1"],
      inputs: [],
      steps: [
        { id: "open", op: "open", url: `${baseUrl}/?drift=1` },
        { id: "fill", op: "fill", locators: ["#search-input"], value: "alpha" },
        { id: "submit", op: "click", locators: ["#filter-submit", 'text="Apply Filter"'] },
        { id: "summary", op: "text", locators: ["#summary-banner"], saveAs: "summary" },
      ],
      assertions: [],
      tags: [],
      selfHealCount: 0,
    };

    const driftRes = await bridge.runFlow({
      leaseId: lease.leaseId,
      flow: driftedFlow,
    });
    expect(driftRes.status).toBe("needs_heal");
    expect(driftRes.failedStepIndex).toBe(2);
    expect(driftRes.failedStep?.id).toBe("submit");
    expect(driftRes.triedLocators).toEqual(["#filter-submit", 'text="Apply Filter"']);
    expect(driftRes.snapshot).toContain("Run Filter V2");

    // Heal step 2 and resume from startStepIndex=2
    const healedFlow: BrowserFlow = {
      ...driftedFlow,
      version: 2,
      selfHealCount: 1,
      steps: driftedFlow.steps.map((s, idx) =>
        idx === 2 ? { ...s, locators: ['[data-testid="filter-submit-v2"]', "#filter-submit-v2"] } : s,
      ),
    };
    const resumed = await bridge.runFlow({
      leaseId: lease.leaseId,
      flow: healedFlow,
      startStepIndex: 2,
    });
    expect(resumed.status).toBe("completed");
    expect(resumed.outputs.summary).toBe("Total=2 | Query=alpha");

    // Security block MUST NOT downgrade to needs_heal!
    const evilFlow: BrowserFlow = {
      ...driftedFlow,
      allowedDomains: ["example.com"],
      steps: [{ id: "open-evil", op: "open", url: "https://example.com/" }],
    };
    await expect(
      bridge.runFlow({ leaseId: lease.leaseId, flow: evilFlow }),
    ).rejects.toThrow(BrowserGuardError);
  }, 45_000);

  it("triggers immediate Hard-Stop (status: paused) when pauseLease is called mid-flow", async () => {
    const { bridge } = makeBridge("pause");
    const lease = await bridge.acquireTabLease({
      profileId: "flow_pause",
      sessionId: "sess-pause-1",
      initialUrl: `${baseUrl}/`,
      allowedDomains: ["127.0.0.1"],
    });

    const slowFlow: BrowserFlow = {
      slug: "pause-test",
      name: "Pause Test",
      description: "",
      version: 1,
      allowedDomains: ["127.0.0.1"],
      inputs: [],
      steps: [
        { id: "s1", op: "url", saveAs: "u1" },
        { id: "s2", op: "sleep", timeoutMs: 5_000 },
        { id: "s3", op: "click", locators: ["#promo-dismiss"] },
      ],
      assertions: [],
      tags: [],
      selfHealCount: 0,
    };

    const timer = setTimeout(() => {
      bridge.pauseLease(lease.leaseId, "to_pause_99");
    }, 150);

    try {
      const res = await bridge.runFlow({ leaseId: lease.leaseId, flow: slowFlow });
      expect(res.status).toBe("paused");
      expect(res.takeoverId).toBe("to_pause_99");
      expect(res.stepsExecuted).toBeLessThan(3);
      expect(res.stateSummary.paused).toBe(true);
    } finally {
      clearTimeout(timer);
    }
  }, 30_000);

  it("records lease trajectory with ranked stable locators and redacts/parameterizes password fills", async () => {
    const { bridge } = makeBridge("compiler");
    const lease = await bridge.acquireTabLease({
      profileId: "flow_compile",
      sessionId: "sess-compile-1",
      initialUrl: `${baseUrl}/`,
      allowedDomains: ["127.0.0.1"],
    });

    await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "open",
      target: `${baseUrl}/`,
      observe: false,
    });
    await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "click",
      target: "#promo-dismiss",
      observe: false,
    });
    await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "fill",
      target: "#search-input",
      value: "alpha",
      observe: false,
    });
    await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "fill",
      target: "#secret-password",
      value: "SuperSecretPassword!999",
      observe: false,
    });
    await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "click",
      target: "#filter-submit",
      observe: false,
    });

    // Ensure raw password is NOT even in the in-memory trajectory buffer
    const rawTrajectory = JSON.stringify(bridge.getLeaseTrajectory(lease.leaseId));
    expect(rawTrajectory).not.toContain("SuperSecretPassword!999");

    const compiled = await bridge.compileRecordedTrajectory({
      leaseId: lease.leaseId,
      slug: "recorded-dashboard-flow",
      name: "Recorded Dashboard Flow",
    });

    expect(compiled.flow.slug).toBe("recorded-dashboard-flow");
    expect(compiled.compiledStepCount).toBe(5);
    expect(compiled.parameterizedInputs.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(compiled.flow)).not.toContain("SuperSecretPassword!999");

    // Stable locators ranked with [data-testid] first
    const dismissStep = compiled.flow.steps[1];
    expect(dismissStep?.locators?.[0]).toBe('[data-testid="promo-close"]');
    expect(dismissStep?.locators).toContain("#promo-dismiss");

    const pwStep = compiled.flow.steps[3];
    expect(pwStep?.op).toBe("fill");
    expect(pwStep?.value).toMatch(/^\{\{inputs\.[a-zA-Z_][a-zA-Z0-9_-]*\}\}$/);
  }, 45_000);
});
