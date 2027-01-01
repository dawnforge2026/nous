import { createServer, type Server } from "node:http";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserFlow } from "@nous/protocol";
import { BrowserBridge } from "../src/browser-bridge.js";
import { findBrowserExecutable, resolveAgentBrowserBinary } from "../src/doctor.js";

export interface BrowserBenchWorkflowMetrics {
  mode:
    | "legacy_step_by_step"
    | "pr1_cli_code_mode"
    | "pr2_cdp_hot_code_mode"
    | "pr3_compiled_flow_0llm";
  wallClockMs: number;
  opsExecuted: number;
  avgMsPerOp: number;
  cliSpawns: number;
  hotChannelOps: number;
  cliFallbackOps: number;
  extractedRows: number;
}

export interface BrowserBenchCompiledFlowMetrics {
  replay: BrowserBenchWorkflowMetrics & {
    llmTurns: 0;
    assertionsPassed: number;
  };
  speedupVsLegacy: number;
  speedupVsCliCodeMode: number;
  speedupVsCdpHotCodeMode: number;
  selfHeal: {
    driftDetectedStatus: "needs_heal";
    failedStepIndex: number;
    driftDetectMs: number;
    snapshotChars: number;
    healedVersion: number;
    healedReplayStatus: "completed";
    healedReplayMs: number;
    healedCliSpawns: number;
    healedHotChannelOps: number;
    healedExtractedRows: number;
  };
}

export interface BrowserBenchConcurrentMetrics {
  mode: "serialized_cli" | "pr2_shared_read_cdp";
  rounds: number;
  tabs: number;
  totalOps: number;
  wallClockMs: number;
  opsPerSec: number;
  cliSpawns: number;
  hotChannelOps: number;
  cliFallbackOps: number;
}

export interface BrowserBenchAcquireMetrics {
  coldAcquireMs: number;
  coldCliSpawns: number;
  coldSnapshotChars: number;
  warmAcquireMs: number;
  warmCliSpawns: number;
  warmSnapshotChars: number;
}

export interface BrowserBenchmarkReport {
  timestamp: string;
  platform: string;
  arch: string;
  nodeVersion: string;
  agentBrowserBinary: string;
  chromeBinary: string;
  scenarioA: {
    legacy: BrowserBenchWorkflowMetrics;
    cliCodeMode: BrowserBenchWorkflowMetrics;
    cdpHotCodeMode: BrowserBenchWorkflowMetrics;
    speedupVsLegacy: number;
    speedupVsCliCodeMode: number;
  };
  scenarioB: {
    serializedCli: BrowserBenchConcurrentMetrics;
    sharedReadCdp: BrowserBenchConcurrentMetrics;
    speedup: number;
  };
  scenarioC: BrowserBenchAcquireMetrics;
  scenarioD: BrowserBenchCompiledFlowMetrics;
}

export interface RunBrowserBenchmarkOptions {
  /** Number of concurrent 2-tab read waves in Scenario B (default: 5). */
  rounds?: number;
  /** Optional explicit agent-browser binary path. */
  binaryPath?: string;
}

