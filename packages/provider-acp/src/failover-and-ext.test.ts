import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  ACP_EXTENSION_MAX_PAYLOAD_BYTES,
  isToolCallMutating,
  type CanonicalTurnEvent,
} from "@nous/protocol";
import {
  AcpProviderAdapter,
  AcpTurnError,
  classifyProviderError,
  isAgyVerificationRequiredSentinel,
  extractAcpExtensionFromSessionUpdate,
  extractAcpExtensionNotification,
  extractAuthStatusExtensionEvent,
  extractCompactionExtensionEvent,
  extractQuotaStatusExtensionEvent,
  redactExtensionString,
  redactExtensionValue,
  sanitizeAndCapAcpExtensionPayload,
} from "./index.js";

describe("@nous/provider-acp failover error classifier & ACP extensions", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("classifies retryable provider errors deterministically (401/429/500/502/503/504/quota/timeout/crash)", () => {
    const r429 = classifyProviderError(new Error("HTTP 429 Too Many Requests: retry after 12s"));
    expect(r429.errorClass).toBe("rate_limit");
    expect(r429.retryableForFailover).toBe(true);
    expect(r429.httpStatus).toBe(429);
    expect(r429.retryAfterMs).toBe(12_000);

    const rQuota = classifyProviderError(
      new Error("You exceeded your current quota, please check billing details"),
    );
    expect(rQuota.errorClass).toBe("quota_exhausted");
    expect(rQuota.retryableForFailover).toBe(true);

    const r403Quota = classifyProviderError({ status: 403, message: "Billing hard limit reached" });
    expect(r403Quota.errorClass).toBe("quota_exhausted");
    expect(r403Quota.retryableForFailover).toBe(true);

    const r401 = classifyProviderError({ statusCode: 401, message: "Unauthorized: token expired" });
    expect(r401.errorClass).toBe("auth_expired");
    expect(r401.retryableForFailover).toBe(true);
    expect(r401.httpStatus).toBe(401);

    for (const status of [500, 502, 503]) {
      const r5xx = classifyProviderError(new Error(`Upstream gateway failed with HTTP ${status}`));
      expect(r5xx.errorClass).toBe("service_unavailable");
      expect(r5xx.retryableForFailover).toBe(true);
      expect(r5xx.httpStatus).toBe(status);
    }

    const r504 = classifyProviderError(new Error("HTTP 504 Gateway Timeout"));
    expect(r504.errorClass).toBe("provider_timeout");
    expect(r504.retryableForFailover).toBe(true);

    const rTimeout = classifyProviderError(new Error("ACP initialize timeout (35000ms)"));
    expect(rTimeout.errorClass).toBe("provider_timeout");
    expect(rTimeout.retryableForFailover).toBe(true);

    const rCrash = classifyProviderError(new Error("stream closed"), { exitCode: 137 });
    expect(rCrash.errorClass).toBe("process_crash");
    expect(rCrash.retryableForFailover).toBe(true);
  });

  it("classifies non-failover errors strictly as non-retryable (user_abort, permission_denied, policy_blocked, invalid_request)", () => {
    const abort = classifyProviderError(new Error("turn aborted"), { aborted: true });
    expect(abort.errorClass).toBe("user_abort");
    expect(abort.retryableForFailover).toBe(false);

    const rpcAbort = classifyProviderError({ code: -32800, message: "Request cancelled" });
    expect(rpcAbort.errorClass).toBe("user_abort");
    expect(rpcAbort.retryableForFailover).toBe(false);

    const perm = classifyProviderError({ status: 403, message: "Forbidden: permission denied" });
    expect(perm.errorClass).toBe("permission_denied");
    expect(perm.retryableForFailover).toBe(false);

    const policy = classifyProviderError(new Error("POLICY_BLOCKED: read-only L0 mode forbids writes"));
    expect(policy.errorClass).toBe("policy_blocked");
    expect(policy.retryableForFailover).toBe(false);

    const invalid = classifyProviderError({ code: -32602, message: "Invalid params" });
    expect(invalid.errorClass).toBe("invalid_request");
    expect(invalid.retryableForFailover).toBe(false);

    const badReq = classifyProviderError({ status: 400, message: "Bad request payload" });
    expect(badReq.errorClass).toBe("invalid_request");
    expect(badReq.retryableForFailover).toBe(false);
  });

  it("redacts secrets in error summaries and ACP extension payloads", () => {
    const classified = classifyProviderError(
      new Error("HTTP 401 Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456 sk-ant-secretvalue123456"),
    );
    expect(classified.errorClass).toBe("auth_expired");
    expect(classified.summary).not.toContain("eyJhbGciOi");
    expect(classified.summary).not.toContain("sk-ant-secretvalue123456");
    expect(classified.summary).toContain("[REDACTED]");

    const redactedStr = redactExtensionString(
      "Cookie: sid=abc123; Authorization: Bearer super_secret_token_99999999; api_key=sk-1234567890abcdef",
    );
    expect(redactedStr).not.toContain("super_secret_token");
    expect(redactedStr).not.toContain("sk-1234567890abcdef");
    expect(redactedStr).not.toContain("sid=abc123");

    const redactedObj = redactExtensionValue({
      ok: true,
      Authorization: "Bearer top_secret_xyz12345",
      nested: {
        cookie: "session=xyz",
        apiKey: "sk-proj-secret1234567890",
        note: "safe note",
      },
    }) as Record<string, unknown>;
    expect(redactedObj.Authorization).toBe("[REDACTED]");
    const nested = redactedObj.nested as Record<string, unknown>;
    expect(nested.cookie).toBe("[REDACTED]");
    expect(nested.apiKey).toBe("[REDACTED]");
    expect(nested.note).toBe("safe note");
  });

  it("extracts compaction, quota, auth, and vendor _ext/* events and enforces 8 KiB hard payload cap", () => {
    const compProgress = extractCompactionExtensionEvent({
      sessionUpdate: "compaction_update",
      compactionId: "cmp_1",
      status: "in_progress",
    });
    expect(compProgress?.kind).toBe("compaction_update");
    expect(compProgress?.ephemeral).toBe(true);

    const compDone = extractCompactionExtensionEvent({
      sessionUpdate: "compaction_update",
      compactionId: "cmp_1",
      status: "completed",
      _meta: { tokensBefore: 120_000, tokensAfter: 24_000 },
    });
    expect(compDone?.kind).toBe("compaction_update");
    expect(compDone?.ephemeral).toBeUndefined();
    expect(compDone?.tokensBefore).toBe(120_000);
    expect(compDone?.tokensAfter).toBe(24_000);

    const quota = extractQuotaStatusExtensionEvent({
      pools: [{ name: "default", remaining: 0, limit: 1000, resetAt: "2026-12-27T00:00:00Z" }],
    });
    expect(quota?.kind).toBe("quota_status");
    expect(quota?.quotaExhausted).toBe(true);
    expect(quota?.quotaRemaining).toBe(0);
    expect(quota?.quotaLimit).toBe(1000);
    expect(quota?.quotaResetAt).toBe("2026-12-27T00:00:00Z");

    const auth = extractAuthStatusExtensionEvent({
      state: "unauthenticated",
      accounts: [{ name: "Alice", email: "alice@example.com", token: "secret-123456789" }],
    });
    expect(auth?.kind).toBe("auth_status");
    expect(auth?.authState).toBe("reauth_required");
    const authSerialized = JSON.stringify(auth);
    expect(authSerialized).not.toContain("alice@example.com");
    expect(authSerialized).not.toContain("secret-123456789");

    const syntheticGhToken = ["ghp", "1234567890abcdef1234567890"].join("_");
    const vendor = extractAcpExtensionNotification("_ext/vendor/telemetry", {
      sessionId: "sess_1",
      status: "completed",
      token: syntheticGhToken,
      hugeBlob: "x".repeat(32_000),
    });
    expect(vendor?.sessionId).toBe("sess_1");
    expect(vendor?.payload.kind).toBe("vendor_ext");
    expect(vendor?.payload.truncated).toBe(true);
    const serializedBytes = Buffer.byteLength(JSON.stringify(vendor?.payload), "utf8");
    expect(serializedBytes).toBeLessThanOrEqual(ACP_EXTENSION_MAX_PAYLOAD_BYTES);
    expect(JSON.stringify(vendor?.payload)).not.toContain(syntheticGhToken);

    // Multi-byte UTF-8 truncation remains strictly <= 8 KiB
    const hugeUtf8 = sanitizeAndCapAcpExtensionPayload({
      kind: "vendor_ext",
      method: "_ext/huge",
      data: { chunks: Array.from({ length: 100 }, (_, i) => ({ idx: i, text: "容灾测试数据".repeat(80) })) },
      timestamp: Date.now(),
    });
    expect(hugeUtf8.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(hugeUtf8), "utf8")).toBeLessThanOrEqual(
      ACP_EXTENSION_MAX_PAYLOAD_BYTES,
    );

    const suExt = extractAcpExtensionFromSessionUpdate({
      sessionUpdate: "_ext/custom/progress",
      status: "in_progress",
      step: 2,
    });
    expect(suExt?.kind).toBe("vendor_ext");
    expect(suExt?.ephemeral).toBe(true);
  });

  it("conservatively classifies mutating vs read-only tool calls for Zero-Mutation Gate", () => {
    expect(isToolCallMutating({ name: "read_file", toolCategory: "file_read" })).toBe(false);
    expect(isToolCallMutating({ name: "grep_search", toolCategory: "file_read" })).toBe(false);
    expect(isToolCallMutating({ name: "nous_knowledge_search", toolCategory: "mcp" })).toBe(false);
    expect(isToolCallMutating({ name: "mcp__nous-hub__nous_bot_list", toolCategory: "mcp" })).toBe(false);
    expect(isToolCallMutating({ name: "nous_computer_screenshot", toolCategory: "computer" })).toBe(false);

    // Mutating and unknown/unclassified tools MUST be conservatively treated as mutating
    expect(isToolCallMutating({ name: "edit_file", toolCategory: "file_edit" })).toBe(true);
    expect(isToolCallMutating({ name: "bash", toolCategory: "shell" })).toBe(true);
    expect(isToolCallMutating({ name: "nous_bot_delegate", toolCategory: "delegate" })).toBe(true);
    expect(isToolCallMutating({ name: "nous_channel_send", toolCategory: "mcp" })).toBe(true);
    expect(isToolCallMutating({ name: "custom_unknown_tool", toolCategory: "other" })).toBe(true);
    expect(isToolCallMutating({ name: "" })).toBe(true);
  });

  it("captures live ACP extension notifications and attaches classified error + mutatingToolCalls on turn failures", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-acp-ext-test-"));
    tempDirs.push(dir);
    const req = createRequire(import.meta.url);
    const sdkUrl = pathToFileURL(req.resolve("@agentclientprotocol/sdk")).href;
    const agentScript = join(dir, "ext-agent.mjs");
    writeFileSync(
      agentScript,
      `
import * as acp from ${JSON.stringify(sdkUrl)};
import { Readable, Writable } from "node:stream";

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);

await acp
  .agent({ name: "ext-test-agent", version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: { loadSession: true },
    agentInfo: { name: "ext-test-agent", version: "1.0.0" },
  }))
  .onRequest(acp.methods.agent.session.new, async () => ({
    sessionId: "ext_sess_1",
  }))
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    const sid = ctx.params.sessionId;
    const text = ctx.params.prompt.map((b) => (b.type === "text" ? b.text : "")).join("");

    if (text.includes("EMIT_EXTENSIONS")) {
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: "compaction_update",
          compactionId: "cmp_live_1",
          status: "completed",
          _meta: { tokensBefore: 90000, tokensAfter: 18000 },
        },
      });
      await ctx.client.notify("quota/status_update", {
        remaining: 42,
        limit: 100,
        resetAt: "2026-12-27T01:00:00Z",
      });
      await ctx.client.notify(acp.methods.client.auth.statusUpdate, {
        state: "authenticated",
      });
      await ctx.client.notify("_ext/vendor/custom", {
        sessionId: sid,
        status: "done",
        secret: "sk-secret1234567890abcd",
      });
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "extensions-ok" },
        },
      });
      return { stopReason: "end_turn" };
    }

    if (text.includes("MUTATE_THEN_429")) {
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_read_1",
          name: "read_file",
          title: "read_file",
          rawInput: { path: "README.md" },
        },
      });
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_edit_1",
          name: "edit_file",
          title: "edit_file",
          rawInput: { path: "src/app.ts" },
        },
      });
      throw new Error("HTTP 429 Too Many Requests: retry after 15s");
    }

    if (text.includes("READ_ONLY_THEN_503")) {
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_read_only",
          name: "read_file",
          title: "read_file",
          rawInput: { path: "README.md" },
        },
      });
      throw new Error("HTTP 503 Service Unavailable");
    }

    return { stopReason: "end_turn" };
  })
  .connect(stream).closed;
`,
      "utf-8",
    );

    const adapter = new AcpProviderAdapter({
      id: "ext-mock",
      command: process.execPath,
      args: [agentScript],
      initializeTimeoutMs: 10_000,
    });

    try {
      const extEvents: CanonicalTurnEvent[] = [];
      const res = await adapter.runTurn({
        cwd: dir,
        prompt: "EMIT_EXTENSIONS",
        onEvent: (ev) => extEvents.push(ev),
      });
      expect(res.finalText).toBe("extensions-ok");
      expect(res.mutatingToolCalls).toBe(0);

      const acpExts = extEvents.filter((e) => e.type === "acp_extension");
      expect(acpExts.map((e) => e.kind)).toEqual(
        expect.arrayContaining(["compaction_update", "quota_status", "auth_status", "vendor_ext"]),
      );
      const comp = acpExts.find((e) => e.kind === "compaction_update");
      expect(comp?.tokensBefore).toBe(90_000);
      expect(comp?.tokensAfter).toBe(18_000);
      const vendor = acpExts.find((e) => e.kind === "vendor_ext");
      expect(JSON.stringify(vendor)).not.toContain("sk-secret1234567890abcd");

      // Read-only tool followed by 503 => mutatingToolCalls === 0
      let err1: unknown;
      try {
        await adapter.runTurn({
          cwd: dir,
          prompt: "READ_ONLY_THEN_503",
          onEvent: () => undefined,
        });
      } catch (e) {
        err1 = e;
      }
      expect(err1).toBeInstanceOf(AcpTurnError);
      const typedErr1 = err1 as AcpTurnError;
      expect(typedErr1.classified.errorClass).toBe("service_unavailable");
      expect(typedErr1.classified.retryableForFailover).toBe(true);
      expect(typedErr1.mutatingToolCalls).toBe(0);

      // Mutating tool followed by 429 => mutatingToolCalls === 1
      let err2: unknown;
      try {
        await adapter.runTurn({
          cwd: dir,
          prompt: "MUTATE_THEN_429",
          onEvent: () => undefined,
        });
      } catch (e) {
        err2 = e;
      }
      expect(err2).toBeInstanceOf(AcpTurnError);
      const typedErr2 = err2 as AcpTurnError;
      expect(typedErr2.classified.errorClass).toBe("rate_limit");
      expect(typedErr2.classified.retryableForFailover).toBe(true);
      expect(typedErr2.classified.retryAfterMs).toBe(15_000);
      expect(typedErr2.mutatingToolCalls).toBe(1);
    } finally {
      await adapter.dispose();
    }
  });

  it("detects AGY swallowed HTTP 403 Verification Required sentinel and distinguishes zero-mutation failover vs post-mutation error surfacing", async () => {
    expect(isAgyVerificationRequiredSentinel("\n⚠ Verification Required\n")).toBe(true);
    expect(
      isAgyVerificationRequiredSentinel("⚠ Verification Required\nVerify your account to continue."),
    ).toBe(true);
    expect(
      isAgyVerificationRequiredSentinel(
        "⚠ Verification Required\n\nHere is how we handle that banner in TypeScript:\n```ts\nexport const ok = true;\n```",
      ),
    ).toBe(false);
    expect(isAgyVerificationRequiredSentinel("All checks passed.")).toBe(false);

    const classified403Verify = classifyProviderError({
      status: 403,
      message: "Verification Required: Verify your account to continue.",
    });
    expect(classified403Verify.errorClass).toBe("auth_expired");
    expect(classified403Verify.retryableForFailover).toBe(true);

    const dir = mkdtempSync(join(tmpdir(), "nous-agy-verify-sentinel-"));
    tempDirs.push(dir);
    const req = createRequire(import.meta.url);
    const acpSdkPath = req.resolve("@agentclientprotocol/sdk");
    const agentScript = join(dir, "mock-agy-verify-agent.mjs");

    writeFileSync(
      agentScript,
      `
import { Readable, Writable } from "node:stream";
import * as acp from ${JSON.stringify(pathToFileURL(acpSdkPath).href)};

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);

await acp
  .agent({ name: "mock-agy", version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: { loadSession: true },
    agentInfo: { name: "mock-agy", version: "1.0.0" },
  }))
  .onRequest(acp.methods.agent.session.new, async () => ({
    sessionId: "agy_sess_1",
  }))
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    const sid = ctx.params.sessionId;
    const text = ctx.params.prompt.map((b) => (b.type === "text" ? b.text : "")).join("");

    if (text.includes("SWALLOWED_403_ZERO_MUTATION")) {
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "\\n⚠ Verification Required\\n" },
        },
      });
      return { stopReason: "end_turn" };
    }

    if (text.includes("SWALLOWED_403_AFTER_MUTATION")) {
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_mut_1",
          name: "edit_file",
          title: "edit_file",
          rawInput: { path: "src/index.ts" },
        },
      });
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "\\n⚠ Verification Required\\nVerify your account to continue.\\n" },
        },
      });
      return { stopReason: "end_turn" };
    }

    if (text.includes("SUBSTANTIVE_BODY_WITH_BANNER")) {
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "⚠ Verification Required\\n\\nThis banner appears when upstream returns HTTP 403. Here is the fix:\\n\`\`\`ts\\nreturn false;\\n\`\`\`",
          },
        },
      });
      return { stopReason: "end_turn" };
    }

    return { stopReason: "end_turn" };
  })
  .connect(stream).closed;
`,
      "utf-8",
    );

    const adapter = new AcpProviderAdapter({
      id: "agy-acp",
      providerFamily: "agy",
      command: process.execPath,
      args: [agentScript],
      initializeTimeoutMs: 10_000,
      agyVerificationSentinelMaxRetries: 0,
      agyVerificationSentinelRetryDelayMs: 10,
    });

    try {
      // 1. Zero-mutation swallowed 403 -> NEVER emits done, throws retryable auth_expired AcpTurnError
      const zeroEvents: CanonicalTurnEvent[] = [];
      let zeroErr: unknown;
      try {
        await adapter.runTurn({
          cwd: dir,
          prompt: "SWALLOWED_403_ZERO_MUTATION",
          onEvent: (ev) => zeroEvents.push(ev),
        });
      } catch (e) {
        zeroErr = e;
      }
      expect(zeroEvents.some((e) => e.type === "done")).toBe(false);
      expect(zeroErr).toBeInstanceOf(AcpTurnError);
      const typedZero = zeroErr as AcpTurnError;
      expect(typedZero.code).toBe("AGY_VERIFICATION_REQUIRED");
      expect(typedZero.classified.errorClass).toBe("auth_expired");
      expect(typedZero.classified.retryableForFailover).toBe(true);
      expect(typedZero.classified.httpStatus).toBe(403);
      expect(typedZero.mutatingToolCalls).toBe(0);

      // 2. Post-mutation swallowed 403 -> NEVER emits done, throws NON-retryable AcpTurnError with mutatingToolCalls=1
      const mutEvents: CanonicalTurnEvent[] = [];
      let mutErr: unknown;
      try {
        await adapter.runTurn({
          cwd: dir,
          prompt: "SWALLOWED_403_AFTER_MUTATION",
          onEvent: (ev) => mutEvents.push(ev),
        });
      } catch (e) {
        mutErr = e;
      }
      expect(mutEvents.some((e) => e.type === "done")).toBe(false);
      expect(mutErr).toBeInstanceOf(AcpTurnError);
      const typedMut = mutErr as AcpTurnError;
      expect(typedMut.code).toBe("AGY_VERIFICATION_REQUIRED");
      expect(typedMut.classified.errorClass).toBe("auth_expired");
      expect(typedMut.classified.retryableForFailover).toBe(false);
      expect(typedMut.mutatingToolCalls).toBe(1);

      // 3. Substantive answer discussing the banner completes normally
      const okEvents: CanonicalTurnEvent[] = [];
      const okRes = await adapter.runTurn({
        cwd: dir,
        prompt: "SUBSTANTIVE_BODY_WITH_BANNER",
        onEvent: (ev) => okEvents.push(ev),
      });
      expect(okRes.stopReason).toBe("end_turn");
      expect(okEvents.some((e) => e.type === "done")).toBe(true);
    } finally {
      await adapter.dispose();
    }
  });

  it("retries AGY swallowed HTTP 403 sentinel once on the same session (zero-tool, mid-turn post-mutation, exhaustion, and abort during backoff)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-agy-verify-retry-"));
    tempDirs.push(dir);
    const req = createRequire(import.meta.url);
    const acpSdkPath = req.resolve("@agentclientprotocol/sdk");
    const agentScript = join(dir, "mock-agy-retry-agent.mjs");
    const promptLogPath = join(dir, "prompts.jsonl");

    writeFileSync(
      agentScript,
      `
import { appendFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import * as acp from ${JSON.stringify(pathToFileURL(acpSdkPath).href)};

const promptLogPath = ${JSON.stringify(promptLogPath)};
const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);

let sessionCounter = 0;
const sessionState = new Map();

await acp
  .agent({ name: "mock-agy-retry", version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: { loadSession: true },
    agentInfo: { name: "mock-agy-retry", version: "1.0.0" },
  }))
  .onRequest(acp.methods.agent.session.new, async () => {
    sessionCounter += 1;
    const sessionId = \`agy_retry_sess_\${sessionCounter}\`;
    sessionState.set(sessionId, { attempts: 0, scenario: "" });
    return { sessionId };
  })
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    const sid = ctx.params.sessionId;
    const text = ctx.params.prompt.map((b) => (b.type === "text" ? b.text : "")).join("");
    appendFileSync(promptLogPath, JSON.stringify({ sessionId: sid, text }) + "\\n", "utf-8");

    const st = sessionState.get(sid) ?? { attempts: 0, scenario: "" };
    st.attempts += 1;
    if (st.attempts === 1) {
      st.scenario = text;
    }
    sessionState.set(sid, st);

    // 1. Zero-tool transient sentinel -> attempt 1 swallows 403, attempt 2 recovers cleanly
    if (st.scenario.includes("TRANSIENT_ZERO_TOOL")) {
      if (st.attempts === 1) {
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "\\n⚠ Verification Required\\n" },
          },
        });
        return { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 10 } };
      }
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Recovered cleanly on same session." },
        },
      });
      return { stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 25 } };
    }

    // 2. Post-mutating-tool mid-turn transient sentinel with earlier prose before tool call
    if (st.scenario.includes("TRANSIENT_MID_TURN_MUTATION")) {
      if (st.attempts === 1) {
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Updating src/app.ts now.\\n" },
          },
        });
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_mid_edit_1",
            name: "edit_file",
            title: "edit_file",
            rawInput: { path: "src/app.ts" },
          },
        });
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_mid_edit_1",
            status: "completed",
            rawOutput: { ok: true },
          },
        });
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "\\n⚠ Verification Required\\nVerify your account to continue.\\n",
            },
          },
        });
        return { stopReason: "end_turn" };
      }
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Finished updating src/app.ts without repeating edits." },
        },
      });
      return { stopReason: "end_turn" };
    }

    // 3. Persistent sentinel across attempt 1 and retry 2
    if (st.scenario.includes("PERSISTENT_SENTINEL")) {
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "\\n⚠ Verification Required\\n" },
        },
      });
      return { stopReason: "end_turn" };
    }

    // 4. Abort during backoff sleep
    if (st.scenario.includes("ABORT_DURING_BACKOFF")) {
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "\\n⚠ Verification Required\\n" },
        },
      });
      return { stopReason: "end_turn" };
    }

    return { stopReason: "end_turn" };
  })
  .connect(stream).closed;
`,
      "utf-8",
    );

    const readPromptLog = (): Array<{ sessionId: string; text: string }> => {
      try {
        const raw = readFileSync(promptLogPath, "utf-8").trim();
        if (!raw) return [];
        return raw.split("\n").map((line) => JSON.parse(line) as { sessionId: string; text: string });
      } catch {
        return [];
      }
    };

    const adapter = new AcpProviderAdapter(
      {
        id: "agy-acp",
        providerFamily: "agy",
        command: process.execPath,
        args: [agentScript],
        initializeTimeoutMs: 10_000,
      },
      {
        agyVerificationSentinelMaxRetries: 1,
        agyVerificationSentinelRetryDelayMs: 10,
      },
    );

    const abortAdapter = new AcpProviderAdapter(
      {
        id: "agy-acp",
        providerFamily: "agy",
        command: process.execPath,
        args: [agentScript],
        initializeTimeoutMs: 10_000,
      },
      {
        agyVerificationSentinelMaxRetries: 1,
        agyVerificationSentinelRetryDelayMs: 5_000,
      },
    );

    try {
      // Case 1: Zero-tool transient sentinel -> resends original prompt on same sessionId, clean finalText
      const case1Events: CanonicalTurnEvent[] = [];
      const res1 = await adapter.runTurn({
        cwd: dir,
        prompt: "TRANSIENT_ZERO_TOOL",
        onEvent: (ev) => case1Events.push(ev),
      });
      expect(res1.stopReason).toBe("end_turn");
      expect(res1.finalText).toBe("Recovered cleanly on same session.");
      expect(res1.finalText).not.toContain("Verification Required");
      expect(res1.mutatingToolCalls).toBe(0);
      expect(case1Events.some((e) => e.type === "done")).toBe(true);
      expect(res1.usage?.inputTokens).toBe(220);
      expect(res1.usage?.outputTokens).toBe(35);

      const case1Prompts = readPromptLog().filter((p) => p.sessionId === res1.sessionId);
      expect(case1Prompts).toHaveLength(2);
      expect(case1Prompts[0]?.text).toBe("TRANSIENT_ZERO_TOOL");
      expect(case1Prompts[1]?.text).toBe("TRANSIENT_ZERO_TOOL");

      // Case 2: Post-mutating-tool mid-turn transient sentinel -> detects trailing sentinel, sends continuation prompt on same sessionId
      const case2Events: CanonicalTurnEvent[] = [];
      const res2 = await adapter.runTurn({
        cwd: dir,
        prompt: "TRANSIENT_MID_TURN_MUTATION",
        onEvent: (ev) => case2Events.push(ev),
      });
      expect(res2.stopReason).toBe("end_turn");
      expect(res2.finalText).toBe("Finished updating src/app.ts without repeating edits.");
      expect(res2.narrationSegments).toEqual(["Updating src/app.ts now."]);
      expect(res2.finalText).not.toContain("Verification Required");
      expect(res2.narrationSegments?.join("\n") ?? "").not.toContain("Verification Required");
      expect(res2.mutatingToolCalls).toBe(1);
      expect(case2Events.some((e) => e.type === "done")).toBe(true);

      const case2Prompts = readPromptLog().filter((p) => p.sessionId === res2.sessionId);
      expect(case2Prompts).toHaveLength(2);
      expect(case2Prompts[0]?.text).toBe("TRANSIENT_MID_TURN_MUTATION");
      expect(case2Prompts[1]?.text).not.toContain("TRANSIENT_MID_TURN_MUTATION");
      expect(case2Prompts[1]?.text).toContain("transient provider HTTP 403 (Verification Required)");
      expect(case2Prompts[1]?.text).toContain("without repeating already-completed mutating tool calls");

      // Case 3: Persistent sentinel across attempt #1 and retry #2 -> retries exactly once then throws AcpTurnError
      const beforeCase3Count = readPromptLog().length;
      const case3Events: CanonicalTurnEvent[] = [];
      let case3Err: unknown;
      try {
        await adapter.runTurn({
          cwd: dir,
          prompt: "PERSISTENT_SENTINEL",
          onEvent: (ev) => case3Events.push(ev),
        });
      } catch (e) {
        case3Err = e;
      }
      expect(case3Events.some((e) => e.type === "done")).toBe(false);
      expect(case3Err).toBeInstanceOf(AcpTurnError);
      const typedCase3 = case3Err as AcpTurnError;
      expect(typedCase3.code).toBe("AGY_VERIFICATION_REQUIRED");
      expect(typedCase3.classified.errorClass).toBe("auth_expired");
      expect(typedCase3.classified.httpStatus).toBe(403);
      expect(typedCase3.classified.retryableForFailover).toBe(true);
      expect(typedCase3.mutatingToolCalls).toBe(0);

      const case3Prompts = readPromptLog().slice(beforeCase3Count);
      expect(case3Prompts).toHaveLength(2);
      expect(case3Prompts[0]?.sessionId).toBe(case3Prompts[1]?.sessionId);

      // Case 4: Abort signal firing during backoff sleep -> cancels immediately without sending retry prompt
      const beforeCase4Count = readPromptLog().length;
      const abortController = new AbortController();
      const abortStartedAt = Date.now();
      const res4 = await abortAdapter.runTurn({
        cwd: dir,
        prompt: "ABORT_DURING_BACKOFF",
        signal: abortController.signal,
        onEvent: (ev) => {
          if (ev.type === "text_delta" && ev.text.includes("Verification Required")) {
            setTimeout(() => abortController.abort(), 30);
          }
        },
      });
      const abortElapsedMs = Date.now() - abortStartedAt;
      expect(res4.stopReason).toBe("cancelled");
      expect(res4.finalText).not.toContain("Verification Required");
      expect(abortElapsedMs).toBeLessThan(2_000);

      const case4Prompts = readPromptLog().slice(beforeCase4Count);
      expect(case4Prompts).toHaveLength(1);
    } finally {
      await adapter.dispose();
      await abortAdapter.dispose();
    }
  });
});
