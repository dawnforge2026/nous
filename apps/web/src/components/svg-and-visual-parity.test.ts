import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  extractUnclosedTrailingSvgSource,
  isSvgCodeBlock,
  isSvgFilePreview,
  sanitizeSvgMarkup,
} from "../lib/svg-renderer.js";
import { INLINE_VISUAL_CSP, INLINE_VISUAL_SANDBOX } from "../lib/inline-visuals.js";
import { MARKDOWN_COMPONENTS, MarkdownRenderer } from "./MarkdownRenderer.js";
import { InlineVisualCard } from "./InlineVisualCard.js";
import { isImageArtifact } from "./conversation/ArtifactGallery.js";

describe("@nous/web Plan A — Native SVG & Sandboxed Inline Visual Parity", () => {
  it("detects fenced svg blocks and <svg>-rooted xml blocks while ignoring ordinary xml", () => {
    expect(isSvgCodeBlock("svg", "<svg viewBox='0 0 10 10'></svg>")).toBe(true);
    expect(isSvgCodeBlock("SVG", "<svg></svg>")).toBe(true);
    expect(isSvgCodeBlock("xml", '<svg width="100" height="50"><rect/></svg>')).toBe(true);
    expect(
      isSvgCodeBlock("xml", '<?xml version="1.0" encoding="UTF-8"?>\n<!-- header -->\n<svg viewBox="0 0 20 20"></svg>'),
    ).toBe(true);
    expect(isSvgCodeBlock("xml", "<config><host>localhost</host></config>")).toBe(false);
    expect(isSvgCodeBlock("html", "<svg></svg>")).toBe(false);
    expect(isSvgCodeBlock("ts", "const x = 1;")).toBe(false);
  });

  it("identifies workspace .svg file previews accurately", () => {
    expect(isSvgFilePreview({ mimeType: "image/svg+xml", ext: ".svg", path: "docs/arch.svg" })).toBe(true);
    expect(isSvgFilePreview({ mimeType: "image/svg+xml; charset=utf-8" })).toBe(true);
    expect(isSvgFilePreview({ path: "/repo/icons/logo.SVG" })).toBe(true);
    expect(isSvgFilePreview({ mimeType: "image/png", ext: ".png", path: "img.png" })).toBe(false);
    expect(isSvgFilePreview({ mimeType: "text/markdown", ext: ".md", path: "README.md" })).toBe(false);
  });

  it("sanitizes XSS payloads, external refs, and CSS imports while preserving safe vector graphics and local #id refs", () => {
    const malicious = `
      <?xml version="1.0"?>
      <svg viewBox="0 0 240 120" onload="alert(1)">
        <defs>
          <linearGradient id="brandGrad"><stop offset="0%" stop-color="#2563eb"/></linearGradient>
        </defs>
        <style>
          @import url("https://evil.example/x.css");
          .box { fill: url(#brandGrad); background: url(https://evil.example/leak.png); width: expression(alert(1)); }
        </style>
        <script>alert("xss")</script>
        <foreignObject width="100" height="100"><div xmlns="http://www.w3.org/1999/xhtml">bad</div></foreignObject>
        <iframe src="https://evil.example"></iframe>
        <use href="https://evil.example/sprite.svg#x" />
        <use href="#brandGrad" />
        <a href="javascript:alert(1)"><rect class="box" width="120" height="60" onclick="steal()" /></a>
        <text x="12" y="34">安全矢量图 Safe SVG</text>
      </svg>
    `;

    const res = sanitizeSvgMarkup(malicious);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(res.svg).toContain("安全矢量图 Safe SVG");
    expect(res.svg).toContain("url(#brandGrad)");
    expect(res.svg).toContain('<use href="#brandGrad" />');
    expect(res.width).toBe(240);
    expect(res.height).toBe(120);

    // Strictly neutralized active content & external network vectors
    expect(res.svg).not.toMatch(/<script/i);
    expect(res.svg).not.toMatch(/<foreignObject/i);
    expect(res.svg).not.toMatch(/<iframe/i);
    expect(res.svg).not.toMatch(/onload\s*=/i);
    expect(res.svg).not.toMatch(/onclick\s*=/i);
    expect(res.svg).not.toMatch(/javascript:/i);
    expect(res.svg).not.toMatch(/@import/i);
    expect(res.svg).not.toMatch(/evil\.example/i);
    expect(res.svg).not.toMatch(/expression\(/i);
    expect(res.strippedFeatures.length).toBeGreaterThan(0);

    // Rejects malformed / non-SVG content cleanly
    expect(sanitizeSvgMarkup("").ok).toBe(false);
    expect(sanitizeSvgMarkup("<div>not svg</div>").ok).toBe(false);
    expect(sanitizeSvgMarkup("<svg><rect/>").ok).toBe(false);
  });

  it("tracks unclosed trailing svg fences accurately while streaming", () => {
    const unclosedSvg = "正在绘制：\n\n```svg\n<svg viewBox=\"0 0 100 50\"><rect";
    expect(extractUnclosedTrailingSvgSource(unclosedSvg)).toBe('<svg viewBox="0 0 100 50"><rect');

    const unclosedXmlSvg = "```xml\n<svg viewBox=\"0 0 100 50\">";
    expect(extractUnclosedTrailingSvgSource(unclosedXmlSvg)).toBe('<svg viewBox="0 0 100 50">');

    const closedSvg = "```svg\n<svg viewBox=\"0 0 10 10\"></svg>\n```\n正文继续";
    expect(extractUnclosedTrailingSvgSource(closedSvg)).toBeNull();

    const plainXml = "```xml\n<settings><item/>";
    expect(extractUnclosedTrailingSvgSource(plainXml)).toBeNull();
  });

  it("preserves frozen MARKDOWN_COMPONENTS and integrates SvgDiagramCard + InlineVisualCard cleanly", () => {
    expect(Object.isFrozen(MARKDOWN_COMPONENTS)).toBe(true);

    const md = [
      "## 矢量图与交互卡片",
      "",
      "```svg",
      '<svg viewBox="0 0 200 100"><rect width="200" height="100" rx="8" fill="#2563eb"/><text x="20" y="55" fill="#fff">Nous SVG</text></svg>',
      "```",
      "",
      "```xml",
      '<config><env>prod</env></config>',
      "```",
      "",
      "```nous-visual Live KPI Card",
      "<div><h3>Active Nodes: 3</h3></div>",
      "```",
    ].join("\n");

    const html = renderToStaticMarkup(
      createElement(MarkdownRenderer, {
        content: md,
        eventId: "ev_plan_a_1",
        theme: "light",
      }),
    );

    expect(html).toContain('data-testid="svg-diagram-card"');
    expect(html).toContain("SVG · 矢量图");
    expect(html).toContain('data-testid="svg-bg-checkerboard"');
    expect(html).toContain('data-testid="svg-btn-fullscreen"');
    expect(html).toContain("nous-codeblock");
    expect(html).toContain('data-testid="inline-visual-card"');
    expect(html).toContain("Live KPI Card");
    expect(html).toContain('data-testid="inline-visual-fullscreen-btn"');
    expect(html).toContain('data-testid="inline-visual-copy-btn"');

    // Streaming unclosed SVG shows calm placeholder without error banner
    const streamingHtml = renderToStaticMarkup(
      createElement(MarkdownRenderer, {
        content: "生成中：\n\n```svg\n<svg viewBox=\"0 0 100 60\"><circle cx=\"30\"",
        eventId: "ev_plan_a_stream",
        streaming: true,
        theme: "dark",
      }),
    );
    expect(streamingHtml).toContain('data-testid="svg-streaming-state"');
    expect(streamingHtml).toContain("SVG 生成中…");
    expect(streamingHtml).not.toContain('data-testid="svg-error-fallback"');
  });

  it("preserves strict InlineVisualCard sandbox/CSP invariants and ArtifactGallery SVG raster-only contract", () => {
    expect(INLINE_VISUAL_SANDBOX).toBe("allow-scripts");
    expect(INLINE_VISUAL_SANDBOX).not.toContain("allow-same-origin");
    expect(INLINE_VISUAL_CSP).toBe(
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:;",
    );

    const visualHtml = renderToStaticMarkup(
      createElement(InlineVisualCard, {
        id: "vis_test_1",
        title: "Sandboxed Widget",
        html: "<div>Hello</div>",
        theme: "dark",
      }),
    );
    expect(visualHtml).toMatch(/<iframe\b[^>]*\bsandbox="allow-scripts"/);
    expect(visualHtml).not.toMatch(/<iframe\b[^>]*allow-same-origin/);
    expect(visualHtml).toContain('data-testid="inline-visual-fullscreen-btn"');
    expect(visualHtml).toContain('data-testid="inline-visual-copy-btn"');

    // ArtifactGallery security non-regression: uploaded SVG artifacts stay downloadable chips, never inline raster
    expect(isImageArtifact({ mime: "image/svg+xml", filename: "diagram.svg" })).toBe(false);
    expect(isImageArtifact({ mime: "image/png", filename: "shot.png" })).toBe(true);
  });
});
