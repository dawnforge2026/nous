import { describe, expect, it } from "vitest";
import {
  createDebouncedScheduler,
  parseUnifiedDiff,
  scaleCanvasPoint,
  toWsUrl,
} from "./lib/api.js";
import {
  buildSandboxedVisualSrcDoc,
  extractMessageSegments,
  INLINE_VISUAL_CSP,
  INLINE_VISUAL_SANDBOX,
} from "./lib/inline-visuals.js";
import { isNewerSemver, WEB_APP_VERSION } from "./components/UpdateBanner.js";

describe("@nous/web cockpit utilities", () => {
  it("compares SemVer release tags accurately for updater notifications", () => {
    expect(WEB_APP_VERSION).toBe("0.5.4");
    expect(isNewerSemver("v0.5.5", "0.5.4")).toBe(true);
    expect(isNewerSemver("0.6.0", "0.5.9")).toBe(true);
    expect(isNewerSemver("1.0.0", "0.9.9")).toBe(true);
    expect(isNewerSemver("v0.5.4", "0.5.4")).toBe(false);
    expect(isNewerSemver("0.5.3", "0.5.4")).toBe(false);
    expect(isNewerSemver("0.5.4", "0.5.4-rc.1")).toBe(true);
    expect(isNewerSemver("0.5.4-rc.1", "0.5.4")).toBe(false);
    expect(isNewerSemver("not-a-version", "0.5.4")).toBe(false);
  });

  it("PR #15 P2-3: coalesces burst WS durable refreshes via createDebouncedScheduler", async () => {
    let calls = 0;
    const scheduler = createDebouncedScheduler(() => {
      calls += 1;
    }, 35);

    for (let i = 0; i < 12; i++) {
      scheduler.schedule();
    }
    expect(calls).toBe(0);
    await new Promise((r) => setTimeout(r, 60));
    expect(calls).toBe(1);

    // Cancel suppresses pending execution cleanly
    scheduler.schedule();
    scheduler.cancel();
    await new Promise((r) => setTimeout(r, 60));
    expect(calls).toBe(1);
  });

  it("scales canvas pointer coordinates accurately against frame metadata deviceWidth/deviceHeight", () => {
    // Example from Phase 0 Spike 3: 1280x633 frame rendered into a 640x316.5 CSS box
    const pt = scaleCanvasPoint({
      clientX: 420,
      clientY: 258.25,
      rectLeft: 100,
      rectTop: 100,
      rectWidth: 640,
      rectHeight: 316.5,
      deviceWidth: 1280,
      deviceHeight: 633,
    });
    expect(pt).toEqual({ x: 640, y: 317 });
  });

  it("parses unified git diffs into syntax-highlighted hunk, add, del, and context lines", () => {
    const diff = [
      "diff --git a/app.ts b/app.ts",
      "--- a/app.ts",
      "+++ b/app.ts",
      "@@ -1,2 +1,2 @@",
      "-export const version = 1;",
      "+export const version = 2;",
      " export const ok = true;",
    ].join("\n");

    const lines = parseUnifiedDiff(diff);
    expect(lines.find((l) => l.kind === "del")?.text).toBe("-export const version = 1;");
    expect(lines.find((l) => l.kind === "add")?.text).toBe("+export const version = 2;");
    expect(lines.find((l) => l.kind === "hunk")?.lineNo).toBe("@@");
  });

  it("converts HTTP/HTTPS Hub URLs cleanly to WS/WSS endpoints", () => {
    expect(toWsUrl("http://127.0.0.1:8787/", "/ws/ui")).toBe("ws://127.0.0.1:8787/ws/ui");
    expect(toWsUrl("https://hub.example.com", "/ws/browser/n1/work")).toBe(
      "wss://hub.example.com/ws/browser/n1/work",
    );
  });

  it("enforces strict Inline Visuals sandbox=allow-scripts (NO allow-same-origin) and zero-network CSP", () => {
    // Non-negotiable security red line (§3.2 / §4.2)
    expect(INLINE_VISUAL_SANDBOX).toBe("allow-scripts");
    expect(INLINE_VISUAL_SANDBOX).not.toContain("allow-same-origin");
    expect(INLINE_VISUAL_CSP).toBe(
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:;",
    );

    const md = [
      "Summary before chart.",
      "```nous-visual Latency Breakdown",
      '<meta http-equiv="Content-Security-Policy" content="default-src *">',
      '<base href="https://evil.example.com/">',
      '<div id="chart">42ms</div><script>document.getElementById("chart").textContent += " OK";</script>',
      "```",
      "Conclusion after chart.",
    ].join("\n");

    const segs = extractMessageSegments(md, "evt_1");
    expect(segs).toHaveLength(3);
    expect(segs[0]).toEqual({ kind: "text", content: "Summary before chart." });
    expect(segs[1]?.kind).toBe("visual");
    if (segs[1]?.kind === "visual") {
      expect(segs[1].title).toBe("Latency Breakdown");
      const doc = buildSandboxedVisualSrcDoc(segs[1].html, segs[1].id);
      expect(doc).toContain(`content="${INLINE_VISUAL_CSP}"`);
      // Attacker CSP override & <base> MUST be stripped!
      expect(doc).not.toContain("default-src *");
      expect(doc).not.toContain("evil.example.com");
      expect(doc).toContain("nous-visual-resize");
    }
    expect(segs[2]).toEqual({ kind: "text", content: "Conclusion after chart." });
  });
});