function buildFixtureHtml(tabTag: string, driftSubmit = false): string {
  const submitId = driftSubmit ? "filter-submit-v2" : "filter-submit";
  const submitLabel = driftSubmit ? "Run Filter V2" : "Apply Filter";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Nous Browser Bench (${tabTag})</title>
  <style>
    body { font-family: sans-serif; margin: 20px; }
    #promo-modal { padding: 12px; border: 2px solid #333; background: #fef3c7; margin-bottom: 12px; }
    table { border-collapse: collapse; width: 100%; margin-top: 12px; }
    td, th { border: 1px solid #ddd; padding: 4px 8px; }
  </style>
</head>
<body>
  <div id="promo-modal" role="dialog">
    <span>Welcome Banner (${tabTag})</span>
    <button id="promo-dismiss" data-testid="promo-dismiss" type="button">Dismiss Modal</button>
  </div>
  <form id="filter-form">
    <input id="search-input" data-testid="search-input" type="text" placeholder="Filter rows..." aria-label="Search" />
    <select id="category-select" aria-label="Category">
      <option value="all">All</option>
      <option value="core">Core</option>
      <option value="edge">Edge</option>
    </select>
    <input id="secret-password" type="password" value="BenchTopSecret#2026" aria-label="Password" />
    <button id="${submitId}" data-testid="${submitId}" type="submit">${submitLabel}</button>
  </form>
  <div id="summary-banner">Tab=${tabTag} | Total=30 | Page=1</div>
  <button id="next-page" type="button">Next Page</button>
  <table id="data-table">
    <thead><tr><th>ID</th><th>Title</th><th>Category</th></tr></thead>
    <tbody id="data-tbody"></tbody>
  </table>
  <script>
    const TAB_TAG = ${JSON.stringify(tabTag)};
    const ALL_ROWS = Array.from({ length: 30 }, (_, idx) => ({
      id: idx + 1,
      title: TAB_TAG + " Item #" + (idx + 1) + (idx % 2 === 0 ? " alpha" : " beta"),
      category: idx % 2 === 0 ? "core" : "edge",
      href: "/item/" + (idx + 1) + "?tab=" + TAB_TAG + "&token=secret_bench_tok_" + (idx + 1),
    }));
    let currentPage = 1;
    let filtered = ALL_ROWS.slice();

    function renderTable() {
      const tbody = document.getElementById("data-tbody");
      const start = (currentPage - 1) * 15;
      const slice = filtered.slice(start, start + 15);
      tbody.innerHTML = slice.map((row) =>
        '<tr data-row-id="' + row.id + '">' +
        '<td>' + row.id + '</td>' +
        '<td><a class="row-link" href="' + row.href + '">' + row.title + '</a></td>' +
        '<td>' + row.category + '</td>' +
        '</tr>'
      ).join("");
      document.getElementById("summary-banner").textContent =
        "Tab=" + TAB_TAG + " | Total=" + filtered.length + " | Page=" + currentPage;
    }

    document.getElementById("promo-dismiss").addEventListener("click", () => {
      const m = document.getElementById("promo-modal");
      if (m) m.remove();
    });

    document.getElementById("filter-form").addEventListener("submit", (ev) => {
      ev.preventDefault();
      const q = (document.getElementById("search-input").value || "").trim().toLowerCase();
      const cat = document.getElementById("category-select").value;
      filtered = ALL_ROWS.filter((r) => {
        if (cat !== "all" && r.category !== cat) return false;
        if (q && !r.title.toLowerCase().includes(q)) return false;
        return true;
      });
      currentPage = 1;
      renderTable();
    });

    document.getElementById("next-page").addEventListener("click", () => {
      currentPage = currentPage === 1 ? 2 : 1;
      renderTable();
    });

    renderTable();
  </script>
</body>
</html>`;
}

async function startFixtureServer(): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer((req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const tabTag = parsed.searchParams.get("tab") || "A";
    const driftSubmit = parsed.searchParams.get("drift") === "1";
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(buildFixtureHtml(tabTag, driftSubmit));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

const SCENARIO_A_SCRIPT = (pageUrl: string): string => `
  await page.open(${JSON.stringify(pageUrl)});
  const curUrl = await page.url();
  let modalDismissed = false;
  if (await page.exists("#promo-dismiss", 1000)) {
    await page.click("#promo-dismiss");
    modalDismissed = true;
  }
  await page.fill("#search-input", "alpha");
  await page.select("#category-select", "core", { by: "value" });
  await page.click("#filter-submit");
  await page.waitFor({ selector: "#data-tbody tr a.row-link", timeoutMs: 5000 });
  const summary = await page.text("#summary-banner");
  const rows = await page.extract({
    selector: "#data-tbody tr a.row-link",
    fields: ["text", "href"],
    limit: 30,
  });
  const pw = await page.extract({
    selector: "#secret-password",
    fields: ["value"],
    limit: 1,
  });
  return { curUrl, modalDismissed, summary, rows, pw };
`;

export async function runBrowserBenchmark(
  opts: RunBrowserBenchmarkOptions = {},
): Promise<BrowserBenchmarkReport> {
  const abBin = opts.binaryPath ?? resolveAgentBrowserBinary();
  const chromeBin = findBrowserExecutable();
  if (!abBin) {
    throw new Error("agent-browser binary not found; run `pnpm install` or `nous doctor` first.");
  }
  if (!chromeBin) {
    throw new Error("Chromium/Chrome executable not found on this machine.");
  }

  const rounds = Math.max(1, Math.min(20, Math.trunc(opts.rounds ?? 5)));
  const rawRoot = join(
    tmpdir(),
    `nous-browser-bench-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  mkdirSync(rawRoot, { recursive: true });
  const workRoot = realpathSync(rawRoot);
  const { server, baseUrl } = await startFixtureServer();

  const bridges: BrowserBridge[] = [];
  const makeBridge = (subDir: string, enableCdpHotChannel: boolean) => {
    let spawnCount = 0;
    const profilesDir = join(workRoot, subDir);
    mkdirSync(profilesDir, { recursive: true });
    const bridge = new BrowserBridge({
      binaryPath: abBin,
      profilesDir,
      enableCdpHotChannel,
      onCliSpawn: () => {
        spawnCount += 1;
      },
    });
    bridges.push(bridge);
    return {
      bridge,
      getSpawns: () => spawnCount,
      resetSpawns: () => {
        spawnCount = 0;
      },
    };
  };

  try {
    const pageUrlA = `${baseUrl}/?tab=A`;
    const pageUrlB = `${baseUrl}/?tab=B`;

    // =========================================================================
    // Scenario C: Cold & Warm acquire + initialSnapshot (also warms Chrome binary cache)
    // =========================================================================
    const scenC = makeBridge("scen-c", true);
    const profC = `bench_c_${Date.now().toString(36)}`;

    scenC.resetSpawns();
    const coldT0 = performance.now();
    const coldAcq = await scenC.bridge.acquireTabLeaseWithSnapshot({
      profileId: profC,
      sessionId: "bench-c-1",
      initialUrl: pageUrlA,
      includeInitialSnapshot: true,
    });
    const coldAcquireMs = Math.max(1, Math.round(performance.now() - coldT0));
    const coldCliSpawns = scenC.getSpawns();
    const coldSnapshotChars = coldAcq.initialSnapshot?.length ?? 0;

    scenC.resetSpawns();
    const warmT0 = performance.now();
    const warmAcq = await scenC.bridge.acquireTabLeaseWithSnapshot({
      profileId: profC,
      sessionId: "bench-c-2",
      initialUrl: pageUrlB,
      includeInitialSnapshot: true,
    });
    const warmAcquireMs = Math.max(1, Math.round(performance.now() - warmT0));
    const warmCliSpawns = scenC.getSpawns();
    const warmSnapshotChars = warmAcq.initialSnapshot?.length ?? 0;

    await scenC.bridge.releaseTabLease(coldAcq.lease.leaseId, false);
    await scenC.bridge.releaseTabLease(warmAcq.lease.leaseId, true);

    // =========================================================================
    // Scenario A: 10-op conditional workflow
    //   1) Legacy step-by-step actions (CLI)
    //   2) PR-1 CLI Code-Mode (1 script, CDP hot channel OFF)
    //   3) PR-2 CDP Hot-Channel Code-Mode (1 script, CDP hot channel ON)
    // =========================================================================
    const scenALegacy = makeBridge("scen-a-legacy", false);
    const leaseLegacy = await scenALegacy.bridge.acquireTabLease({
      profileId: "bench_a_legacy",
      sessionId: "bench-a-legacy",
      initialUrl: pageUrlA,
      allowedDomains: ["127.0.0.1"],
    });
    scenALegacy.resetSpawns();
    const legT0 = performance.now();
    await scenALegacy.bridge.executeAction({
      leaseId: leaseLegacy.leaseId,
      action: "open",
      target: pageUrlA,
      observe: false,
    });
    await scenALegacy.bridge.executeAction({
      leaseId: leaseLegacy.leaseId,
      action: "get_url",
      observe: false,
    });
    await scenALegacy.bridge.executeAction({
      leaseId: leaseLegacy.leaseId,
      action: "wait",
      waitMode: "selector",
      target: "#promo-dismiss",
      waitState: "visible",
      timeoutMs: 1000,
    });
    await scenALegacy.bridge.executeAction({
      leaseId: leaseLegacy.leaseId,
      action: "click",
      target: "#promo-dismiss",
      observe: false,
    });
    await scenALegacy.bridge.executeAction({
      leaseId: leaseLegacy.leaseId,
      action: "fill",
      target: "#search-input",
      value: "alpha",
      observe: false,
    });
    await scenALegacy.bridge.executeAction({
      leaseId: leaseLegacy.leaseId,
      action: "select",
      target: "#category-select",
      value: "core",
      by: "value",
      observe: false,
    });
    await scenALegacy.bridge.executeAction({
      leaseId: leaseLegacy.leaseId,
      action: "click",
      target: "#filter-submit",
      observe: false,
    });
    await scenALegacy.bridge.executeAction({
      leaseId: leaseLegacy.leaseId,
      action: "wait",
      waitMode: "selector",
      target: "#data-tbody tr a.row-link",
      timeoutMs: 5000,
    });
    await scenALegacy.bridge.executeAction({
      leaseId: leaseLegacy.leaseId,
      action: "get_text",
      target: "#summary-banner",
    });
    const legExtract = await scenALegacy.bridge.executeAction({
      leaseId: leaseLegacy.leaseId,
      action: "extract",
      extract: {
        selector: "#data-tbody tr a.row-link",
        fields: ["text", "href"],
        limit: 30,
        maxFieldChars: 300,
      },
    });
    const legMs = Math.max(1, Math.round(performance.now() - legT0));
    const legacyMetrics: BrowserBenchWorkflowMetrics = {
      mode: "legacy_step_by_step",
      wallClockMs: legMs,
      opsExecuted: 10,
      avgMsPerOp: round2(legMs / 10),
      cliSpawns: scenALegacy.getSpawns(),
      hotChannelOps: 0,
      cliFallbackOps: 10,
      extractedRows: legExtract.extracted?.length ?? 0,
    };
    await scenALegacy.bridge.releaseTabLease(leaseLegacy.leaseId, true);

    // 2) PR-1 CLI Code-Mode (CDP hot channel OFF)
    const scenACli = makeBridge("scen-a-cli-cm", false);
    const leaseCliCm = await scenACli.bridge.acquireTabLease({
      profileId: "bench_a_cli_cm",
      sessionId: "bench-a-cli-cm",
      initialUrl: pageUrlA,
      allowedDomains: ["127.0.0.1"],
    });
    scenACli.resetSpawns();
    const cliCmT0 = performance.now();
    const cliCmRes = await scenACli.bridge.executeAction({
      leaseId: leaseCliCm.leaseId,
      action: "script",
      script: SCENARIO_A_SCRIPT(pageUrlA),
      finalObserve: "url",
    });
    const cliCmMs = Math.max(1, Math.round(performance.now() - cliCmT0));
    const cliCmData = cliCmRes.result as { rows?: unknown[] } | undefined;
    const cliCmOps = cliCmRes.stateSummary?.opsExecuted ?? 11;
    const cliCodeModeMetrics: BrowserBenchWorkflowMetrics = {
      mode: "pr1_cli_code_mode",
      wallClockMs: cliCmMs,
      opsExecuted: cliCmOps,
      avgMsPerOp: round2(cliCmMs / Math.max(1, cliCmOps)),
      cliSpawns: scenACli.getSpawns(),
      hotChannelOps: cliCmRes.stateSummary?.hotChannelOps ?? 0,
      cliFallbackOps: cliCmRes.stateSummary?.cliFallbackOps ?? cliCmOps,
      extractedRows: cliCmData?.rows?.length ?? 0,
    };
    await scenACli.bridge.releaseTabLease(leaseCliCm.leaseId, true);

    // 3) PR-2 CDP Hot-Channel Code-Mode (CDP hot channel ON)
    const scenAHot = makeBridge("scen-a-hot-cm", true);
    const leaseHotCm = await scenAHot.bridge.acquireTabLease({
      profileId: "bench_a_hot_cm",
      sessionId: "bench-a-hot-cm",
      initialUrl: pageUrlA,
      allowedDomains: ["127.0.0.1"],
    });
    scenAHot.resetSpawns();
    const hotCmT0 = performance.now();
    const hotCmRes = await scenAHot.bridge.executeAction({
      leaseId: leaseHotCm.leaseId,
      action: "script",
      script: SCENARIO_A_SCRIPT(pageUrlA),
      finalObserve: "url",
    });
    const hotCmMs = Math.max(1, Math.round(performance.now() - hotCmT0));
    const hotCmData = hotCmRes.result as { rows?: unknown[]; pw?: Array<{ value: string }> } | undefined;
    if (hotCmData?.pw?.[0]?.value !== "[REDACTED]") {
      throw new Error("Benchmark invariant failed: password input was not redacted over CDP hot channel");
    }
    const hotCmOps = hotCmRes.stateSummary?.opsExecuted ?? 11;
    const cdpHotMetrics: BrowserBenchWorkflowMetrics = {
      mode: "pr2_cdp_hot_code_mode",
      wallClockMs: hotCmMs,
      opsExecuted: hotCmOps,
      avgMsPerOp: round2(hotCmMs / Math.max(1, hotCmOps)),
      cliSpawns: scenAHot.getSpawns(),
      hotChannelOps: hotCmRes.stateSummary?.hotChannelOps ?? 0,
      cliFallbackOps: hotCmRes.stateSummary?.cliFallbackOps ?? 0,
      extractedRows: hotCmData?.rows?.length ?? 0,
    };
    await scenAHot.bridge.releaseTabLease(leaseHotCm.leaseId, true);

    // =========================================================================
    // Scenario B: Same-profile 2-tab concurrent read extraction
    //   1) Serialized CLI baseline (enableCdpHotChannel: false)
    //   2) PR-2 Shared-Read CDP Hot Channel (enableCdpHotChannel: true)
    // =========================================================================
    const runConcurrentReadBench = async (
      subDir: string,
      enableCdpHotChannel: boolean,
    ): Promise<BrowserBenchConcurrentMetrics> => {
      const ctx = makeBridge(subDir, enableCdpHotChannel);
      const profileId = `bench_b_${enableCdpHotChannel ? "hot" : "cli"}`;
      const lease1 = await ctx.bridge.acquireTabLease({
        profileId,
        sessionId: `${profileId}-s1`,
        initialUrl: pageUrlA,
        allowedDomains: ["127.0.0.1"],
      });
      const lease2 = await ctx.bridge.acquireTabLease({
        profileId,
        sessionId: `${profileId}-s2`,
        initialUrl: pageUrlB,
        allowedDomains: ["127.0.0.1"],
      });

      ctx.resetSpawns();
      let hotOps = 0;
      let fallbackOps = 0;

      const readTab = async (leaseId: string) => {
        const r1 = await ctx.bridge.executeAction({
          leaseId,
          action: "extract",
          extract: {
            selector: "#data-tbody tr a.row-link",
            fields: ["text", "href"],
            limit: 30,
            maxFieldChars: 300,
          },
        });
        const r2 = await ctx.bridge.executeAction({
          leaseId,
          action: "get_url",
        });
        const r3 = await ctx.bridge.executeAction({
          leaseId,
          action: "get_text",
          target: "#summary-banner",
        });
        for (const r of [r1, r2, r3]) {
          hotOps += r.stateSummary?.hotChannelOps ?? 0;
          fallbackOps += r.stateSummary?.cliFallbackOps ?? 0;
        }
      };

      const t0 = performance.now();
      for (let i = 0; i < rounds; i += 1) {
        await Promise.all([readTab(lease1.leaseId), readTab(lease2.leaseId)]);
      }
      const wallClockMs = Math.max(1, Math.round(performance.now() - t0));
      const totalOps = rounds * 2 * 3;
      const cliSpawns = ctx.getSpawns();

      await ctx.bridge.releaseTabLease(lease1.leaseId, false);
      await ctx.bridge.releaseTabLease(lease2.leaseId, true);

      return {
        mode: enableCdpHotChannel ? "pr2_shared_read_cdp" : "serialized_cli",
        rounds,
        tabs: 2,
        totalOps,
        wallClockMs,
        opsPerSec: round2((totalOps / wallClockMs) * 1000),
        cliSpawns,
        hotChannelOps: hotOps,
        cliFallbackOps: fallbackOps,
      };
    };

    const serializedCli = await runConcurrentReadBench("scen-b-cli", false);
    const sharedReadCdp = await runConcurrentReadBench("scen-b-hot", true);

    // =========================================================================
    // Scenario D: PR-3 0-LLM Compiled Flow Replay + Single-Point Self-Heal
    // =========================================================================
    const scenDFlow = makeBridge("scen-d-flow", true);
    const leaseFlow = await scenDFlow.bridge.acquireTabLease({
      profileId: "bench_d_flow",
      sessionId: "bench-d-flow",
      initialUrl: pageUrlA,
      allowedDomains: ["127.0.0.1"],
    });
    // Warm CDP URL cache once so replay measures steady-state 0-CLI-spawn hot flow execution
    await scenDFlow.bridge.executeAction({ leaseId: leaseFlow.leaseId, action: "get_url" });

    const compiledFlowV1: BrowserFlow = {
      slug: "bench-filter-report",
      name: "Bench Filter Report",
      description: "0-LLM deterministic replay of Scenario A conditional workflow",
      version: 1,
      allowedDomains: ["127.0.0.1"],
      inputs: [
        { key: "query", label: "Search Query", type: "string", required: true },
        {
          key: "category",
          label: "Category",
          type: "select",
          options: ["all", "core", "edge"],
          defaultValue: "core",
        },
      ],
      steps: [
        { id: "open", op: "open", url: `${baseUrl}/?tab=A` },
        { id: "url", op: "url", saveAs: "curUrl" },
        {
          id: "dismiss-modal",
          op: "dismiss_if_present",
          locators: ['[data-testid="promo-dismiss"]', "#promo-dismiss"],
          timeoutMs: 1_000,
        },
        {
          id: "fill-search",
          op: "fill",
          locators: ['[data-testid="search-input"]', "#search-input"],
          value: "{{inputs.query}}",
        },
        {
          id: "select-category",
          op: "select",
          locators: ["#category-select"],
          value: "{{inputs.category}}",
          by: "value",
        },
        {
          id: "submit-filter",
          op: "click",
          locators: ['[data-testid="filter-submit"]', "#filter-submit", 'role=button[name="Apply Filter"]'],
        },
        {
          id: "wait-rows",
          op: "wait",
          waitMode: "selector",
          locators: ["#data-tbody tr a.row-link"],
          timeoutMs: 5_000,
        },
        {
          id: "read-summary",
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
            limit: 30,
            maxFieldChars: 300,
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
        { type: "url_contains", value: "tab=A" },
        { type: "selector_hidden", locators: ["#promo-modal"] },
        { type: "text_contains", value: "Total=15", locators: ["#summary-banner"] },
        { type: "extracted_min_rows", key: "rows", min: 15 },
      ],
      tags: ["benchmark"],
      selfHealCount: 0,
    };

    scenDFlow.resetSpawns();
    const flowT0 = performance.now();
    const flowRunRes = await scenDFlow.bridge.runFlow({
      leaseId: leaseFlow.leaseId,
      flow: compiledFlowV1,
      inputs: { query: "alpha", category: "core" },
      finalObserve: "none",
    });
    const flowMs = Math.max(1, Math.round(performance.now() - flowT0));
    if (flowRunRes.status !== "completed") {
      throw new Error(`Scenario D replay failed: expected completed, got ${flowRunRes.status}`);
    }
    const flowPw = flowRunRes.outputs.pw as Array<{ value?: string }> | undefined;
    if (flowPw?.[0]?.value !== "[REDACTED]") {
      throw new Error("Scenario D invariant failed: password input was not redacted");
    }
    const flowRows = Array.isArray(flowRunRes.outputs.rows) ? flowRunRes.outputs.rows.length : 0;
    const flowOps = flowRunRes.stateSummary.opsExecuted ?? compiledFlowV1.steps.length;
    const compiledReplayMetrics: BrowserBenchCompiledFlowMetrics["replay"] = {
      mode: "pr3_compiled_flow_0llm",
      llmTurns: 0,
      wallClockMs: flowMs,
      opsExecuted: flowOps,
      avgMsPerOp: round2(flowMs / Math.max(1, flowOps)),
      cliSpawns: scenDFlow.getSpawns(),
      hotChannelOps: flowRunRes.stateSummary.hotChannelOps ?? 0,
      cliFallbackOps: flowRunRes.stateSummary.cliFallbackOps ?? 0,
      extractedRows: flowRows,
      assertionsPassed: flowRunRes.assertionsPassed ?? 0,
    };

    // Mutate fixture DOM (`?drift=1`: #filter-submit -> #filter-submit-v2) -> verify needs_heal -> heal -> replay
    const driftedFlowV1: BrowserFlow = {
      ...compiledFlowV1,
      steps: compiledFlowV1.steps.map((s, idx) =>
        idx === 0 ? { ...s, url: `${baseUrl}/?tab=A&drift=1` } : s,
      ),
    };
    const driftT0 = performance.now();
    const driftRes = await scenDFlow.bridge.runFlow({
      leaseId: leaseFlow.leaseId,
      flow: driftedFlowV1,
      inputs: { query: "alpha", category: "core" },
      finalObserve: "none",
    });
    const driftDetectMs = Math.max(1, Math.round(performance.now() - driftT0));
    if (driftRes.status !== "needs_heal" || driftRes.failedStepIndex !== 5) {
      throw new Error(
        `Scenario D drift test failed: expected needs_heal at step 5, got ${driftRes.status} at step ${String(driftRes.failedStepIndex)}`,
      );
    }

    const healedFlowV2: BrowserFlow = {
      ...driftedFlowV1,
      version: 2,
      selfHealCount: 1,
      steps: driftedFlowV1.steps.map((s, idx) =>
        idx === 5
          ? {
              ...s,
              locators: ['[data-testid="filter-submit-v2"]', "#filter-submit-v2", 'role=button[name="Run Filter V2"]'],
            }
          : s,
      ),
    };

    scenDFlow.resetSpawns();
    const healReplayT0 = performance.now();
    const healReplayRes = await scenDFlow.bridge.runFlow({
      leaseId: leaseFlow.leaseId,
      flow: healedFlowV2,
      inputs: { query: "alpha", category: "core" },
      finalObserve: "none",
    });
    const healedReplayMs = Math.max(1, Math.round(performance.now() - healReplayT0));
    if (healReplayRes.status !== "completed") {
      throw new Error(`Scenario D healed replay failed: got ${healReplayRes.status}`);
    }
    const healedRows = Array.isArray(healReplayRes.outputs.rows) ? healReplayRes.outputs.rows.length : 0;
    const healedCliSpawns = scenDFlow.getSpawns();
    await scenDFlow.bridge.releaseTabLease(leaseFlow.leaseId, true);

    return {
      timestamp: new Date().toISOString(),
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      agentBrowserBinary: abBin,
      chromeBinary: chromeBin,
      scenarioA: {
        legacy: legacyMetrics,
        cliCodeMode: cliCodeModeMetrics,
        cdpHotCodeMode: cdpHotMetrics,
        speedupVsLegacy: round2(legacyMetrics.wallClockMs / Math.max(1, cdpHotMetrics.wallClockMs)),
        speedupVsCliCodeMode: round2(
          cliCodeModeMetrics.wallClockMs / Math.max(1, cdpHotMetrics.wallClockMs),
        ),
      },
      scenarioB: {
        serializedCli,
        sharedReadCdp,
        speedup: round2(serializedCli.wallClockMs / Math.max(1, sharedReadCdp.wallClockMs)),
      },
      scenarioC: {
        coldAcquireMs,
        coldCliSpawns,
        coldSnapshotChars,
        warmAcquireMs,
        warmCliSpawns,
        warmSnapshotChars,
      },
      scenarioD: {
        replay: compiledReplayMetrics,
        speedupVsLegacy: round2(
          legacyMetrics.wallClockMs / Math.max(1, compiledReplayMetrics.wallClockMs),
        ),
        speedupVsCliCodeMode: round2(
          cliCodeModeMetrics.wallClockMs / Math.max(1, compiledReplayMetrics.wallClockMs),
        ),
        speedupVsCdpHotCodeMode: round2(
          cdpHotMetrics.wallClockMs / Math.max(1, compiledReplayMetrics.wallClockMs),
        ),
        selfHeal: {
          driftDetectedStatus: "needs_heal",
          failedStepIndex: driftRes.failedStepIndex,
          driftDetectMs,
          snapshotChars: driftRes.snapshot?.length ?? 0,
          healedVersion: healedFlowV2.version,
          healedReplayStatus: "completed",
          healedReplayMs,
          healedCliSpawns,
          healedHotChannelOps: healReplayRes.stateSummary.hotChannelOps ?? 0,
          healedExtractedRows: healedRows,
        },
      },
    };
  } finally {
    for (const bridge of bridges) {
      await bridge.dispose().catch(() => undefined);
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

export function formatBrowserBenchmarkMarkdown(report: BrowserBenchmarkReport): string {
  const { scenarioA, scenarioB, scenarioC, scenarioD } = report;
  return [
    `## Nous Offline Browser Benchmark (${report.platform}/${report.arch}, Node ${report.nodeVersion})`,
    "",
    "### Scenario A — 10-Op Conditional Workflow (Modal Dismiss + Filter + Wait + Text + Extract + Redaction)",
    "",
    "| Mode | LLM Turns | Wall-Clock (ms) | Avg ms/op | CLI Spawns | Hot-Channel Ops | CLI Fallback Ops | Rows |",
    "| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    `| Legacy Step-by-Step (CLI) | ~10 | ${scenarioA.legacy.wallClockMs} | ${scenarioA.legacy.avgMsPerOp} | ${scenarioA.legacy.cliSpawns} | ${scenarioA.legacy.hotChannelOps} | ${scenarioA.legacy.cliFallbackOps} | ${scenarioA.legacy.extractedRows} |`,
    `| PR-1 CLI Code-Mode | 1 | ${scenarioA.cliCodeMode.wallClockMs} | ${scenarioA.cliCodeMode.avgMsPerOp} | ${scenarioA.cliCodeMode.cliSpawns} | ${scenarioA.cliCodeMode.hotChannelOps} | ${scenarioA.cliCodeMode.cliFallbackOps} | ${scenarioA.cliCodeMode.extractedRows} |`,
    `| PR-2 CDP Hot-Channel Code-Mode | 1 | ${scenarioA.cdpHotCodeMode.wallClockMs} | ${scenarioA.cdpHotCodeMode.avgMsPerOp} | ${scenarioA.cdpHotCodeMode.cliSpawns} | ${scenarioA.cdpHotCodeMode.hotChannelOps} | ${scenarioA.cdpHotCodeMode.cliFallbackOps} | ${scenarioA.cdpHotCodeMode.extractedRows} |`,
    `| **PR-3 0-LLM Compiled Flow Replay** | **0** | **${scenarioD.replay.wallClockMs}** | **${scenarioD.replay.avgMsPerOp}** | **${scenarioD.replay.cliSpawns}** | **${scenarioD.replay.hotChannelOps}** | **${scenarioD.replay.cliFallbackOps}** | ${scenarioD.replay.extractedRows} |`,
    "",
    `- PR-2 Speedup vs Legacy Step-by-Step: **${scenarioA.speedupVsLegacy}x** (vs PR-1 CLI Code-Mode: **${scenarioA.speedupVsCliCodeMode}x**)`,
    `- **PR-3 0-LLM Compiled Flow Speedup vs Legacy**: **${scenarioD.speedupVsLegacy}x** (vs PR-1: **${scenarioD.speedupVsCliCodeMode}x**, vs PR-2: **${scenarioD.speedupVsCdpHotCodeMode}x**, **0 LLM turns**, ${scenarioD.replay.assertionsPassed} assertions passed)`,
    "",
    `### Scenario B — Same-Profile 2-Tab Concurrent Read Extraction (${scenarioB.sharedReadCdp.rounds} rounds × 2 tabs × 3 ops = ${scenarioB.sharedReadCdp.totalOps} ops)`,
    "",
    "| Mode | Wall-Clock (ms) | Throughput (ops/s) | CLI Spawns | Hot-Channel Ops | CLI Fallback Ops |",
    "| :--- | ---: | ---: | ---: | ---: | ---: |",
    `| Serialized CLI | ${scenarioB.serializedCli.wallClockMs} | ${scenarioB.serializedCli.opsPerSec} | ${scenarioB.serializedCli.cliSpawns} | ${scenarioB.serializedCli.hotChannelOps} | ${scenarioB.serializedCli.cliFallbackOps} |`,
    `| **PR-2 Shared-Read CDP Hot Channel** | **${scenarioB.sharedReadCdp.wallClockMs}** | **${scenarioB.sharedReadCdp.opsPerSec}** | **${scenarioB.sharedReadCdp.cliSpawns}** | **${scenarioB.sharedReadCdp.hotChannelOps}** | **${scenarioB.sharedReadCdp.cliFallbackOps}** |`,
    "",
    `- Concurrent Read Speedup: **${scenarioB.speedup}x**`,
    "",
    "### Scenario C — Cold & Warm `acquire` + `initialSnapshot`",
    "",
    "| Phase | Wall-Clock (ms) | CLI Spawns | Initial Snapshot (chars) |",
    "| :--- | ---: | ---: | ---: |",
    `| Cold Acquire | ${scenarioC.coldAcquireMs} | ${scenarioC.coldCliSpawns} | ${scenarioC.coldSnapshotChars} |`,
    `| Warm Acquire | ${scenarioC.warmAcquireMs} | ${scenarioC.warmCliSpawns} | ${scenarioC.warmSnapshotChars} |`,
    "",
    "### Scenario D — Single-Point Self-Heal Verification (Simulated DOM Drift)",
    "",
    "| Phase | Status | Step Index | Wall-Clock (ms) | CLI Spawns | Hot Ops | Detail |",
    "| :--- | :--- | ---: | ---: | ---: | ---: | :--- |",
    `| Drift Detection | \`${scenarioD.selfHeal.driftDetectedStatus}\` | ${scenarioD.selfHeal.failedStepIndex} | ${scenarioD.selfHeal.driftDetectMs} | 1 (snapshot) | - | snapshot=${scenarioD.selfHeal.snapshotChars} chars |`,
    `| Healed Replay (v${scenarioD.selfHeal.healedVersion}) | \`${scenarioD.selfHeal.healedReplayStatus}\` | - | **${scenarioD.selfHeal.healedReplayMs}** | **${scenarioD.selfHeal.healedCliSpawns}** | **${scenarioD.selfHeal.healedHotChannelOps}** | rows=${scenarioD.selfHeal.healedExtractedRows} |`,
  ].join("\n");
}
