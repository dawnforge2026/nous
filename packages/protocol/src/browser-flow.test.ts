import { describe, expect, it } from "vitest";
import {
  BROWSER_FLOW_SLUG_REGEX,
  BrowserFlowAssertionSchema,
  BrowserFlowCompileParamsSchema,
  BrowserFlowHealParamsSchema,
  BrowserFlowLocatorSchema,
  BrowserFlowRunParamsSchema,
  BrowserFlowRunResultSchema,
  BrowserFlowSchema,
  BrowserFlowStepSchema,
  RpcMethodSchemas,
} from "./index.js";

describe("BrowserFlow Protocol Schemas (PR-3)", () => {
  const validFlow = {
    slug: "daily-report-export",
    name: "Daily Report Export",
    description: "Opens dashboard, dismisses promo modal, filters, extracts table",
    allowedDomains: ["127.0.0.1"],
    inputs: [
      { key: "query", label: "Search Query", type: "string" as const, required: true },
      {
        key: "category",
        label: "Category",
        type: "select" as const,
        options: ["all", "core", "edge"],
        defaultValue: "core",
      },
    ],
    steps: [
      { id: "open-page", op: "open" as const, url: "http://127.0.0.1:8080/?q={{inputs.query}}" },
      {
        id: "dismiss-modal",
        op: "dismiss_if_present" as const,
        locators: ['[data-testid="promo-dismiss"]', "#promo-dismiss", "text=Dismiss Modal"],
        timeoutMs: 600,
      },
      {
        id: "fill-search",
        op: "fill" as const,
        locators: ["#search-input", 'role=textbox[name="Search"]'],
        value: "{{inputs.query}}",
      },
      {
        id: "select-category",
        op: "select" as const,
        locators: ["#category-select"],
        value: "{{inputs.category}}",
        by: "value" as const,
      },
      {
        id: "submit-filter",
        op: "click" as const,
        locators: ["#filter-submit", 'role=button[name="Apply Filter"]'],
      },
      {
        id: "wait-rows",
        op: "wait" as const,
        waitMode: "selector" as const,
        locators: ["#data-tbody tr a.row-link"],
        timeoutMs: 5_000,
      },
      {
        id: "read-summary",
        op: "text" as const,
        locators: ["#summary-banner"],
        saveAs: "summary",
      },
      {
        id: "extract-rows",
        op: "extract" as const,
        extract: {
          selector: "#data-tbody tr a.row-link",
          fields: ["text" as const, "href" as const],
          limit: 30,
        },
        saveAs: "rows",
      },
    ],
    assertions: [
      { type: "url_contains" as const, value: "127.0.0.1" },
      { type: "selector_visible" as const, locators: ["#summary-banner"] },
      { type: "selector_hidden" as const, locators: ["#promo-modal"] },
      { type: "text_contains" as const, value: "Total=", locators: ["#summary-banner"] },
      { type: "extracted_min_rows" as const, key: "rows", min: 1 },
    ],
    tags: ["dashboard", "regression"],
  };

  it("parses a complete valid BrowserFlow and applies defaults", () => {
    const parsed = BrowserFlowSchema.parse(validFlow);
    expect(parsed.version).toBe(1);
    expect(parsed.selfHealCount).toBe(0);
    expect(parsed.steps).toHaveLength(8);
    expect(parsed.assertions).toHaveLength(5);
    expect(BROWSER_FLOW_SLUG_REGEX.test(parsed.slug)).toBe(true);
  });

  it("explicitly rejects ephemeral @eN snapshot refs in locators and extract.selector", () => {
    expect(BrowserFlowLocatorSchema.safeParse("@e1").success).toBe(false);
    expect(BrowserFlowLocatorSchema.safeParse("@E42").success).toBe(false);
    expect(BrowserFlowLocatorSchema.safeParse("css=@e7").success).toBe(false);
    expect(BrowserFlowLocatorSchema.safeParse("--evil-flag").success).toBe(false);
    expect(BrowserFlowLocatorSchema.safeParse('#submit').success).toBe(true);
    expect(BrowserFlowLocatorSchema.safeParse('css=[data-testid="ok"]').success).toBe(true);
    expect(BrowserFlowLocatorSchema.safeParse('role=button[name="Apply"]').success).toBe(true);
    expect(BrowserFlowLocatorSchema.safeParse("text=Dismiss").success).toBe(true);

    const badExtractStep = BrowserFlowStepSchema.safeParse({
      op: "extract",
      extract: { selector: "@e9", fields: ["text"] },
    });
    expect(badExtractStep.success).toBe(false);
  });

  it("rejects forbidden operations (eval, cdp, script) and validates controlled upload & download steps", () => {
    for (const forbidden of ["eval", "cdp", "script"]) {
      const res = BrowserFlowStepSchema.safeParse({
        op: forbidden,
        locators: ["#btn"],
      });
      expect(res.success).toBe(false);
    }

    // upload requires both locators and non-empty files
    expect(
      BrowserFlowStepSchema.safeParse({
        op: "upload",
        locators: ["input[type=file]"],
      }).success,
    ).toBe(false);
    expect(
      BrowserFlowStepSchema.safeParse({
        op: "upload",
        files: ["/tmp/demo.png"],
      }).success,
    ).toBe(false);
    expect(
      BrowserFlowStepSchema.safeParse({
        op: "upload",
        locators: ["input[type=file]"],
        files: ["/tmp/demo.png"],
      }).success,
    ).toBe(true);

    // download supports optional locators, saveAs, savePath, materializeArtifact, maxBytes, and timeoutMs <= 180_000
    expect(
      BrowserFlowStepSchema.safeParse({
        op: "download",
        saveAs: "exported_video",
        timeoutMs: 180_000,
        maxBytes: 50 * 1024 * 1024,
      }).success,
    ).toBe(true);
    expect(
      BrowserFlowStepSchema.safeParse({
        op: "download",
        locators: ["#download-btn"],
        savePath: "{{inputs.outPath}}",
        materializeArtifact: true,
        saveAs: "report",
      }).success,
    ).toBe(true);
    expect(
      BrowserFlowStepSchema.safeParse({
        op: "download",
        timeoutMs: 180_001,
      }).success,
    ).toBe(false);
  });

  it("rejects invalid slugs (path traversal, uppercase, spaces) and steps.length > 60", () => {
    for (const badSlug of ["../escape", "bad/slug", "UpperCase", "-leading", "with space", ""]) {
      expect(
        BrowserFlowSchema.safeParse({ ...validFlow, slug: badSlug }).success,
      ).toBe(false);
    }

    const tooManySteps = Array.from({ length: 61 }, () => ({ op: "url" as const }));
    expect(
      BrowserFlowSchema.safeParse({ ...validFlow, steps: tooManySteps }).success,
    ).toBe(false);

    expect(
      BrowserFlowSchema.safeParse({ ...validFlow, steps: [] }).success,
    ).toBe(false);
  });

  it("rejects duplicate input keys, duplicate step IDs, and missing required step fields", () => {
    expect(
      BrowserFlowSchema.safeParse({
        ...validFlow,
        inputs: [
          { key: "q", label: "Q1", type: "string" },
          { key: "q", label: "Q2", type: "string" },
        ],
      }).success,
    ).toBe(false);

    expect(
      BrowserFlowSchema.safeParse({
        ...validFlow,
        steps: [
          { id: "dup", op: "url" },
          { id: "dup", op: "url" },
        ],
      }).success,
    ).toBe(false);

    expect(BrowserFlowStepSchema.safeParse({ op: "open" }).success).toBe(false);
    expect(BrowserFlowStepSchema.safeParse({ op: "click" }).success).toBe(false);
    expect(BrowserFlowStepSchema.safeParse({ op: "fill", locators: ["#a"] }).success).toBe(false);
    expect(BrowserFlowStepSchema.safeParse({ op: "press" }).success).toBe(false);
    expect(BrowserFlowStepSchema.safeParse({ op: "extract" }).success).toBe(false);
    expect(
      BrowserFlowAssertionSchema.safeParse({ type: "selector_visible", locators: ["@e3"] }).success,
    ).toBe(false);
  });

  it("validates BrowserFlowRunParams, BrowserFlowRunResult (completed/needs_heal/paused), Compile, Heal & RPC bindings", () => {
    const runParams = BrowserFlowRunParamsSchema.parse({
      leaseId: "lease_1",
      flow: validFlow,
      inputs: { query: "alpha", category: "core" },
    });
    expect(runParams.startStepIndex).toBe(0);
    expect(runParams.timeoutMs).toBe(45_000);
    expect(runParams.finalObserve).toBe("none");

    expect(
      BrowserFlowRunResultSchema.safeParse({
        status: "completed",
        slug: "daily-report-export",
        version: 1,
        stepsExecuted: 8,
        outputs: { summary: "ok", rows: [{ text: "Item 1" }] },
        assertionsPassed: 5,
        stateSummary: { opsExecuted: 8, hotChannelOps: 8, cliFallbackOps: 0, durationMs: 42 },
      }).success,
    ).toBe(true);

    expect(
      BrowserFlowRunResultSchema.safeParse({
        status: "needs_heal",
        slug: "daily-report-export",
        version: 1,
        stepsExecuted: 4,
        outputs: {},
        failedStepIndex: 4,
        failedStep: validFlow.steps[4],
        triedLocators: ["#filter-submit", 'role=button[name="Apply Filter"]'],
        error: "Element not found for any candidate locator",
        snapshot: '- button "Submit Search" [ref=e5]',
        stateSummary: { opsExecuted: 4, hotChannelOps: 4, cliFallbackOps: 0, durationMs: 55 },
      }).success,
    ).toBe(true);

    expect(
      BrowserFlowRunResultSchema.safeParse({
        status: "paused",
        slug: "daily-report-export",
        version: 1,
        stepsExecuted: 2,
        outputs: {},
        takeoverId: "to_123",
        stateSummary: { paused: true, opsExecuted: 2, hotChannelOps: 2, cliFallbackOps: 0, durationMs: 12 },
      }).success,
    ).toBe(true);

    expect(
      BrowserFlowCompileParamsSchema.safeParse({
        leaseId: "lease_1",
        slug: "my-flow",
        name: "My Flow",
      }).success,
    ).toBe(true);

    expect(
      BrowserFlowHealParamsSchema.safeParse({
        slug: "my-flow",
        stepIndex: 2,
        newLocators: ['[data-testid="apply-v2"]', "#apply-v2"],
        replayRemaining: true,
      }).success,
    ).toBe(true);

    expect(
      BrowserFlowHealParamsSchema.safeParse({
        slug: "my-flow",
        stepIndex: 2,
        newLocators: ["@e9"],
      }).success,
    ).toBe(false);

    expect(RpcMethodSchemas["browser.flow_run"]).toBe(BrowserFlowRunParamsSchema);
    expect(RpcMethodSchemas["browser.flow_compile"]).toBe(BrowserFlowCompileParamsSchema);
  });
});
