import { describe, expect, it } from "vitest";
import { sanitizeAgentEnv } from "./env-sanitizer.js";

describe("@nous/provider-acp P0 #2: sanitizeAgentEnv filters opts.extraEnv", () => {
  it("strips non-allowlistable Nous credentials and sensitive keys passed via extraEnv while keeping safe and allowlisted provider keys", () => {
    const clean = sanitizeAgentEnv(
      { PATH: "/usr/bin" },
      {
        allowlistKeys: ["NOUS_API_TOKEN", "NOUS_HMAC_SECRET", "OPENAI_API_KEY"],
        extraEnv: {
          NO_BROWSER: "1",
          SAFE_FLAG: "true",
          NOUS_API_TOKEN: "nous_deadbeefdeadbeefdeadbeef",
          NOUS_NODE_ENROLL_TOKEN: "nous_enroll_deadbeefdeadbeef",
          NOUS_HUB_SECRET: "hub-secret-in-extra",
          NOUS_HMAC_SECRET: "hmac-secret-in-extra",
          NOUS_NODE_PRIVATE_KEY_PEM: "dummy-priv-key-fixture",
          GITHUB_TOKEN: "ghp_extra_env_secret_123456",
          FEISHU_APP_SECRET: "feishu-extra-secret",
          TELEGRAM_BOT_TOKEN: "12345678:tg-extra-secret",
          OPENAI_API_KEY: "sk-allowed-provider-key",
        },
      },
    );

    expect(clean.PATH).toBe("/usr/bin");
    expect(clean.NO_BROWSER).toBe("1");
    expect(clean.SAFE_FLAG).toBe("true");
    expect(clean.OPENAI_API_KEY).toBe("sk-allowed-provider-key");

    expect(clean.NOUS_API_TOKEN).toBeUndefined();
    expect(clean.NOUS_NODE_ENROLL_TOKEN).toBeUndefined();
    expect(clean.NOUS_HUB_SECRET).toBeUndefined();
    expect(clean.NOUS_HMAC_SECRET).toBeUndefined();
    expect(clean.NOUS_NODE_PRIVATE_KEY_PEM).toBeUndefined();
    expect(clean.GITHUB_TOKEN).toBeUndefined();
    expect(clean.FEISHU_APP_SECRET).toBeUndefined();
    expect(clean.TELEGRAM_BOT_TOKEN).toBeUndefined();
  });
});
