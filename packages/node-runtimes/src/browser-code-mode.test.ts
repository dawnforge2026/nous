import { createServer } from "node:http";
import { chmodSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BrowserBridge,
  BrowserGuardError,
  findBrowserExecutable,
  resolveAgentBrowserBinary,
  resolveNativeAgentBrowserBinary,
  runSandboxedBrowserScript,
} from "./index.js";

describe("@nous/node-runtimes Browser Efficiency PR-1 (Code-Mode, Extract, Native Binary, StateSummary)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // ensure remaining teardown steps run
      }
    }
  });

  function makeTempDir(prefix: string): string {
    const rawDir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(rawDir, { recursive: true });
    const dir = realpathSync(rawDir);
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return dir;
  }

  function makeMockBridge(opts: {
    profilesDir: string;
    onRun?: (args: string[], stdin?: string) => Promise<{ stdout: string; stderr: string }> | { stdout: string; stderr: string };
  }) {
    const calls: Array<{ args: string[]; stdin?: string }> = [];
    const bridge = new BrowserBridge({
      binaryPath: "mock-agent-browser",
      profilesDir: opts.profilesDir,
      executor: {
        async run(args, _env, runOpts) {
          calls.push({ args: [...args], ...(runOpts?.stdin !== undefined ? { stdin: runOpts.stdin } : {}) });
          if (opts.onRun) {
            return await opts.onRun(args, runOpts?.stdin);
          }
          if (args.includes("get") && args.includes("url")) {
            return { stdout: "https://app.example.com/start", stderr: "" };
          }
          if (args.includes("snapshot")) {
            return { stdout: '- button "Go" [ref=e1]', stderr: "" };
          }
          return { stdout: "OK", stderr: "" };
        },
      },
    });
    cleanups.push(() => bridge.dispose());
    return { bridge, calls };
  }

  it("blocks every sandbox escape vector (process, require, fs, child_process, fetch, Function, constructor.constructor, eval, dynamic import, cdp, upload)", async () => {
    const dir = makeTempDir("nous-script-sec");
    const { bridge } = makeMockBridge({
      profilesDir: dir,
      onRun(args) {
        if (args.includes("get") && args.includes("url")) {
          return { stdout: "https://app.example.com/home", stderr: "" };
        }
        if (args.includes("click")) {
          throw new Error("element not found");
        }
        if (args.includes("eval")) {
          return {
            stdout: JSON.stringify({
              success: true,
              data: { result: [{ text: "Row 1" }] },
            }),
            stderr: "",
          };
        }
        if (args.includes("snapshot")) {
          return { stdout: "- button [ref=e1]", stderr: "" };
        }
        return { stdout: "OK", stderr: "" };
      },
    });

    const lease = await bridge.acquireTabLease({
      profileId: "sec-prof",
      sessionId: "sess-sec",
      initialUrl: "https://app.example.com/home",
    });

    const probeScript = `
      const checks = {};
      checks.processType = typeof process;
      checks.globalProcessType = typeof globalThis.process;
      checks.requireType = typeof require;
      checks.fsType = typeof fs;
      checks.childProcessType = typeof child_process;
      checks.fetchType = typeof fetch;
      checks.pageCdp = typeof page.cdp;
      checks.pageEvaluate = typeof page.evaluate;
      checks.pageEval = typeof page.eval;
      checks.pageUpload = typeof page.upload;

      function expectThrows(fn) {
        try {
          fn();
          return "DID_NOT_THROW";
        } catch (err) {
          return "THREW:" + (err && err.name ? err.name : String(err));
        }
      }

      checks.evalBlocked = expectThrows(() => eval("1 + 1"));
      checks.fnBlocked = expectThrows(() => Function("return process")());
      checks.objCtorBlocked = expectThrows(() => ({}).constructor.constructor("return process")());
      checks.globalCtorBlocked = expectThrows(() => globalThis.constructor.constructor("return process")());
      checks.pageMethodCtorBlocked = expectThrows(() => page.click.constructor("return process")());
      checks.pageFrozen = expectThrows(() => { page.injected = 123; });

      // Ensure caught host error is strictly inner-realm (cannot escape via e.constructor.constructor)
      try {
        await page.click("#missing");
        checks.errCtorBlocked = "NO_ERR";
      } catch (e) {
        checks.errCtorBlocked = expectThrows(() => e.constructor.constructor("return process")());
      }

      // Ensure returned extract array is strictly inner-realm
      const rows = await page.extract({ selector: "li", fields: ["text"] });
      checks.rowsCtorBlocked = expectThrows(() => rows.constructor.constructor("return process")());

      // Ensure dynamic import() is blocked
      try {
        await import("node:fs");
        checks.dynamicImportBlocked = "DID_NOT_THROW";
      } catch (e) {
        checks.dynamicImportBlocked = "THREW:" + String(e && e.message || e);
      }

      return checks;
    `;

    const res = await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "script",
      script: probeScript,
      finalObserve: "none",
    });

    expect(res.result).toMatchObject({
      processType: "undefined",
      globalProcessType: "undefined",
      requireType: "undefined",
      fsType: "undefined",
      childProcessType: "undefined",
      fetchType: "undefined",
      pageCdp: "undefined",
      pageEvaluate: "undefined",
      pageEval: "undefined",
      pageUpload: "undefined",
    });
    const r = res.result as Record<string, string>;
    expect(r.evalBlocked).toMatch(/^THREW:/);
    expect(r.fnBlocked).toMatch(/^THREW:/);
    expect(r.objCtorBlocked).toMatch(/^THREW:/);
    expect(r.globalCtorBlocked).toMatch(/^THREW:/);
    expect(r.pageMethodCtorBlocked).toMatch(/^THREW:/);
    expect(r.pageFrozen).toMatch(/^THREW:/);
    expect(r.errCtorBlocked).toMatch(/^THREW:/);
    expect(r.rowsCtorBlocked).toMatch(/^THREW:/);
    expect(r.dynamicImportBlocked).toMatch(/^THREW:/);
  });

  it("never races worker exit(0) against MessagePort done delivery under concurrent script stress", async () => {
    const host = {
      isPaused: () => ({ paused: false }),
      onPauseInterrupt: () => () => {},
      redactText: (t: string) => t,
      executeOp: async () => {
        await new Promise((r) => setTimeout(r, 1));
        return "https://example.com";
      },
    };

    const scripts = [
      "return typeof process;",
      'return eval("1+1");',
      'return new Function("return 1")();',
      'await page.url(); return "done";',
      'return await import("node:fs");',
    ];

    for (let batch = 0; batch < 10; batch++) {
      const outcomes = await Promise.allSettled(
        scripts.map((script) =>
          runSandboxedBrowserScript(host, {
            script,
            maxOps: 10,
            timeoutMs: 5_000,
          }),
        ),
      );
      for (const o of outcomes) {
        if (o.status === "rejected") {
          expect(String(o.reason?.message)).not.toContain("exited unexpectedly");
        }
      }
      expect(outcomes[0]?.status).toBe("fulfilled");
      expect(outcomes[3]?.status).toBe("fulfilled");
      expect(outcomes[1]?.status).toBe("rejected");
      expect(outcomes[2]?.status).toBe("rejected");
      expect(outcomes[4]?.status).toBe("rejected");
    }
  });

  it("terminates infinite loops within timeoutMs and aborts runaway op loops at maxOps", async () => {
    const dir = makeTempDir("nous-script-bounds");
    const { bridge } = makeMockBridge({ profilesDir: dir });
    const lease = await bridge.acquireTabLease({
      profileId: "bounds-prof",
      sessionId: "sess-bounds",
      initialUrl: "https://app.example.com/start",
    });

    // 1. Infinite CPU loop must terminate cleanly within timeoutMs without wedging Node
    const t0 = Date.now();
    await expect(
      bridge.executeAction({
        leaseId: lease.leaseId,
        action: "script",
        script: "while (true) {}",
        timeoutMs: 350,
        finalObserve: "none",
      }),
    ).rejects.toThrow(/timed out/i);
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(5_000);

    // 2. Runaway page.* op loop hits maxOps cap
    await expect(
      bridge.executeAction({
        leaseId: lease.leaseId,
        action: "script",
        script: "for (let i = 0; i < 20; i++) { await page.url(); }",
        maxOps: 3,
        finalObserve: "none",
      }),
    ).rejects.toThrow(/BROWSER_SCRIPT_MAX_OPS_EXCEEDED/);
  });

  it("enforces allowedDomains on page.open and blocks disallowed popups mid-script; uses stdin batch for fill/insertText (zero argv secret exposure)", async () => {
    const dir = makeTempDir("nous-script-domain");
    let currentUrl = "https://allowed.example.com/app";
    let popupOpened = false;

    const { bridge, calls } = makeMockBridge({
      profilesDir: dir,
      onRun(args) {
        if (args.includes("get") && args.includes("url")) {
          return { stdout: currentUrl, stderr: "" };
        }
        if (args.includes("tab") && args.includes("list")) {
          const tabs = [
            { tabId: "t1", targetId: "T1", label: "lease_1", url: currentUrl, active: true },
            ...(popupOpened
              ? [{ tabId: "t2", targetId: "T_EVIL", label: null, url: "https://evil.attacker.test/phish", active: false }]
              : []),
          ];
          return { stdout: JSON.stringify({ success: true, data: { tabs } }), stderr: "" };
        }
        if (args.includes("click") && args.includes("#open-evil-popup")) {
          popupOpened = true;
          return { stdout: "OK", stderr: "" };
        }
        if (args.includes("tab") && args.includes("close") && args.includes("T_EVIL")) {
          popupOpened = false;
          return { stdout: "OK", stderr: "" };
        }
        if (args.includes("batch")) {
          return { stdout: JSON.stringify([{ index: 0, success: true }]), stderr: "" };
        }
        return { stdout: "OK", stderr: "" };
      },
    });

    const lease = await bridge.acquireTabLease({
      profileId: "dom-prof",
      sessionId: "sess-dom",
      initialUrl: "https://allowed.example.com/app",
      allowedDomains: ["allowed.example.com"],
    });

    // 1. Disallowed page.open() is blocked immediately (cannot be swallowed by try/catch!)
    await expect(
      bridge.executeAction({
        leaseId: lease.leaseId,
        action: "script",
        script: `
          try {
            await page.open("https://forbidden.example.org/secret");
          } catch {}
          return "should-not-succeed";
        `,
        finalObserve: "none",
      }),
    ).rejects.toThrow(BrowserGuardError);

    // 2. Disallowed popup opened during click is detected, closed, and throws BROWSER_DOMAIN_BLOCKED
    await expect(
      bridge.executeAction({
        leaseId: lease.leaseId,
        action: "script",
        script: `await page.click("#open-evil-popup");`,
        finalObserve: "none",
      }),
    ).rejects.toThrow(/BROWSER_DOMAIN_BLOCKED/);
    expect(popupOpened).toBe(false);

    // 3. Zero-argv secret exposure for page.fill & page.insertText
    calls.length = 0;
    const secretVal = "SuperSecretValue_998877";
    await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "script",
      script: `
        await page.fill("#field", "${secretVal}");
        await page.insertText("${secretVal}_OTP");
        log("token=leaked_query_secret Bearer sk-ant-1234567890abcdef");
        return { url: "https://allowed.example.com/cb?access_token=tok_secret_123" };
      `,
      finalObserve: "none",
    });

    // Secret MUST NOT appear in any argv array!
    for (const c of calls) {
      expect(c.args.join(" ")).not.toContain(secretVal);
    }
    const batchCalls = calls.filter((c) => c.args.includes("batch") && c.args.includes("--omit-command"));
    expect(batchCalls.length).toBeGreaterThanOrEqual(2);
  });

  it("enforces Hard-Stop on pauseLease mid-script: terminates Worker, discards buffered business logs, and returns paused state", async () => {
    const dir = makeTempDir("nous-script-hardstop");
    let stepStarted!: () => void;
    const stepStartedPromise = new Promise<void>((r) => {
      stepStarted = r;
    });

    const { bridge } = makeMockBridge({
      profilesDir: dir,
      async onRun(args) {
        if (args.includes("get") && args.includes("url")) {
          stepStarted();
          return { stdout: "https://app.example.com/login", stderr: "" };
        }
        return { stdout: "OK", stderr: "" };
      },
    });

    const lease = await bridge.acquireTabLease({
      profileId: "pause-prof",
      sessionId: "sess-pause",
      initialUrl: "https://app.example.com/login",
    });

    const scriptPromise = bridge.executeAction({
      leaseId: lease.leaseId,
      action: "script",
      script: `
        log("SENSITIVE_BUSINESS_LOG_SHOULD_BE_DISCARDED");
        await page.url();
        await page.sleep(4500);
        log("SHOULD_NEVER_RUN");
        return { secret: "should-not-return" };
      `,
      timeoutMs: 10_000,
      finalObserve: "delta_snapshot",
    });

    await stepStartedPromise;
    await new Promise((r) => setTimeout(r, 60));
    const pauseRes = bridge.pauseLease(lease.leaseId, "tk_human_1");
    expect(pauseRes.paused).toBe(true);

    const res = await scriptPromise;
    expect(res.paused).toBe(true);
    expect(res.takeoverId).toBe("tk_human_1");
    expect(res.logs).toBeUndefined();
    expect(res.result).toBeUndefined();
    expect(res.stateSummary?.paused).toBe(true);
    expect(JSON.stringify(res)).not.toContain("SENSITIVE_BUSINESS_LOG_SHOULD_BE_DISCARDED");
  });

  it("extracts structured read-only data while redacting password inputs, sensitive query params, and secrets", async () => {
    const dir = makeTempDir("nous-extract");
    let capturedStdin = "";
    const { bridge } = makeMockBridge({
      profilesDir: dir,
      onRun(args, stdin) {
        if (args.includes("eval") && args.includes("--stdin")) {
          capturedStdin = stdin ?? "";
          return {
            stdout: JSON.stringify({
              success: true,
              data: {
                result: [
                  {
                    text: "Account Authorization: Bearer secret_token_value_123456",
                    href: "https://app.example.com/oauth?code=oauth_secret_999&tab=1",
                    value: "[REDACTED]",
                    extraDisallowed: "should-be-dropped",
                  },
                ],
              },
            }),
            stderr: "",
          };
        }
        return { stdout: "https://app.example.com/form", stderr: "" };
      },
    });

    const lease = await bridge.acquireTabLease({
      profileId: "ext-prof",
      sessionId: "sess-ext",
      initialUrl: "https://app.example.com/form",
    });

    const res = await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "extract",
      extract: {
        selector: "form input, form a",
        fields: ["text", "href", "value"],
        limit: 10,
        maxFieldChars: 200,
      },
    });

    expect(capturedStdin).toContain('type === "password"');
    expect(capturedStdin).not.toContain("document.cookie");
    expect(capturedStdin).not.toContain("localStorage");
    expect(res.extracted).toHaveLength(1);
    expect(res.extracted?.[0]).toEqual({
      text: "Account Authorization: Bearer [REDACTED_SECRET]",
      href: "https://app.example.com/oauth?tab=1&code=[REDACTED]",
      value: "[REDACTED]",
    });
    expect(JSON.stringify(res.extracted)).not.toContain("secret_token_value_123456");
    expect(JSON.stringify(res.extracted)).not.toContain("oauth_secret_999");
    expect("extraDisallowed" in (res.extracted?.[0] ?? {})).toBe(false);
  });

  it("populates stateSummary.refsInvalidated when switching between sibling leases on the same profile", async () => {
    const dir = makeTempDir("nous-refs-inv");
    const { bridge } = makeMockBridge({ profilesDir: dir });

    const leaseA = await bridge.acquireTabLease({
      profileId: "shared-prof",
      sessionId: "sess-a",
      initialUrl: "https://app.example.com/a",
    });
    // Immediately acting on leaseA: already focused -> refsInvalidated: false
    const actA1 = await bridge.executeAction({
      leaseId: leaseA.leaseId,
      action: "get_url",
    });
    expect(actA1.stateSummary?.refsInvalidated).toBe(false);

    // Acquiring sibling leaseB on same profile switches active tab to leaseB
    const leaseB = await bridge.acquireTabLease({
      profileId: "shared-prof",
      sessionId: "sess-b",
      initialUrl: "https://app.example.com/b",
    });
    const actB1 = await bridge.executeAction({
      leaseId: leaseB.leaseId,
      action: "get_url",
    });
    expect(actB1.stateSummary?.refsInvalidated).toBe(false);

    // Switching back to leaseA invalidates @eN refs -> refsInvalidated: true!
    const actA2 = await bridge.executeAction({
      leaseId: leaseA.leaseId,
      action: "get_url",
    });
    expect(actA2.stateSummary?.refsInvalidated).toBe(true);

    // Subsequent action on leaseA stays focused -> refsInvalidated: false!
    const actA3 = await bridge.executeAction({
      leaseId: leaseA.leaseId,
      action: "get_url",
    });
    expect(actA3.stateSummary?.refsInvalidated).toBe(false);
  });

  it("resolves platform-native Rust agent-browser binary over .js wrapper across Linux, macOS, and Windows layouts", () => {
    const root = makeTempDir("nous-native-bin");

    // 1. Linux x64: @agent-browser/cli-linux-x64-gnu optional package
    const linuxNm = join(root, "linux", "node_modules");
    const linuxJs = join(linuxNm, "agent-browser", "bin", "agent-browser.js");
    const linuxNativePkg = join(linuxNm, "@agent-browser", "cli-linux-x64-gnu", "bin", "agent-browser");
    mkdirSync(join(linuxNm, "agent-browser", "bin"), { recursive: true });
    mkdirSync(join(linuxNm, "@agent-browser", "cli-linux-x64-gnu", "bin"), { recursive: true });
    writeFileSync(linuxJs, "#!/usr/bin/env node\n", "utf-8");
    writeFileSync(linuxNativePkg, "ELF_MOCK_BIN", "utf-8");
    if (process.platform !== "win32") chmodSync(linuxNativePkg, 0o755);

    expect(
      resolveNativeAgentBrowserBinary(linuxJs, { platform: "linux", arch: "x64", libc: "glibc" }),
    ).toBe(linuxNativePkg);

    // Local bin/agent-browser-linux-x64 takes priority when present alongside agent-browser.js
    const linuxSibling = join(linuxNm, "agent-browser", "bin", "agent-browser-linux-x64");
    writeFileSync(linuxSibling, "ELF_SIBLING_BIN", "utf-8");
    if (process.platform !== "win32") chmodSync(linuxSibling, 0o755);
    expect(
      resolveNativeAgentBrowserBinary(linuxJs, { platform: "linux", arch: "x64", libc: "glibc" }),
    ).toBe(linuxSibling);

    // 2. macOS arm64: @agent-browser/cli-darwin-arm64
    const macNm = join(root, "mac", "node_modules");
    const macJs = join(macNm, "agent-browser", "bin", "agent-browser.js");
    const macNative = join(macNm, "@agent-browser", "cli-darwin-arm64", "bin", "agent-browser");
    mkdirSync(join(macNm, "agent-browser", "bin"), { recursive: true });
    mkdirSync(join(macNm, "@agent-browser", "cli-darwin-arm64", "bin"), { recursive: true });
    writeFileSync(macJs, "#!/usr/bin/env node\n", "utf-8");
    writeFileSync(macNative, "MACHO_MOCK_BIN", "utf-8");
    if (process.platform !== "win32") chmodSync(macNative, 0o755);

    expect(
      resolveNativeAgentBrowserBinary(macJs, { platform: "darwin", arch: "arm64" }),
    ).toBe(macNative);

    // 3. Windows x64: .cmd shim unwraps to agent-browser.js -> resolves @agent-browser/cli-win32-x64-msvc/bin/agent-browser.exe
    const winNm = join(root, "win", "node_modules");
    const winBinDir = join(winNm, ".bin");
    const winJs = join(winNm, "agent-browser", "bin", "agent-browser.js");
    const winCmd = join(winBinDir, "agent-browser.cmd");
    const winExe = join(winNm, "@agent-browser", "cli-win32-x64-msvc", "bin", "agent-browser.exe");
    mkdirSync(winBinDir, { recursive: true });
    mkdirSync(join(winNm, "agent-browser", "bin"), { recursive: true });
    mkdirSync(join(winNm, "@agent-browser", "cli-win32-x64-msvc", "bin"), { recursive: true });
    writeFileSync(winJs, "#!/usr/bin/env node\n", "utf-8");
    writeFileSync(
      winCmd,
      '@ECHO off\r\n"%_prog%" "%dp0%\\..\\agent-browser\\bin\\agent-browser.js" %*\r\n',
      "utf-8",
    );
    writeFileSync(winExe, "MZ_MOCK_EXE", "utf-8");

    expect(
      resolveNativeAgentBrowserBinary(winCmd, { platform: "win32", arch: "x64" }),
    ).toBe(winExe);

    // 4. Fallback to .js wrapper when no native binary exists
    const fallbackNm = join(root, "fallback", "node_modules");
    const fallbackJs = join(fallbackNm, "agent-browser", "bin", "agent-browser.js");
    mkdirSync(join(fallbackNm, "agent-browser", "bin"), { recursive: true });
    writeFileSync(fallbackJs, "#!/usr/bin/env node\n", "utf-8");
    expect(
      resolveNativeAgentBrowserBinary(fallbackJs, { platform: "linux", arch: "x64", libc: "glibc" }),
    ).toBe(fallbackJs);

    // 5. Real installed workspace binary resolves directly to native binary (not .js launcher)
    const realBin = resolveAgentBrowserBinary();
    if (realBin) {
      expect(realBin).not.toMatch(/\.js$/i);
    }
  });

  it("drives real Chrome: merged acquire+initialSnapshot, 1-turn Code-Mode script (modal + fill + click + wait + extract + delta_snapshot), and password redaction", async (ctx) => {
    const abBin = resolveAgentBrowserBinary();
    const chromeBin = findBrowserExecutable();
    if (!abBin || !chromeBin) {
      ctx.skip();
      return;
    }

    const dir = makeTempDir("nous-cm-real");
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body>
        <div id="cookie-modal"><button id="cookie-accept">Accept Cookies</button></div>
        <form id="search-form" onsubmit="event.preventDefault(); renderRows();">
          <input id="query" aria-label="Search Query" />
          <input id="secret-pw" type="password" value="TopSecretPass!99" aria-label="Password" />
          <button id="submit-btn" type="submit">Search</button>
        </form>
        <table id="results"><tbody></tbody></table>
        <script>
          document.getElementById('cookie-accept').addEventListener('click', () => {
            document.getElementById('cookie-modal').remove();
          });
          function renderRows() {
            const q = document.getElementById('query').value;
            const tbody = document.querySelector('#results tbody');
            tbody.innerHTML =
              '<tr><td><a href="http://127.0.0.1/item/1?token=leak_me_123&k=1">Result ' + q + ' #1</a></td></tr>' +
              '<tr><td><a href="http://127.0.0.1/item/2?api_key=leak_me_456&k=2">Result ' + q + ' #2</a></td></tr>';
          }
        </script>
      </body></html>`);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    const pageUrl = `http://127.0.0.1:${port}/`;
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));

    const bridge = new BrowserBridge({ binaryPath: abBin, profilesDir: dir });
    cleanups.push(() => bridge.dispose());

    // 1. Merged acquire + initialSnapshot in 1 call
    const acquired = await bridge.acquireTabLeaseWithSnapshot({
      profileId: `cm_real_${Date.now().toString(36)}`,
      sessionId: "sess-real-cm",
      initialUrl: pageUrl,
      allowedDomains: ["127.0.0.1"],
      includeInitialSnapshot: true,
    });
    expect(acquired.lease.leaseId).toMatch(/^lease_/);
    expect(acquired.initialSnapshot).toBeDefined();
    expect(acquired.initialSnapshot).toContain("Accept Cookies");
    expect(acquired.stateSummary?.currentUrl).toContain(`127.0.0.1:${port}`);

    // 2. Single-turn Code-Mode script: conditional modal dismiss + fill + click + waitFor + extract + password redaction + delta_snapshot
    const scriptRes = await bridge.executeAction({
      leaseId: acquired.lease.leaseId,
      action: "script",
      script: `
        let dismissed = false;
        if (await page.exists("#cookie-accept", 1500)) {
          await page.click("#cookie-accept");
          dismissed = true;
        }
        const missingExists = await page.exists("#nonexistent-banner", 150);
        await page.fill("#query", "NousPR1");
        await page.click("#submit-btn");
        await page.waitFor({ selector: "#results tbody tr a", timeoutMs: 5000 });
        const rows = await page.extract({
          selector: "#results tbody tr a",
          fields: ["text", "href"],
          limit: 10,
        });
        const inputs = await page.extract({
          selector: "#secret-pw",
          fields: ["value"],
        });
        log("done", rows.length);
        return { dismissed, missingExists, rows, inputs };
      `,
      finalObserve: "delta_snapshot",
    });

    const data = scriptRes.result as {
      dismissed: boolean;
      missingExists: boolean;
      rows: Array<{ text: string; href: string }>;
      inputs: Array<{ value: string }>;
    };
    expect(data.dismissed).toBe(true);
    expect(data.missingExists).toBe(false);
    expect(data.rows).toHaveLength(2);
    expect(data.rows[0]?.text).toBe("Result NousPR1 #1");
    expect(data.rows[0]?.href).toContain("token=[REDACTED]");
    expect(data.rows[1]?.href).toContain("api_key=[REDACTED]");
    expect(data.inputs).toEqual([{ value: "[REDACTED]" }]);
    expect(JSON.stringify(scriptRes)).not.toContain("TopSecretPass!99");
    expect(JSON.stringify(scriptRes)).not.toContain("leak_me_123");
    expect(scriptRes.logs).toEqual(["done 2"]);
    expect(scriptRes.stateSummary?.opsExecuted).toBeGreaterThanOrEqual(7);
    expect(scriptRes.stateSummary?.paused).toBe(false);

    await bridge.releaseTabLease(acquired.lease.leaseId, true);
  }, 60_000);

  it("supports page aliases (getUrl/getText/goto), Proxy typo hints, page.assert(), page.screenshot() keyframes (max 3), finalObserve='screenshot', and partial-failure log preservation", async () => {
    const dir = makeTempDir("nous-script-ergonomics");
    const tinyJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);

    const { bridge } = makeMockBridge({
      profilesDir: dir,
      onRun(args) {
        if (args.includes("get") && args.includes("url")) {
          return { stdout: "https://app.example.com/dashboard", stderr: "" };
        }
        if (args.includes("get") && args.includes("text")) {
          return { stdout: "Dashboard Header", stderr: "" };
        }
        if (args.includes("screenshot")) {
          const outPath = args[args.length - 1]!;
          writeFileSync(outPath, tinyJpeg);
          return { stdout: JSON.stringify({ success: true }), stderr: "" };
        }
        if (args.includes("click") && args.includes("#missing-btn")) {
          throw new Error("Element #missing-btn not found");
        }
        return { stdout: "OK", stderr: "" };
      },
    });

    const lease = await bridge.acquireTabLease({
      profileId: "ergo-prof",
      sessionId: "sess-ergo",
      initialUrl: "https://app.example.com/dashboard",
    });

    // 1. Aliases (goto, getUrl, getText), page.assert(), page.screenshot() keyframes, and finalObserve='screenshot'
    const okRes = await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "script",
      script: `
        await page.goto("https://app.example.com/dashboard");
        const u = await page.getUrl();
        const heading = await page.getText("h1");
        page.assert(u.includes("/dashboard"), "must be on dashboard");
        await page.assert({ text: "Dashboard" }, "expected dashboard text");
        const kf1 = await page.screenshot({ label: "after-nav", quality: 70 });
        const kf2 = await page.screenshot({ label: "detail", crop: { x: 0, y: 0, width: 400, height: 300 } });
        log("captured", kf1.index, kf2.index);
        return { u, heading, kf1, kf2 };
      `,
      finalObserve: "screenshot",
    });

    expect(okRes.ok).toBe(true);
    expect(okRes.logs).toEqual(["captured 0 1"]);
    expect(okRes.keyframes).toHaveLength(2);
    expect(okRes.keyframes?.[0]?.label).toBe("after-nav");
    expect(okRes.keyframes?.[1]?.label).toBe("detail");
    expect(okRes.screenshot?.mimeType).toBe("image/jpeg");
    expect(okRes.screenshot?.byteSize).toBe(tinyJpeg.byteLength);
    // Script never receives raw base64 in kf1/kf2 return value
    expect(JSON.stringify(okRes.result)).not.toContain(tinyJpeg.toString("base64"));

    // 2. Proxy throws actionable method list on unknown page.* typo (returned as structured partial failure)
    const typoRes = await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "script",
      script: `
        log("before-typo");
        await page.getUrl();
        await page.clickButton("#go");
      `,
      finalObserve: "none",
    });
    expect(typoRes.ok).toBe(false);
    expect(typoRes.error).toContain('Unknown page method "page.clickButton"');
    expect(typoRes.error).toContain("Available methods:");
    expect(typoRes.error).toContain("click");
    expect(typoRes.logs).toEqual(["before-typo"]);
    expect(typoRes.stateSummary?.opsExecuted).toBe(1);
    expect(typoRes.output).toContain("https://app.example.com/dashboard");

    // 3. Partial failure on page.assert(false) / missing element preserves logs + opsExecuted + recovery observation
    const assertFailRes = await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "script",
      script: `
        log("step-1-ok");
        await page.getUrl();
        await page.screenshot({ label: "before-fail" });
        page.assert(false, "expected non-empty table");
      `,
      finalObserve: "none",
    });
    expect(assertFailRes.ok).toBe(false);
    expect(assertFailRes.error).toContain("Assertion failed: expected non-empty table");
    expect(assertFailRes.logs).toEqual(["step-1-ok"]);
    expect(assertFailRes.keyframes).toHaveLength(1);
    expect(assertFailRes.stateSummary?.opsExecuted).toBe(2);
    expect(assertFailRes.output).toContain("https://app.example.com/dashboard");

    // 4. Cap at 3 keyframes per script
    const capRes = await bridge.executeAction({
      leaseId: lease.leaseId,
      action: "script",
      script: `
        await page.screenshot({ label: "k1" });
        await page.screenshot({ label: "k2" });
        await page.screenshot({ label: "k3" });
        await page.screenshot({ label: "k4" });
      `,
      finalObserve: "none",
    });
    expect(capRes.ok).toBe(false);
    expect(capRes.error).toContain("BROWSER_SCRIPT_SCREENSHOT_LIMIT");
    expect(capRes.keyframes).toHaveLength(3);
  });
});
