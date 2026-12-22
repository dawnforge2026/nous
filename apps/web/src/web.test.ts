import { describe, expect, it } from "vitest";
import { parseUnifiedDiff, scaleCanvasPoint, toWsUrl } from "./lib/api.js";

describe("@nous/web cockpit utilities", () => {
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
});
