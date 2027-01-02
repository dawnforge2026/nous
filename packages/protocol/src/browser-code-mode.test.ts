import { describe, expect, it } from "vitest";
import {
  BrowserAcquireResultSchema,
  BrowserActionNameSchema,
  BrowserActionParamsSchema,
  BrowserExtractFieldSchema,
  BrowserExtractSpecSchema,
  BrowserFinalObserveSchema,
  BrowserLeaseRequestSchema,
  BrowserStateSummarySchema,
} from "./index.js";

describe("@nous/protocol Browser Efficiency PR-1 schemas", () => {
  it("validates action 'script' bounds, finalObserve enum, and timeoutMs up to 60s", () => {
    expect(BrowserActionNameSchema.options).toContain("script");
    expect(BrowserActionNameSchema.options).toContain("extract");
    expect(BrowserFinalObserveSchema.options).toEqual([
      "delta_snapshot",
      "snapshot",
      "screenshot",
      "url",
      "none",
    ]);

    const parsed = BrowserActionParamsSchema.parse({
      leaseId: "lease_1",
      action: "script",
      script: "await page.click('#go'); return await page.url();",
      maxOps: 80,
      finalObserve: "delta_snapshot",
      timeoutMs: 60_000,
    });
    expect(parsed.action).toBe("script");
    expect(parsed.maxOps).toBe(80);
    expect(parsed.finalObserve).toBe("delta_snapshot");
    expect(parsed.timeoutMs).toBe(60_000);

    // Script length bounds (1..16384)
    expect(() =>
      BrowserActionParamsSchema.parse({
        leaseId: "lease_1",
        action: "script",
        script: "",
      }),
    ).toThrow();
    expect(() =>
      BrowserActionParamsSchema.parse({
        leaseId: "lease_1",
        action: "script",
        script: "a".repeat(16_385),
      }),
    ).toThrow();
    expect(
      BrowserActionParamsSchema.parse({
        leaseId: "lease_1",
        action: "script",
        script: "a".repeat(16_384),
      }).script?.length,
    ).toBe(16_384);

    // maxOps bounds (1..80)
    expect(() =>
      BrowserActionParamsSchema.parse({
        leaseId: "lease_1",
        action: "script",
        script: "return 1;",
        maxOps: 0,
      }),
    ).toThrow();
    expect(() =>
      BrowserActionParamsSchema.parse({
        leaseId: "lease_1",
        action: "script",
        script: "return 1;",
        maxOps: 81,
      }),
    ).toThrow();

    // timeoutMs bounds (> 60_000 rejected for script; > 180_000 rejected for wait/download; > 30_000 rejected for standard actions)
    expect(() =>
      BrowserActionParamsSchema.parse({
        leaseId: "lease_1",
        action: "script",
        script: "return 1;",
        timeoutMs: 60_001,
      }),
    ).toThrow();
    expect(
      BrowserActionParamsSchema.parse({
        leaseId: "lease_1",
        action: "wait",
        waitMode: "load",
        timeoutMs: 180_000,
      }).timeoutMs,
    ).toBe(180_000);
    expect(() =>
      BrowserActionParamsSchema.parse({
        leaseId: "lease_1",
        action: "wait",
        waitMode: "load",
        timeoutMs: 180_001,
      }),
    ).toThrow();
    expect(() =>
      BrowserActionParamsSchema.parse({
        leaseId: "lease_1",
        action: "click",
        target: "#btn",
        timeoutMs: 30_001,
      }),
    ).toThrow();

    // download action bounds & options
    expect(BrowserActionNameSchema.options).toContain("download");
    const dlParsed = BrowserActionParamsSchema.parse({
      leaseId: "lease_1",
      action: "download",
      target: "#export-btn",
      savePath: "/tmp/out.mp4",
      materializeArtifact: true,
      maxBytes: 50 * 1024 * 1024,
      timeoutMs: 180_000,
    });
    expect(dlParsed.action).toBe("download");
    expect(dlParsed.maxBytes).toBe(50 * 1024 * 1024);
    expect(dlParsed.timeoutMs).toBe(180_000);
    expect(() =>
      BrowserActionParamsSchema.parse({
        leaseId: "lease_1",
        action: "download",
        timeoutMs: 180_001,
      }),
    ).toThrow();
    expect(() =>
      BrowserActionParamsSchema.parse({
        leaseId: "lease_1",
        action: "download",
        maxBytes: 50 * 1024 * 1024 + 1,
      }),
    ).toThrow();
    expect(() =>
      BrowserActionParamsSchema.parse({
        leaseId: "lease_1",
        action: "download",
        savePath: "/tmp/bad\0path.bin",
      }),
    ).toThrow();

    // Screenshot options: format, quality, maxWidth, crop, finalObserve: "screenshot"
    const shotParsed = BrowserActionParamsSchema.parse({
      leaseId: "lease_1",
      action: "screenshot",
      format: "jpeg",
      quality: 75,
      maxWidth: 1280,
      crop: { x: 10, y: 20, width: 400, height: 300 },
    });
    expect(shotParsed.format).toBe("jpeg");
    expect(shotParsed.quality).toBe(75);
    expect(shotParsed.maxWidth).toBe(1280);
    expect(shotParsed.crop).toEqual({ x: 10, y: 20, width: 400, height: 300 });

    const scriptShotParsed = BrowserActionParamsSchema.parse({
      leaseId: "lease_1",
      action: "script",
      script: "return await page.getUrl();",
      finalObserve: "screenshot",
    });
    expect(scriptShotParsed.finalObserve).toBe("screenshot");

    expect(() =>
      BrowserActionParamsSchema.parse({
        leaseId: "lease_1",
        action: "screenshot",
        crop: { x: 0, y: 0, width: 0, height: 100 },
      }),
    ).toThrow();
  });

  it("validates BrowserExtractSpecSchema defaults, non-flag selector, field enum, and bounds", () => {
    expect(BrowserExtractFieldSchema.options).toEqual([
      "text",
      "href",
      "value",
      "ariaLabel",
      "title",
      "role",
    ]);

    const defaults = BrowserExtractSpecSchema.parse({ selector: "table tbody tr" });
    expect(defaults).toEqual({
      selector: "table tbody tr",
      fields: ["text"],
      limit: 30,
      maxFieldChars: 300,
    });

    const full = BrowserExtractSpecSchema.parse({
      selector: "a.result-item",
      fields: ["text", "href", "ariaLabel", "title", "role", "value"],
      limit: 100,
      maxFieldChars: 2000,
    });
    expect(full.limit).toBe(100);
    expect(full.maxFieldChars).toBe(2000);

    // Non-flag selector validation
    expect(() => BrowserExtractSpecSchema.parse({ selector: "--eval" })).toThrow();
    expect(() => BrowserExtractSpecSchema.parse({ selector: "  -x" })).toThrow();
    expect(() => BrowserExtractSpecSchema.parse({ selector: "   " })).toThrow();

    // Bounds & invalid fields
    expect(() =>
      BrowserExtractSpecSchema.parse({ selector: "li", limit: 0 }),
    ).toThrow();
    expect(() =>
      BrowserExtractSpecSchema.parse({ selector: "li", limit: 101 }),
    ).toThrow();
    expect(() =>
      BrowserExtractSpecSchema.parse({ selector: "li", maxFieldChars: 15 }),
    ).toThrow();
    expect(() =>
      BrowserExtractSpecSchema.parse({ selector: "li", maxFieldChars: 2001 }),
    ).toThrow();
    expect(() =>
      BrowserExtractSpecSchema.parse({ selector: "li", fields: [] }),
    ).toThrow();
    expect(() =>
      BrowserExtractSpecSchema.parse({ selector: "li", fields: ["innerHTML"] }),
    ).toThrow();
    expect(() =>
      BrowserExtractSpecSchema.parse({ selector: "li", fields: ["cookie"] }),
    ).toThrow();
  });

  it("validates includeInitialSnapshot, BrowserStateSummarySchema, and BrowserAcquireResultSchema", () => {
    const reqDefault = BrowserLeaseRequestSchema.parse({
      profileId: "work",
      sessionId: "sess_1",
    });
    expect(reqDefault.includeInitialSnapshot).toBeUndefined();

    const reqWithSnap = BrowserLeaseRequestSchema.parse({
      profileId: "work",
      sessionId: "sess_1",
      initialUrl: "https://example.com",
      includeInitialSnapshot: true,
    });
    expect(reqWithSnap.includeInitialSnapshot).toBe(true);

    const summary = BrowserStateSummarySchema.parse({
      currentUrl: "https://example.com/app",
      tabCount: 2,
      newPopups: [{ targetId: "T_2", label: "popup_1", url: "https://example.com/popup" }],
      dialogOpen: false,
      refsInvalidated: true,
      paused: false,
      opsExecuted: 6,
      durationMs: 412,
    });
    expect(summary.refsInvalidated).toBe(true);
    expect(summary.opsExecuted).toBe(6);

    const acquireRes = BrowserAcquireResultSchema.parse({
      lease: {
        leaseId: "lease_abc",
        profileId: "work",
        sessionId: "sess_1",
        tabIndex: 0,
        createdAt: Date.now(),
      },
      initialSnapshot: "- button \"Submit\" [ref=e1]",
      stateSummary: summary,
    });
    expect(acquireRes.initialSnapshot).toContain("Submit");
  });
});
