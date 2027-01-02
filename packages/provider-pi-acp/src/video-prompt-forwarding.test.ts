import { describe, expect, it } from "vitest";
import type * as acp from "@agentclientprotocol/sdk";
import { extractPromptInput } from "./server.js";

describe("provider-pi-acp prompt forwarding for materialized artifacts & video keyframes", () => {
  it("forwards all extracted video keyframe image blocks and localPath manifest text intact while redacting signed resource_link tokens", () => {
    const frame1Base64 = Buffer.from("jpeg-frame-1-bytes").toString("base64");
    const frame2Base64 = Buffer.from("jpeg-frame-2-bytes").toString("base64");
    const frame3Base64 = Buffer.from("jpeg-frame-3-bytes").toString("base64");

    const blocks: acp.ContentBlock[] = [
      { type: "text", text: "Please explain the crash shown in this screen recording." },
      {
        type: "text",
        text: [
          "[Attached Video Keyframes]",
          "- filename: crash-repro.mp4",
          "- localPath: /cache/artifacts/sess_1/art_1-crash-repro.mp4",
          "- keyframes (3 extracted, chronological):",
          "  - Frame 1 @ 00:00.0",
          "  - Frame 2 @ 00:02.4",
          "  - Frame 3 @ 00:05.9",
        ].join("\n"),
      },
      { type: "image", data: frame1Base64, mimeType: "image/jpeg" },
      { type: "image", data: frame2Base64, mimeType: "image/jpeg" },
      { type: "image", data: frame3Base64, mimeType: "image/jpeg" },
      {
        type: "resource_link",
        uri: "http://127.0.0.1:8791/api/v1/artifacts/art_1?token=signed_secret_token_abc123&dl=1",
        name: "crash-repro.mp4",
        mimeType: "video/mp4",
      },
    ];

    const extracted = extractPromptInput(blocks);

    expect(extracted.images).toEqual([
      { type: "image", data: frame1Base64, mimeType: "image/jpeg" },
      { type: "image", data: frame2Base64, mimeType: "image/jpeg" },
      { type: "image", data: frame3Base64, mimeType: "image/jpeg" },
    ]);
    expect(extracted.text).toContain("Please explain the crash shown in this screen recording.");
    expect(extracted.text).toContain("/cache/artifacts/sess_1/art_1-crash-repro.mp4");
    expect(extracted.text).toContain("Frame 1 @ 00:00.0");
    expect(extracted.text).toContain("Frame 2 @ 00:02.4");
    expect(extracted.text).toContain("Frame 3 @ 00:05.9");
    expect(extracted.text).toContain("token=REDACTED");
    expect(extracted.text).not.toContain("signed_secret_token_abc123");
  });
});
