import { describe, expect, it } from "vitest";
import {
  BrowserChallengeInfoSchema,
  BrowserEscalateModeParamsSchema,
  BrowserEscalateModeResultSchema,
  BrowserFocusWindowParamsSchema,
  BrowserFocusWindowResultSchema,
  BrowserInputModeSchema,
  BrowserLaunchModeSchema,
  BrowserLeaseRequestSchema,
  BrowserProfileSummarySchema,
  BrowserStateSummarySchema,
  BrowserTabLeaseSchema,
  BrowserTakeoverHandoffKindSchema,
  BrowserTakeoverRecordSchema,
  BrowserTakeoverRequestInputSchema,
  RpcMethodSchemas,
} from "./index.js";

describe("Browser launch modes, challenge info, and native-window takeover schemas", () => {
  it("validates launchMode, inputMode, handoffKind, and challengeInfo schemas", () => {
    expect(BrowserLaunchModeSchema.parse("headless")).toBe("headless");
    expect(BrowserLaunchModeSchema.parse("headed")).toBe("headed");
    expect(BrowserLaunchModeSchema.parse("attach")).toBe("attach");
    expect(() => BrowserLaunchModeSchema.parse("remote")).toThrow();

    expect(BrowserInputModeSchema.parse("instant")).toBe("instant");
    expect(BrowserInputModeSchema.parse("smooth")).toBe("smooth");
    expect(BrowserInputModeSchema.parse("human")).toBe("human");

    expect(BrowserTakeoverHandoffKindSchema.parse("canvas_stream")).toBe("canvas_stream");
    expect(BrowserTakeoverHandoffKindSchema.parse("native_window")).toBe("native_window");

    const challenge = BrowserChallengeInfoSchema.parse({
      detected: true,
      kind: "cloudflare_turnstile",
      url: "https://example.com/?__cf_chl_rt_tk=abc",
      title: "Just a moment...",
      reason: "Cloudflare managed challenge detected",
      recommendedLaunchMode: "headed",
      recommendedHandoffKind: "native_window",
    });
    expect(challenge.detected).toBe(true);
    expect(challenge.kind).toBe("cloudflare_turnstile");
  });

  it("extends BrowserLeaseRequestSchema, BrowserTabLeaseSchema, and BrowserStateSummarySchema backwards-compatibly", () => {
    const legacyReq = BrowserLeaseRequestSchema.parse({
      profileId: "default",
      sessionId: "sess_1",
    });
    expect(legacyReq.launchMode).toBeUndefined();
    expect(legacyReq.inputMode).toBeUndefined();
    expect(legacyReq.autoEscalateHeaded).toBeUndefined();
    expect(legacyReq.cdpUrl).toBeUndefined();

    const extendedReq = BrowserLeaseRequestSchema.parse({
      profileId: "work",
      sessionId: "sess_2",
      initialUrl: "https://example.com/",
      launchMode: "attach",
      inputMode: "human",
      autoEscalateHeaded: true,
      cdpUrl: "ws://127.0.0.1:9222/devtools/browser/123",
    });
    expect(extendedReq.launchMode).toBe("attach");
    expect(extendedReq.inputMode).toBe("human");
    expect(extendedReq.autoEscalateHeaded).toBe(true);
    expect(extendedReq.cdpUrl).toBe("ws://127.0.0.1:9222/devtools/browser/123");

    const lease = BrowserTabLeaseSchema.parse({
      leaseId: "lease_1",
      profileId: "work",
      sessionId: "sess_2",
      tabIndex: 0,
      createdAt: Date.now(),
      launchMode: "headed",
      inputMode: "human",
      challenge: {
        detected: true,
        kind: "captcha",
        recommendedLaunchMode: "headed",
        recommendedHandoffKind: "native_window",
      },
    });
    expect(lease.launchMode).toBe("headed");
    expect(lease.challenge?.kind).toBe("captcha");

    const summary = BrowserStateSummarySchema.parse({
      currentUrl: "https://example.com/",
      launchMode: "headed",
      inputMode: "smooth",
      challenge: { detected: true, kind: "waf_block" },
    });
    expect(summary.launchMode).toBe("headed");
    expect(summary.challenge?.kind).toBe("waf_block");
  });

  it("extends takeover and profile summary schemas and registers escalate_mode/focus_window RPCs", () => {
    const reqInput = BrowserTakeoverRequestInputSchema.parse({
      profileId: "default",
      reason: "Complete verification",
      handoffKind: "native_window",
      launchMode: "headed",
      autoResumeOnClear: true,
    });
    expect(reqInput.handoffKind).toBe("native_window");
    expect(reqInput.autoResumeOnClear).toBe(true);

    const record = BrowserTakeoverRecordSchema.parse({
      id: "btk_1",
      sessionId: "sess_1",
      nodeId: "node_1",
      profileId: "default",
      origin: "bot_request",
      status: "waiting_human",
      reason: "Verify",
      requestedGeneration: 1,
      createdAt: 1000,
      updatedAt: 1000,
      handoffKind: "native_window",
      launchMode: "headed",
      autoResumeOnClear: true,
    });
    expect(record.handoffKind).toBe("native_window");
    expect(record.launchMode).toBe("headed");

    const profile = BrowserProfileSummarySchema.parse({
      profileId: "default",
      activeLeaseCount: 1,
      streamActive: false,
      launchMode: "headed",
      hasGraphicalDesktop: true,
    });
    expect(profile.launchMode).toBe("headed");
    expect(profile.hasGraphicalDesktop).toBe(true);

    const escParams = BrowserEscalateModeParamsSchema.parse({
      profileId: "default",
      inputMode: "human",
      focusWindow: true,
    });
    expect(escParams.targetMode).toBe("headed");
    expect(RpcMethodSchemas["browser.escalate_mode"].parse({ profileId: "default" }).targetMode).toBe(
      "headed",
    );

    const escResult = BrowserEscalateModeResultSchema.parse({
      profileId: "default",
      launchMode: "headed",
      inputMode: "human",
      escalated: true,
      focused: true,
      leaseIds: ["lease_1"],
    });
    expect(escResult.escalated).toBe(true);

    const focusParams = BrowserFocusWindowParamsSchema.parse({
      profileId: "default",
      leaseId: "lease_1",
    });
    expect(RpcMethodSchemas["browser.focus_window"].parse(focusParams)).toEqual(focusParams);

    const focusResult = BrowserFocusWindowResultSchema.parse({
      profileId: "default",
      leaseId: "lease_1",
      focused: true,
      tabBroughtToFront: true,
      method: "cdp+osascript",
    });
    expect(focusResult.focused).toBe(true);
  });
});
