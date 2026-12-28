import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildMermaidInitializeConfig,
  buildMermaidThemeVariables,
  clearMermaidSvgCache,
  detectMermaidDiagramType,
  extractUnclosedTrailingMermaidSource,
  getCachedMermaidSvg,
  getMermaidSvgCacheSize,
  isMermaidLanguage,
  MERMAID_CACHE_MAX_ENTRIES,
  parseSvgDimensions,
  renderMermaidDiagram,
  sanitizeRenderedMermaidSvg,
  setCachedMermaidSvg,
} from "../lib/mermaid-renderer.js";
import { MARKDOWN_COMPONENTS, MarkdownRenderer } from "./MarkdownRenderer.js";
import { MermaidDiagramCard } from "./MermaidDiagramCard.js";

afterEach(() => {
  clearMermaidSvgCache();
});

describe("@nous/web Mermaid Diagram Rendering", () => {
  it("detects mermaid language fences case-insensitively and ignores other languages", () => {
    expect(isMermaidLanguage("mermaid")).toBe(true);
    expect(isMermaidLanguage("MERMAID")).toBe(true);
    expect(isMermaidLanguage(" mmd ")).toBe(true);
    expect(isMermaidLanguage("typescript")).toBe(false);
    expect(isMermaidLanguage("text")).toBe(false);
    expect(isMermaidLanguage("")).toBe(false);
    expect(isMermaidLanguage(null)).toBe(false);
  });

  it("classifies diagram types accurately including comments, directives, and YAML frontmatter", () => {
    expect(detectMermaidDiagramType("flowchart TD\n  A --> B").label).toBe("Mermaid · 流程图");
    expect(detectMermaidDiagramType("graph LR\n  A --> B").kind).toBe("flowchart");
    expect(detectMermaidDiagramType("sequenceDiagram\n  A->>B: Hi").label).toBe("Mermaid · 时序图");
    expect(detectMermaidDiagramType("stateDiagram-v2\n  [*] --> Idle").label).toBe("Mermaid · 状态图");
    expect(detectMermaidDiagramType("classDiagram\n  class Hub").label).toBe("Mermaid · 类图");
    expect(detectMermaidDiagramType("erDiagram\n  USER ||--o{ SESSION : owns").label).toBe("Mermaid · ER 图");
    expect(detectMermaidDiagramType("gantt\n  title Plan").label).toBe("Mermaid · 甘特图");
    expect(detectMermaidDiagramType("pie title Share\n  \"A\" : 60").label).toBe("Mermaid · 饼图");
    expect(detectMermaidDiagramType("mindmap\n  root((Nous))").label).toBe("Mermaid · 思维导图");
    expect(detectMermaidDiagramType("gitGraph\n  commit").label).toBe("Mermaid · Git 图");
    expect(detectMermaidDiagramType("C4Context\n  System(s, \"Hub\")").kind).toBe("architecture");

    // Skips YAML frontmatter + Mermaid directives + comments
    const withPreamble = [
      "---",
      "title: 架构流程",
      "---",
      "%%{init: {'theme': 'base'}}%%",
      "%% comment line",
      "sequenceDiagram",
      "  Alice->>Bob: 你好",
    ].join("\n");
    expect(detectMermaidDiagramType(withPreamble).kind).toBe("sequence");

    expect(detectMermaidDiagramType("unknownDiagram\n  foo").label).toBe("Mermaid 图表");
  });

  it("produces Calm Precision Light/Dark theme configs with strict security and zero external URLs", () => {
    const lightCfg = buildMermaidInitializeConfig("light");
    const darkCfg = buildMermaidInitializeConfig("dark");
    const lightVars = buildMermaidThemeVariables("light");
    const darkVars = buildMermaidThemeVariables("dark");

    expect(lightCfg.startOnLoad).toBe(false);
    expect(lightCfg.securityLevel).toBe("strict");
    expect(lightCfg.theme).toBe("base");
    expect(lightCfg.suppressErrorRendering).toBe(true);

    expect(darkCfg.securityLevel).toBe("strict");
    expect(darkVars.darkMode).toBe(true);
    expect(lightVars.darkMode).toBe(false);

    // Explicit high-contrast text tokens for both themes
    expect(lightVars.primaryTextColor).toBe("#111827");
    expect(lightVars.nodeTextColor).toBe("#111827");
    expect(darkVars.primaryTextColor).toBe("#f3f4f6");
    expect(darkVars.nodeTextColor).toBe("#f3f4f6");

    // Zero CDN / external font fetches
    const serialized = JSON.stringify({ lightCfg, darkCfg });
    expect(serialized).not.toMatch(/https?:\/\//i);
    expect(serialized).toContain("PingFang SC");
  });

  it("enforces bounded LRU cache eviction and theme-scoped keys", () => {
    for (let i = 0; i < MERMAID_CACHE_MAX_ENTRIES + 8; i++) {
      setCachedMermaidSvg(`flowchart TD\n  A${i} --> B${i}`, "light", {
        svg: `<svg id="s${i}"></svg>`,
        width: 200,
        height: 100,
      });
    }
    expect(getMermaidSvgCacheSize()).toBe(MERMAID_CACHE_MAX_ENTRIES);
    expect(getCachedMermaidSvg("flowchart TD\n  A0 --> B0", "light")).toBeNull();
    expect(getCachedMermaidSvg(`flowchart TD\n  A${MERMAID_CACHE_MAX_ENTRIES + 7} --> B${MERMAID_CACHE_MAX_ENTRIES + 7}`, "light")).not.toBeNull();

    // Theme isolation
    setCachedMermaidSvg("flowchart TD\n  X --> Y", "light", { svg: "<svg>light</svg>", width: 100, height: 80 });
    setCachedMermaidSvg("flowchart TD\n  X --> Y", "dark", { svg: "<svg>dark</svg>", width: 100, height: 80 });
    expect(getCachedMermaidSvg("flowchart TD\n  X --> Y", "light")?.svg).toBe("<svg>light</svg>");
    expect(getCachedMermaidSvg("flowchart TD\n  X --> Y", "dark")?.svg).toBe("<svg>dark</svg>");
  });

  it("tracks unclosed trailing mermaid fences accurately for streaming turns", () => {
    const unclosed = "说明如下：\n\n```mermaid\nflowchart TD\n  A[\"入口\"] --> B";
    expect(extractUnclosedTrailingMermaidSource(unclosed)).toBe("flowchart TD\n  A[\"入口\"] --> B");

    const closedThenProse = "```mermaid\nflowchart TD\n  A --> B\n```\n\n继续输出正文…";
    expect(extractUnclosedTrailingMermaidSource(closedThenProse)).toBeNull();

    const unclosedTs = "```ts\nconst x = 1;";
    expect(extractUnclosedTrailingMermaidSource(unclosedTs)).toBeNull();
  });

  it("parses SVG dimensions and sanitizes standalone SVG output", () => {
    const dims = parseSvgDimensions('<svg viewBox="-10 0 420.4 215.2" width="100%"></svg>');
    expect(dims).toEqual({ width: 421, height: 216 });

    const sanitized = sanitizeRenderedMermaidSvg('<svg viewBox="0 0 100 50"><script>alert(1)</script><rect/></svg>');
    expect(sanitized).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(sanitized).not.toContain("<script");
  });

  it("renders CJK + English flowchart and sequence diagrams in Light & Dark modes and rejects malformed syntax cleanly", async () => {
    const flowchart = [
      "flowchart TD",
      '  U["用户入口: 新建任务 / 一键派生"] --> CFG["流程配置 Config"]',
      '  CFG -->|L2 审批| RUN["执行任务 Run"]',
    ].join("\n");

    const lightResult = await renderMermaidDiagram(flowchart, "light");
    expect(lightResult.svg).toContain("<svg");
    expect(lightResult.svg).toContain("用户入口");
    expect(lightResult.svg).toContain("流程配置 Config");
    expect(lightResult.width).toBeGreaterThan(100);
    expect(lightResult.height).toBeGreaterThan(100);

    const darkResult = await renderMermaidDiagram(flowchart, "dark");
    expect(darkResult.svg).toContain("<svg");
    expect(darkResult.svg).toContain("#1c2028");
    expect(darkResult.svg).not.toBe(lightResult.svg);

    const seq = [
      "sequenceDiagram",
      "  participant 用户",
      "  participant Hub as 控制面 Hub",
      "  用户->>Hub: 发起任务",
      "  Hub-->>用户: 流式响应",
    ].join("\n");
    const seqResult = await renderMermaidDiagram(seq, "light");
    expect(seqResult.svg).toContain("<svg");
    expect(seqResult.svg).toContain("控制面 Hub");

    await expect(renderMermaidDiagram("flowchart TD\n  A --> --> B", "light")).rejects.toThrow();
  });

  it("preserves frozen MARKDOWN_COMPONENTS and integrates MermaidDiagramCard across top-level, nested, and streaming markdown", () => {
    expect(Object.isFrozen(MARKDOWN_COMPONENTS)).toBe(true);

    // Pre-populate cache to exercise SSR ready state
    const sampleSource = "flowchart TD\n  A[\"起点\"] --> B[\"终点\"]";
    setCachedMermaidSvg(sampleSource, "light", {
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 120"><text>起点</text></svg>',
      width: 200,
      height: 120,
    });

    const md = [
      "## 架构图",
      "",
      "```mermaid",
      sampleSource,
      "```",
      "",
      "> 引用中的图表：",
      "> ```mermaid",
      "> sequenceDiagram",
      ">   A->>B: ping",
      "> ```",
      "",
      "```ts",
      "const ok = true;",
      "```",
    ].join("\n");

    const html = renderToStaticMarkup(
      createElement(MarkdownRenderer, {
        content: md,
        eventId: "ev_mermaid_1",
        theme: "light",
      }),
    );

    expect(html).toContain('data-testid="mermaid-diagram-card"');
    expect(html).toContain("Mermaid · 流程图");
    expect(html).toContain("Mermaid · 时序图");
    expect(html).toContain('data-testid="mermaid-svg-stage"');
    expect(html).toContain("nous-codeblock");

    // Streaming unclosed mermaid block shows calm generating placeholder without error banner
    const streamingMd = "正在绘制：\n\n```mermaid\nflowchart TD\n  A --> ";
    const streamingHtml = renderToStaticMarkup(
      createElement(MarkdownRenderer, {
        content: streamingMd,
        eventId: "ev_mermaid_stream",
        streaming: true,
        theme: "dark",
      }),
    );
    expect(streamingHtml).toContain('data-testid="mermaid-streaming-state"');
    expect(streamingHtml).toContain("图表生成中…");
    expect(streamingHtml).not.toContain('data-testid="mermaid-error-fallback"');

    // Direct card render in streamingIncomplete mode
    const directStreamHtml = renderToStaticMarkup(
      createElement(MermaidDiagramCard, {
        source: "flowchart TD\n  A -->",
        streaming: true,
        streamingIncomplete: true,
        theme: "light",
      }),
    );
    expect(directStreamHtml).toContain('data-mermaid-state="streaming"');
  });
});
