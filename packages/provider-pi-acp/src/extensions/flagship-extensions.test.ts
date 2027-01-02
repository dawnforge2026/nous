import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync, deflateSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { isProcessAlive } from "@nous/node-runtimes";
import {
  applyAtomicBatchEdits,
  assertSafeFetchUrl,
  BackgroundTaskRegistry,
  buildStructuredToolMeta,
  executeReadDocument,
  executeWebFetch,
  executeWebSearch,
  htmlToMarkdown,
  inferModelFamily,
  isPiFileToolName,
  isReadOnlyTaskManageAction,
  isSsrfBlockedIp,
  loadPiRoleProfiles,
  loadPiWebSearchConfig,
  matchesModelGlob,
  parseDuckDuckGoHtmlResults,
  parsePiAcpCliArgs,
  PI_EDIT_TOOLS,
  PI_READ_ONLY_TOOLS,
  readBoundedZipEntries,
  resolvePiRoleModel,
} from "../index.js";

// =============================================================================
// Minimal pure-TS ZIP & PDF fixture builders for deterministic cross-OS tests
// =============================================================================

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(
  files: Array<{
    name: string;
    data: Buffer | string;
    compress?: boolean;
    forgedUncompressedSize?: number;
  }>,
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, "utf-8");
    const rawBuf = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data, "utf-8");
    const useDeflate = file.compress !== false;
    const compBuf = useDeflate ? deflateRawSync(rawBuf) : rawBuf;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(rawBuf);
    const declaredUncomp = file.forgedUncompressedSize ?? rawBuf.length;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(compBuf.length, 18);
    lh.writeUInt32LE(declaredUncomp, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    localParts.push(lh, nameBuf, compBuf);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(compBuf.length, 20);
    ch.writeUInt32LE(declaredUncomp, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);
    centralParts.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + compBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function buildMinimalPdfBuffer(pages: Array<{ text: string; flate?: boolean }>): Buffer {
  const parts: Buffer[] = [Buffer.from("%PDF-1.4\n", "latin1")];
  pages.forEach((page, idx) => {
    const escaped = page.text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
    const streamBody = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET\n`;
    if (page.flate) {
      const compressed = deflateSync(Buffer.from(streamBody, "latin1"));
      parts.push(
        Buffer.from(
          `${idx + 1} 0 obj\n<< /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n`,
          "latin1",
        ),
        compressed,
        Buffer.from("\nendstream\nendobj\n", "latin1"),
      );
    } else {
      parts.push(
        Buffer.from(
          `${idx + 1} 0 obj\n<< /Length ${streamBody.length} >>\nstream\n${streamBody}endstream\nendobj\n`,
          "latin1",
        ),
      );
    }
  });
  parts.push(Buffer.from("%%EOF\n", "latin1"));
  return Buffer.concat(parts);
}

describe("flagship extensions unit suite", () => {
  const tempDirs: string[] = [];
  let localHttpServer: Server | null = null;
  let localHttpOrigin = "";

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  beforeAll(async () => {
    localHttpServer = createServer((req, res) => {
      if (req.url === "/article") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          `<html><head><title>Nous Guide</title><style>.x{color:red}</style></head>` +
            `<body><script>alert("xss")</script><h1>Overview</h1><p>Hello &amp; welcome to ` +
            `<a href="https://example.org/docs">Docs</a>.</p><ul><li>Fast</li><li>Safe</li></ul></body></html>`,
        );
        return;
      }
      if (req.url === "/redirect-loopback") {
        res.writeHead(302, { Location: "http://127.0.0.1:8787/secret" });
        res.end();
        return;
      }
      if (req.url === "/redirect-safe") {
        res.writeHead(302, { Location: "/article" });
        res.end();
        return;
      }
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
    });
    await new Promise<void>((resolve) => {
      localHttpServer!.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = localHttpServer.address() as AddressInfo;
    localHttpOrigin = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      if (existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  afterAll(async () => {
    if (localHttpServer) {
      await new Promise<void>((resolve) => localHttpServer!.close(() => resolve()));
      localHttpServer = null;
    }
  });

  describe("edit_batch atomic replacement", () => {
    it("applies multiple non-overlapping hunks atomically regardless of input order", () => {
      const src = "line1 alpha\nline2 beta\nline3 gamma\n";
      const res = applyAtomicBatchEdits(
        src,
        [
          { oldText: "line3 gamma", newText: "line3 GAMMA" },
          { oldText: "line1 alpha", newText: "line1 ALPHA" },
        ],
        "sample.txt",
      );
      expect(res.editCount).toBe(2);
      expect(res.updatedContent).toBe("line1 ALPHA\nline2 beta\nline3 GAMMA\n");
    });

    it("supports LF edit strings against CRLF files without corrupting line endings", () => {
      const src = "a = 1\r\nb = 2\r\nc = 3\r\n";
      const res = applyAtomicBatchEdits(
        src,
        [{ oldText: "a = 1\nb = 2", newText: "a = 10\nb = 20" }],
        "crlf.txt",
      );
      expect(res.updatedContent).toBe("a = 10\r\nb = 20\r\nc = 3\r\n");
    });

    it("fails closed with zero mutations on ambiguous, missing, or overlapping hunks", () => {
      const dupSrc = "foo\nbar\nfoo\n";
      expect(() =>
        applyAtomicBatchEdits(
          dupSrc,
          [
            { oldText: "bar", newText: "BAR" },
            { oldText: "foo", newText: "FOO" },
          ],
          "dup.txt",
        ),
      ).toThrow(/matched 2 locations/i);

      expect(() =>
        applyAtomicBatchEdits(
          "abcdef",
          [
            { oldText: "abcd", newText: "XXXX" },
            { oldText: "cdef", newText: "YYYY" },
          ],
          "overlap.txt",
        ),
      ).toThrow(/overlap/i);

      expect(() =>
        applyAtomicBatchEdits(
          "hello",
          [{ oldText: "missing", newText: "world" }],
          "missing.txt",
        ),
      ).toThrow(/not found/i);
    });
  });

  describe("BackgroundTaskRegistry (bash_bg + task_manage)", () => {
    it("runs fast commands synchronously without leaving background entries", async () => {
      const dir = makeTempDir("pi-bg-sync-");
      const reg = new BackgroundTaskRegistry();
      try {
        const res = await reg.runCommand({
          command: `"${process.execPath}" -e "console.log('SYNC_OK')"`,
          cwd: dir,
          waitMsBeforeAsync: 5000,
        });
        expect(res.mode).toBe("sync");
        if (res.mode === "sync") {
          expect(res.status).toBe("completed");
          expect(res.exitCode).toBe(0);
          expect(res.output).toContain("SYNC_OK");
        }
        expect(reg.list()).toEqual([]);
      } finally {
        await reg.dispose();
      }
    });

    it("detaches long commands, supports list/status/send_input/kill, and leaves zero orphans on dispose", async () => {
      const dir = makeTempDir("pi-bg-async-");
      const reg = new BackgroundTaskRegistry();
      try {
        // Cross-OS interactive Node script that reads stdin lines and echoes them
        const cmd = `"${process.execPath}" -e "process.stdout.write('READY\\n'); process.stdin.setEncoding('utf8'); process.stdin.on('data', d => { process.stdout.write('ECHO:' + d); if (d.includes('QUIT')) process.exit(0); }); setInterval(() => {}, 1000);"`;
        const started = await reg.runCommand({
          command: cmd,
          cwd: dir,
          waitMsBeforeAsync: 300,
        });
        expect(started.mode).toBe("async");
        if (started.mode !== "async") return;
        expect(started.status).toBe("running");
        expect(started.pid).toBeGreaterThan(0);

        const listed = reg.list();
        expect(listed).toHaveLength(1);
        expect(listed[0]!.taskId).toBe(started.taskId);

        await reg.sendInput(started.taskId, "HELLO_STDIN\n");

        // Poll boundedly for echoed output
        let tail = "";
        for (let i = 0; i < 40; i += 1) {
          tail = reg.getStatus(started.taskId)?.outputTail ?? "";
          if (tail.includes("ECHO:HELLO_STDIN")) break;
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(tail).toContain("ECHO:HELLO_STDIN");

        const killed = await reg.killTask(started.taskId);
        expect(killed.ok).toBe(true);
        expect(killed.status).toBe("killed");
        if (started.pid) {
          expect(isProcessAlive(started.pid)).toBe(false);
        }

        // Start a second daemon process and verify dispose() kills it cleanly with 0 orphans
        const daemon = await reg.runCommand({
          command: `"${process.execPath}" -e "setInterval(() => {}, 1000);"`,
          cwd: dir,
          waitMsBeforeAsync: 250,
          isDaemon: true,
        });
        expect(daemon.mode).toBe("async");
        const daemonPid = daemon.mode === "async" ? daemon.pid : null;
        await reg.dispose();
        if (daemonPid) {
          expect(isProcessAlive(daemonPid)).toBe(false);
        }
      } finally {
        await reg.dispose();
      }
    });
  });

  describe("web_fetch SSRF protection & HTML extraction", () => {
    it("blocks loopback, RFC1918, metadata, IPv6 ULA/mapped, and non-http protocols", async () => {
      const blockedUrls = [
        "http://127.0.0.1/admin",
        "http://localhost:8787/api",
        "http://[::1]:8080/secret",
        "http://[::ffff:127.0.0.1]/secret",
        "http://10.0.0.1/internal",
        "http://172.16.5.4/internal",
        "http://192.168.1.10/router",
        "http://169.254.169.254/latest/meta-data/",
        "http://[fd00:ec2::254]/latest/meta-data/",
        "http://[fe80::1]/link-local",
        "http://0.0.0.0/",
        "file:///etc/passwd",
        "ftp://example.com/file",
      ];
      for (const u of blockedUrls) {
        await expect(assertSafeFetchUrl(u), `expected SSRF block for ${u}`).rejects.toThrow(
          /SSRF blocked/i,
        );
      }

      expect(isSsrfBlockedIp("8.8.8.8")).toBe(false);
      expect(isSsrfBlockedIp("93.184.216.34")).toBe(false);
      expect(isSsrfBlockedIp("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);
      expect(isSsrfBlockedIp("100.64.0.1")).toBe(true);
    });

    it("blocks DNS rebinding to private IP and blocks HTTP 302 redirect to loopback", async () => {
      await expect(
        assertSafeFetchUrl("https://rebind.example.test/", async () => [
          { address: "127.0.0.1", family: 4 },
        ]),
      ).rejects.toThrow(/SSRF blocked/i);

      // Stub DNS to a public IP and redirect traffic to our local test HTTP server
      const stubDns = async () => [{ address: "93.184.216.34", family: 4 }];
      const stubFetch: typeof fetch = (input, init) => {
        const u = new URL(String(input));
        return fetch(`${localHttpOrigin}${u.pathname}${u.search}`, init);
      };

      await expect(
        executeWebFetch(
          { url: "https://public.example.test/redirect-loopback" },
          { dnsLookup: stubDns, fetchImpl: stubFetch },
        ),
      ).rejects.toThrow(/SSRF blocked/i);

      // Safe redirect + HTML-to-Markdown extraction succeeds cleanly
      const fetched = await executeWebFetch(
        { url: "https://public.example.test/redirect-safe", maxChars: 2000 },
        { dnsLookup: stubDns, fetchImpl: stubFetch },
      );
      expect(fetched.status).toBe(200);
      expect(fetched.content).toContain("# Nous Guide");
      expect(fetched.content).toContain("# Overview");
      expect(fetched.content).toContain("[Docs](https://example.org/docs)");
      expect(fetched.content).toContain("- Fast");
      expect(fetched.content).not.toContain("alert(");
      expect(fetched.content).not.toContain("color:red");
    });

    it("converts HTML cleanly to Markdown", () => {
      const md = htmlToMarkdown("<h2>Title</h2><p>A &lt; B</p><pre><code>const x = 1;</code></pre>");
      expect(md).toContain("## Title");
      expect(md).toContain("A < B");
      expect(md).toContain("const x = 1;");
    });
  });

  describe("web_search pluggable providers & DuckDuckGo parser", () => {
    it("parses DuckDuckGo HTML lite results and detects anti-bot/CAPTCHA challenges without bypassing", () => {
      const sampleHtml = `
        <div class="result">
          <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnodejs.org%2Fdocs">Node.js Docs</a>
          <a class="result__snippet">Official <b>Node.js</b> API documentation &amp; guides.</a>
        </div>
        <div class="result">
          <a class="result__a" href="https://vitest.dev/">Vitest</a>
          <div class="result__snippet">Next generation testing framework.</div>
        </div>
      `;
      const parsed = parseDuckDuckGoHtmlResults(sampleHtml, 5);
      expect(parsed.blockedReason).toBeUndefined();
      expect(parsed.results).toEqual([
        {
          title: "Node.js Docs",
          url: "https://nodejs.org/docs",
          snippet: "Official Node.js API documentation & guides.",
        },
        {
          title: "Vitest",
          url: "https://vitest.dev/",
          snippet: "Next generation testing framework.",
        },
      ]);

      const blocked = parseDuckDuckGoHtmlResults(
        `<div class="anomaly-modal">Unfortunately, bots use DuckDuckGo too.</div>`,
        5,
      );
      expect(blocked.results).toEqual([]);
      expect(blocked.blockedReason).toMatch(/CAPTCHA|anti-bot/i);
    });

    it("respects webSearch.enabled=false and supports brave/tavily/searxng/custom adapters", async () => {
      const agentDir = makeTempDir("pi-websearch-");
      writeFileSync(
        join(agentDir, "settings.json"),
        JSON.stringify({ webSearch: { enabled: false, provider: "duckduckgo" } }),
      );
      expect(loadPiWebSearchConfig(agentDir).enabled).toBe(false);
      const disabled = await executeWebSearch({ query: "nous" }, { agentDir });
      expect(disabled.enabled).toBe(false);
      expect(disabled.results).toEqual([]);
      expect(disabled.error).toMatch(/disabled/i);

      // Brave adapter reads API key strictly from env in memory
      let seenBraveToken = "";
      const braveRes = await executeWebSearch(
        { query: "typescript", maxResults: 2 },
        {
          agentDir,
          configOverride: {
            enabled: true,
            provider: "brave",
            apiKeyEnv: "TEST_BRAVE_KEY",
          },
          env: { TEST_BRAVE_KEY: "brave-ephemeral-key" },
          fetchImpl: async (_url, init) => {
            const headers = (init?.headers ?? {}) as Record<string, string>;
            seenBraveToken = headers["X-Subscription-Token"] ?? "";
            return new Response(
              JSON.stringify({
                web: {
                  results: [
                    { title: "TS", url: "https://www.typescriptlang.org/", description: "Typed JS" },
                  ],
                },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          },
        },
      );
      expect(seenBraveToken).toBe("brave-ephemeral-key");
      expect(braveRes.results).toEqual([
        { title: "TS", url: "https://www.typescriptlang.org/", snippet: "Typed JS" },
      ]);

      // Tavily adapter
      const tavilyRes = await executeWebSearch(
        { query: "acp", maxResults: 3 },
        {
          agentDir,
          configOverride: { enabled: true, provider: "tavily", apiKeyEnv: "TEST_TAVILY_KEY" },
          env: { TEST_TAVILY_KEY: "tavily-key" },
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                results: [{ title: "ACP", url: "https://acp.example.org", content: "Agent protocol" }],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
        },
      );
      expect(tavilyRes.results[0]?.title).toBe("ACP");

      // SearXNG adapter
      const searxRes = await executeWebSearch(
        { query: "rust", maxResults: 3 },
        {
          agentDir,
          configOverride: {
            enabled: true,
            provider: "searxng",
            endpoint: "https://searx.example.org/search",
          },
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                results: [{ title: "Rust", url: "https://rust-lang.org", content: "Systems lang" }],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
        },
      );
      expect(searxRes.results[0]?.url).toBe("https://rust-lang.org");
    });
  });

  describe("read_document (.docx, .xlsx, .pptx, .pdf & zip-bomb cap)", () => {
    it("extracts text and tables from generated .docx, .xlsx, .pptx, and .pdf fixtures", async () => {
      const dir = makeTempDir("pi-docs-");

      // 1. .docx fixture with paragraphs, table, and page break
      const docxPath = join(dir, "report.docx");
      const docxXml =
        `<?xml version="1.0" encoding="UTF-8"?>` +
        `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>` +
        `<w:p><w:r><w:t>Quarterly Summary &amp; Plan</w:t></w:r></w:p>` +
        `<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Metric</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Value</w:t></w:r></w:p></w:tc></w:tr>` +
        `<w:tr><w:tc><w:p><w:r><w:t>Latency</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>42ms</w:t></w:r></w:p></w:tc></w:tr></w:tbl>` +
        `<w:p><w:r><w:br w:type="page"/></w:r></w:p>` +
        `<w:p><w:r><w:t>Page Two Notes</w:t></w:r></w:p>` +
        `</w:body></w:document>`;
      writeFileSync(docxPath, buildZipBuffer([{ name: "word/document.xml", data: docxXml }]));

      const docxAll = await executeReadDocument({ path: "report.docx", cwd: dir });
      expect(docxAll.format).toBe("docx");
      expect(docxAll.content).toContain("Quarterly Summary & Plan");
      expect(docxAll.content).toContain("| Metric | Value |");
      expect(docxAll.content).toContain("| Latency | 42ms |");
      expect(docxAll.content).toContain("Page Two Notes");

      const docxPage2 = await executeReadDocument({
        path: "report.docx",
        cwd: dir,
        startPage: 2,
        endPage: 2,
      });
      expect(docxPage2.content).toContain("Page Two Notes");
      expect(docxPage2.content).not.toContain("Quarterly Summary");

      // 2. .xlsx fixture with 2 sheets + sharedStrings + inlineStr + numbers + sparse columns
      const xlsxPath = join(dir, "metrics.xlsx");
      const xlsxZip = buildZipBuffer([
        {
          name: "xl/workbook.xml",
          data: `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Overview" sheetId="1" r:id="rId1"/><sheet name="Details" sheetId="2" r:id="rId2"/></sheets></workbook>`,
        },
        {
          name: "xl/_rels/workbook.xml.rels",
          data: `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>`,
        },
        {
          name: "xl/sharedStrings.xml",
          data: `<sst><si><t>Service</t></si><si><t>Status</t></si><si><t>Hub</t></si><si><t>Healthy</t></si></sst>`,
        },
        {
          name: "xl/worksheets/sheet1.xml",
          data: `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" t="s"><v>3</v></c></row></sheetData></worksheet>`,
        },
        {
          name: "xl/worksheets/sheet2.xml",
          data: `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Item</t></is></c><c r="C1"><v>99</v></c></row></sheetData></worksheet>`,
        },
      ]);
      writeFileSync(xlsxPath, xlsxZip);

      const xlsxFirst = await executeReadDocument({ path: "metrics.xlsx", cwd: dir });
      expect(xlsxFirst.content).toContain("Sheets: Overview, Details");
      expect(xlsxFirst.content).toContain("| Service | Status |");
      expect(xlsxFirst.content).toContain("| Hub | Healthy |");

      const xlsxSecond = await executeReadDocument({
        path: "metrics.xlsx",
        cwd: dir,
        sheet: "Details",
      });
      expect(xlsxSecond.content).toContain("Active Sheet: Details");
      expect(xlsxSecond.content).toContain("| Item |  | 99 |");

      // 3. .pptx fixture with slides 1, 2, 10 verifying numeric ordering
      const pptxPath = join(dir, "deck.pptx");
      const pptxZip = buildZipBuffer([
        {
          name: "ppt/slides/slide10.xml",
          data: `<p:sld><a:p><a:r><a:t>Final Tenth Slide</a:t></a:r></a:p></p:sld>`,
        },
        {
          name: "ppt/slides/slide1.xml",
          data: `<p:sld><a:p><a:r><a:t>Opening Slide</a:t></a:r></a:p></p:sld>`,
        },
        {
          name: "ppt/slides/slide2.xml",
          data: `<p:sld><a:p><a:r><a:t>Architecture Slide</a:t></a:r></a:p></p:sld>`,
        },
      ]);
      writeFileSync(pptxPath, pptxZip);

      const pptxRes = await executeReadDocument({ path: "deck.pptx", cwd: dir });
      const pos1 = pptxRes.content.indexOf("## Slide 1");
      const pos2 = pptxRes.content.indexOf("## Slide 2");
      const pos10 = pptxRes.content.indexOf("## Slide 10");
      expect(pos1).toBeGreaterThanOrEqual(0);
      expect(pos2).toBeGreaterThan(pos1);
      expect(pos10).toBeGreaterThan(pos2);
      expect(pptxRes.content).toContain("Architecture Slide");

      // 4. .pdf fixture with both plain & FlateDecode streams
      const pdfPath = join(dir, "spec.pdf");
      writeFileSync(
        pdfPath,
        buildMinimalPdfBuffer([
          { text: "Page One (Plain Stream)", flate: false },
          { text: "Page Two Flate Compressed", flate: true },
        ]),
      );

      const pdfAll = await executeReadDocument({ path: "spec.pdf", cwd: dir });
      expect(pdfAll.content).toContain("Page One (Plain Stream)");
      expect(pdfAll.content).toContain("Page Two Flate Compressed");

      const pdfPage2 = await executeReadDocument({
        path: "spec.pdf",
        cwd: dir,
        startPage: 2,
        endPage: 2,
      });
      expect(pdfPage2.content).toContain("Page Two Flate Compressed");
      expect(pdfPage2.content).not.toContain("Page One");
    });

    it("enforces zip-bomb uncompressed size cap on both declared and forged headers", () => {
      // Declared size > 32 MB
      const declaredBomb = buildZipBuffer([
        {
          name: "word/document.xml",
          data: "small",
          forgedUncompressedSize: 40 * 1024 * 1024,
        },
      ]);
      expect(() => readBoundedZipEntries(declaredBomb)).toThrow(/Zip-bomb/i);

      // Forged small header hiding larger actual inflated stream (tested with tight 4 KiB budget)
      const actualBig = Buffer.alloc(16 * 1024, 0x41);
      const forgedBomb = buildZipBuffer([
        {
          name: "word/document.xml",
          data: actualBig,
          compress: true,
          forgedUncompressedSize: 100,
        },
      ]);
      expect(() => readBoundedZipEntries(forgedBomb, 4 * 1024)).toThrow(/Zip-bomb/i);
    });
  });

  describe("role-router declarative heterogeneous model selection", () => {
    it("infers canonical model families across direct providers, aggregators, and custom proxies", () => {
      expect(inferModelFamily("openai", "gpt-5.4")).toBe("gpt");
      expect(inferModelFamily("openai", "o3-mini")).toBe("gpt");
      expect(inferModelFamily("anthropic", "claude-sonnet-4-5")).toBe("claude");
      expect(inferModelFamily("openrouter", "google/gemini-2.5-pro")).toBe("gemini");
      expect(inferModelFamily("custom-relay", "kimi-k2-thinking")).toBe("kimi");
      expect(inferModelFamily("my-gateway", "glm-5")).toBe("glm");
      expect(inferModelFamily("deepseek", "deepseek-r1")).toBe("deepseek");
      expect(inferModelFamily("dashscope", "qwen3-coder-plus")).toBe("qwen");
      expect(matchesModelGlob("openai/*gpt*", { provider: "openai", id: "gpt-5.4" })).toBe(true);
      expect(matchesModelGlob("*gemini*", { provider: "google", id: "gemini-2.5-pro" })).toBe(true);
    });

    it("enforces distinctFamilyFrom when multiple families exist and falls back cleanly on single family", () => {
      const agentDir = makeTempDir("pi-roles-");
      writeFileSync(
        join(agentDir, "models.json"),
        JSON.stringify({
          providers: {
            "custom-openai": {
              baseUrl: "https://api.example.invalid/v1",
              apiKey: "stub",
              api: "openai-completions",
              models: [{ id: "gpt-5.4", name: "GPT 5.4" }],
            },
            "custom-google": {
              baseUrl: "https://api.example.invalid/v1",
              apiKey: "stub",
              api: "openai-completions",
              models: [{ id: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }],
            },
            "custom-kimi": {
              baseUrl: "https://api.example.invalid/v1",
              apiKey: "stub",
              api: "openai-completions",
              models: [{ id: "kimi-k2", name: "Kimi K2" }],
            },
          },
        }),
      );
      writeFileSync(
        join(agentDir, "settings.json"),
        JSON.stringify({
          roleProfiles: {
            coder: { prefer: ["*gpt*"], effort: "high" },
            reviewer: {
              prefer: ["*gpt*", "*gemini*", "*kimi*"],
              distinctFamilyFrom: "coder",
              effort: "medium",
            },
          },
        }),
      );

      const multiModels = [
        { provider: "custom-openai", id: "gpt-5.4", name: "GPT 5.4" },
        { provider: "custom-google", id: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
        { provider: "custom-kimi", id: "kimi-k2", name: "Kimi K2" },
      ] as unknown as Array<NonNullable<Parameters<typeof resolvePiRoleModel>[0]["fallbackModel"]>>;

      const mockRuntime = {
        getModel: (p: string, id: string) =>
          multiModels.find((m) => m.provider === p && m.id === id),
        getAvailableSnapshot: () => multiModels,
        getModels: () => multiModels,
      };

      const coder = resolvePiRoleModel({
        role: "coder",
        modelRuntime: mockRuntime,
        agentDir,
      });
      expect(coder.model?.id).toBe("gpt-5.4");
      expect(coder.family).toBe("gpt");
      expect(coder.effort).toBe("high");

      // Reviewer skips *gpt* because distinctFamilyFrom="coder" (gpt) and selects Gemini!
      const reviewer = resolvePiRoleModel({
        role: "reviewer",
        modelRuntime: mockRuntime,
        agentDir,
        siblingModels: { coder: { provider: "custom-openai", id: "gpt-5.4" } },
      });
      expect(reviewer.model?.id).toBe("gemini-2.5-pro");
      expect(reviewer.family).toBe("gemini");
      expect(reviewer.distinctFamilySatisfied).toBe(true);
      expect(reviewer.usedFallback).toBe(false);

      // Single-family graceful fallback when only GPT is configured
      const singleDir = makeTempDir("pi-roles-single-");
      const singleModels = [multiModels[0]!];
      const singleRuntime = {
        getModel: (p: string, id: string) =>
          singleModels.find((m) => m.provider === p && m.id === id),
        getAvailableSnapshot: () => singleModels,
        getModels: () => singleModels,
      };
      const singleReviewer = resolvePiRoleModel({
        role: "reviewer",
        modelRuntime: singleRuntime,
        agentDir: singleDir,
        roleProfiles: {
          reviewer: { prefer: ["*gemini*", "*gpt*"], distinctFamilyFrom: "coder" },
        },
        siblingModels: { coder: "custom-openai/gpt-5.4" },
      });
      expect(singleReviewer.model?.id).toBe("gpt-5.4");
      expect(singleReviewer.distinctFamilySatisfied).toBe(false);
      expect(singleReviewer.usedFallback).toBe(true);

      // CLI --role-profiles parsing + loadPiRoleProfiles merge
      const parsedCli = parsePiAcpCliArgs([
        "--agent-dir",
        agentDir,
        "--role-profiles",
        JSON.stringify({ fast: { prefer: ["*kimi*"], effort: "low" } }),
      ]);
      expect(parsedCli.roleProfiles?.fast?.prefer).toEqual(["*kimi*"]);
      const merged = loadPiRoleProfiles(agentDir, parsedCli.roleProfiles);
      expect(merged.coder?.prefer).toEqual(["*gpt*"]);
      expect(merged.fast?.effort).toBe("low");
    });
  });

  describe("permission-bridge metadata for flagship tools", () => {
    it("classifies read-only, edit, file, and task_manage tools accurately", () => {
      for (const name of ["read", "grep", "find", "ls", "update_plan", "web_fetch", "web_search", "read_document"]) {
        expect(PI_READ_ONLY_TOOLS.has(name)).toBe(true);
      }
      for (const name of ["edit", "write", "edit_batch"]) {
        expect(PI_EDIT_TOOLS.has(name)).toBe(true);
        expect(PI_READ_ONLY_TOOLS.has(name)).toBe(false);
      }
      expect(isPiFileToolName("edit_batch")).toBe(true);
      expect(isPiFileToolName("read_document")).toBe(true);
      expect(isReadOnlyTaskManageAction({ action: "list" })).toBe(true);
      expect(isReadOnlyTaskManageAction({ action: "status" })).toBe(true);
      expect(isReadOnlyTaskManageAction({ action: "send_input" })).toBe(false);
      expect(isReadOnlyTaskManageAction({ action: "kill" })).toBe(false);

      const editMeta = buildStructuredToolMeta(
        "edit_batch",
        { path: "a.ts", edits: [{ oldText: "1", newText: "2" }] },
        "/repo",
        { platform: "linux" },
      );
      expect(editMeta.kind).toBe("edit");
      expect(editMeta.locations?.[0]?.path).toBe("/repo/a.ts");

      expect(buildStructuredToolMeta("update_plan", { entries: [] }, "/repo").kind).toBe("think");
      expect(buildStructuredToolMeta("web_fetch", { url: "https://example.org" }, "/repo").kind).toBe("fetch");
      expect(buildStructuredToolMeta("web_search", { query: "nous" }, "/repo").kind).toBe("search");
      expect(buildStructuredToolMeta("bash_bg", { command: "echo hi" }, "/repo").kind).toBe("execute");
      expect(buildStructuredToolMeta("task_manage", { action: "list" }, "/repo").kind).toBe("read");
      expect(buildStructuredToolMeta("task_manage", { action: "kill", taskId: "t1" }, "/repo").kind).toBe("execute");
    });
  });
});
