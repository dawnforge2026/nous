import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertNoSecrets,
  KnowledgeGuardError,
  KnowledgeRegistry,
  MemoryStore,
  redactSecrets,
  redactUnknownPayload,
} from "./index.js";

describe("@nous/knowledge P0 #2 & #7: Secret redaction patterns & shared per-repo Git FIFO mutex", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("redacts and rejects extcb_*, nous_hk_*, nous_dev_*, nous_enroll_*, and camelCase JSON secret keys", () => {
    const tokens = [
      "extcb_0123456789abcdef0123456789abcdef",
      "nous_hk_0123456789abcdef0123456789abcdef",
      "nous_dev_0123456789abcdef0123456789abcdef",
      "nous_enroll_0123456789abcdef0123456789abcdef",
    ];
    for (const tok of tokens) {
      expect(() => assertNoSecrets(`leaked ${tok}`)).toThrow(KnowledgeGuardError);
      expect(redactSecrets(`leaked ${tok}`)).toBe("leaked [REDACTED_SECRET]");
    }

    const camelJson = JSON.stringify({
      callbackToken: "opaque_cb_secret_987654321",
      accessToken: "opaque_acc_secret_987654321",
      authToken: "opaque_auth_secret_987654321",
      apiToken: "opaque_api_secret_987654321",
      bearerToken: "opaque_bearer_secret_987654321",
      webhookToken: "opaque_wh_secret_987654321",
      signingSecret: "opaque_sign_secret_987654321",
      safeField: "visible-value",
    });
    expect(() => assertNoSecrets(camelJson)).toThrow(KnowledgeGuardError);
    const redactedText = redactSecrets(camelJson);
    expect(redactedText).not.toContain("opaque_cb_secret_987654321");
    expect(redactedText).not.toContain("opaque_sign_secret_987654321");
    expect(redactedText).toContain("visible-value");

    const redactedObj = redactUnknownPayload({
      callbackToken: "raw_secret_val_123456",
      signingSecret: "raw_signing_val_123456",
      tokenCount: 42,
      safeName: "ok",
    }) as Record<string, unknown>;
    expect(redactedObj.callbackToken).toBe("[REDACTED_SECRET]");
    expect(redactedObj.signingSecret).toBe("[REDACTED_SECRET]");
    expect(redactedObj.tokenCount).toBe(42);
    expect(redactedObj.safeName).toBe("ok");
  });

  it("serializes concurrent MemoryStore and KnowledgeRegistry writes on the same repo without .git/index.lock collisions or quota TOCTOU", async () => {
    const dir = join(tmpdir(), `nous-git-mutex-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    mkdirSync(dir, { recursive: true });
    dirs.push(dir);

    const registry = new KnowledgeRegistry(dir);
    await registry.init();
    const memory = new MemoryStore(dir, {
      quotas: { global: 3, project: 5, bot: 5, pitfallPerScope: 3 },
    });

    // Fire 5 parallel memory upserts (quota=3) + 2 parallel knowledge file writes simultaneously
    const writes = [
      ...Array.from({ length: 5 }, (_, i) =>
        memory.upsertCard({
          scope: "global",
          category: "preference",
          key: `card-${i}`,
          summary: `Card summary ${i}`,
          content: `Body for card ${i}`,
        }),
      ),
      registry.writeKnowledgeFile("global/skills/alpha/SKILL.md", "---\nname: alpha\ndescription: Alpha skill\n---\n\nAlpha body\n", {
        confirmGlobal: true,
      }),
      registry.writeKnowledgeFile("global/skills/beta/SKILL.md", "---\nname: beta\ndescription: Beta skill\n---\n\nBeta body\n", {
        confirmGlobal: true,
      }),
    ];

    const settled = await Promise.allSettled(writes);
    const memSettled = settled.slice(0, 5);
    const kbSettled = settled.slice(5);

    // Exactly 3 memory cards succeed and 2 fail cleanly with MEMORY_QUOTA_EXCEEDED (ZERO index.lock failures!)
    expect(memSettled.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    const rejected = memSettled.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(rejected).toHaveLength(2);
    for (const rej of rejected) {
      expect(rej.reason).toBeInstanceOf(KnowledgeGuardError);
      expect((rej.reason as KnowledgeGuardError).code).toBe("MEMORY_QUOTA_EXCEEDED");
    }

    // Both knowledge writes succeed cleanly alongside the concurrent memory commits
    expect(kbSettled.every((r) => r.status === "fulfilled")).toBe(true);
    expect(memory.listCards({ scope: "global" })).toHaveLength(3);
  });
});
