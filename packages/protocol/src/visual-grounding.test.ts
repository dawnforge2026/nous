import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  isBlockedMetadataVisualGroundingHost,
  isLoopbackVisualGroundingHost,
  sanitizeVisualGroundingConfig,
  validateVisualGroundingBaseUrl,
  VISUAL_GROUNDING_DEFAULT_AUTO_TRIGGER_MAX_A11Y_NODES,
  VISUAL_GROUNDING_DEFAULT_MAX_MICRO_USD,
  VISUAL_GROUNDING_DEFAULT_TIMEOUT_MS,
  VISUAL_GROUNDING_ERROR_HTTP_STATUS,
  VisualGroundingConfigSchema,
  VisualGroundingErrorCodeSchema,
  VisualGroundingRequestSchema,
  VisualGroundingResponseSchema,
  VisualGroundingResultSchema,
} from "./index.js";

const currentDir = dirname(fileURLToPath(import.meta.url));

describe("Visual Grounding Protocol Contracts", () => {
  it("keeps visual-grounding.ts 100% pure Zod with zero node:* imports", () => {
    const src = readFileSync(resolve(currentDir, "visual-grounding.ts"), "utf8");
    expect(src).not.toMatch(/from\s+["']node:/);
    expect(src).not.toMatch(/require\(["']node:/);
  });

  it("applies safe opt-in defaults on VisualGroundingConfigSchema", () => {
    const parsed = VisualGroundingConfigSchema.parse({});
    expect(parsed).toMatchObject({
      enabled: false,
      provider: "openai_compat",
      allowLoopback: true,
      preferLocalOcr: true,
      enableTwoStageCropZoom: true,
      timeoutMs: VISUAL_GROUNDING_DEFAULT_TIMEOUT_MS,
      maxMicroUsdPerCall: VISUAL_GROUNDING_DEFAULT_MAX_MICRO_USD,
      autoTriggerMaxA11yNodes: VISUAL_GROUNDING_DEFAULT_AUTO_TRIGGER_MAX_A11Y_NODES,
    });
  });

  it("validates baseUrl with SSRF metadata blocking and optional loopback allow", () => {
    expect(isLoopbackVisualGroundingHost("127.0.0.1")).toBe(true);
    expect(isLoopbackVisualGroundingHost("localhost")).toBe(true);
    expect(isLoopbackVisualGroundingHost("[::1]")).toBe(true);
    expect(isLoopbackVisualGroundingHost("10.0.0.1")).toBe(false);

    expect(isBlockedMetadataVisualGroundingHost("169.254.169.254")).toBe(true);
    expect(isBlockedMetadataVisualGroundingHost("100.100.100.200")).toBe(true);
    expect(isBlockedMetadataVisualGroundingHost("metadata.google.internal")).toBe(true);
    expect(isBlockedMetadataVisualGroundingHost("0.0.0.0")).toBe(true);

    // Loopback allowed by default (local Ollama / vLLM)
    expect(validateVisualGroundingBaseUrl("http://127.0.0.1:11434/v1/")).toEqual({
      ok: true,
      normalizedUrl: "http://127.0.0.1:11434/v1",
      isLoopback: true,
    });
    // Loopback rejected when allowLoopback=false
    expect(
      validateVisualGroundingBaseUrl("http://127.0.0.1:11434/v1", { allowLoopback: false }).ok,
    ).toBe(false);

    // Cloud metadata, non-http, and embedded credentials always rejected
    expect(validateVisualGroundingBaseUrl("http://169.254.169.254/latest/meta-data").ok).toBe(
      false,
    );
    expect(validateVisualGroundingBaseUrl("http://user:pass@example.com/v1").ok).toBe(false);
    expect(validateVisualGroundingBaseUrl("file:///etc/passwd").ok).toBe(false);

    expect(
      VisualGroundingConfigSchema.safeParse({
        enabled: true,
        baseUrl: "http://169.254.169.254/v1",
      }).success,
    ).toBe(false);
  });

  it("enforces env-var-only apiKeyEnvVar and rejects raw secrets", () => {
    expect(
      VisualGroundingConfigSchema.safeParse({
        enabled: true,
        baseUrl: "http://127.0.0.1:8000/v1",
        model: "Holo1.5-7B",
        apiKeyEnvVar: "NOUS_VISUAL_VLM_API_KEY",
      }).success,
    ).toBe(true);

    // Raw API keys with dashes/lowercase/spaces must fail validation
    expect(
      VisualGroundingConfigSchema.safeParse({
        enabled: true,
        apiKeyEnvVar: "sk-live-secret-1234567890",
      }).success,
    ).toBe(false);
    expect(
      VisualGroundingConfigSchema.safeParse({
        enabled: true,
        apiKeyEnvVar: "Bearer secret",
      }).success,
    ).toBe(false);
  });

  it("rejects arbitrary filesystem paths in VisualGroundingRequestSchema.artifactId", () => {
    expect(
      VisualGroundingRequestSchema.safeParse({
        artifactId: "art_0123456789abcdef",
        query: "Red Submit button",
      }).success,
    ).toBe(true);

    for (const badPath of ["/etc/passwd", "../secret.png", "C:\\temp\\a.png", "foo/bar.png"]) {
      expect(
        VisualGroundingRequestSchema.safeParse({
          artifactId: badPath,
          query: "Submit",
        }).success,
      ).toBe(false);
    }

    // Rejects out-of-bounds cropHint
    expect(
      VisualGroundingRequestSchema.safeParse({
        artifactId: "art_abc",
        query: "Submit",
        cropHint: { x: 0.8, y: 0.1, width: 0.5, height: 0.2 },
      }).success,
    ).toBe(false);
  });

  it("requires untrustedVisualHint: true on results and maps all error codes to HTTP status", () => {
    expect(Object.keys(VISUAL_GROUNDING_ERROR_HTTP_STATUS).sort()).toEqual(
      [...VisualGroundingErrorCodeSchema.options].sort(),
    );

    const okResult = VisualGroundingResultSchema.parse({
      ok: true,
      backend: "local_ocr",
      pointLogical: { x: 201, y: 437 },
      pointNorm: { x: 0.5, y: 0.5 },
      confidence: 0.94,
      matchedText: "Submit",
      durationMs: 48,
      estimatedMicroUsd: 0,
      untrustedVisualHint: true,
    });
    expect(okResult.untrustedVisualHint).toBe(true);

    // untrustedVisualHint: false MUST fail schema validation
    expect(
      VisualGroundingResultSchema.safeParse({
        ...okResult,
        untrustedVisualHint: false,
      }).success,
    ).toBe(false);

    const errResult = VisualGroundingResponseSchema.parse({
      ok: false,
      errorCode: "VISUAL_GROUNDING_DISABLED",
      error: "Visual grounding is disabled",
      durationMs: 1,
      estimatedMicroUsd: 0,
      untrustedVisualHint: true,
    });
    expect(errResult.ok).toBe(false);

    const sanitized = sanitizeVisualGroundingConfig(
      VisualGroundingConfigSchema.parse({
        enabled: true,
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "UI-TARS-1.5-7B",
        apiKeyEnvVar: "VLM_API_KEY",
      }),
      true,
      { darwinVision: false, tesseract: true, tesseractLangs: ["chi_sim", "eng"] },
    );
    expect(sanitized.hasBaseUrl).toBe(true);
    expect(sanitized.hasApiKey).toBe(true);
    expect(sanitized.apiKeyEnvVar).toBe("VLM_API_KEY");
    expect(sanitized.localOcrCapabilities).toEqual({
      darwinVision: false,
      tesseract: true,
      tesseractLangs: ["chi_sim", "eng"],
    });
    expect(JSON.stringify(sanitized)).not.toContain("127.0.0.1");
  });
});
