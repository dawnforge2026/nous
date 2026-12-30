import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  bufferToFloat32,
  computeBilingualTokenSimilarity,
  computeHybridRrfScore,
  cosineSimilarity,
  createKnowledgeEmbeddingClient,
  expandQueryWithAliases,
  float32ToBuffer,
  MemoryStore,
  parseMemoryCardMarkdown,
  serializeMemoryCardMarkdown,
} from "./index.js";

describe("Knowledge & Memory OS v2 — Phase 2 (@nous/knowledge)", () => {
  const tempDirs: string[] = [];

  function makeDir(prefix = "nous-know-p2-"): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("round-trips Cognitive Memory v2 frontmatter (decision, confidence, entities, evidence, supersedes) and corroborates without body churn", async () => {
    const root = makeDir();
    const store = new MemoryStore(root);

    const serialized = serializeMemoryCardMarkdown({
      key: "hybrid-rrf-k60",
      category: "decision",
      summary: "Use RRF k=60 for hybrid search fusion",
      updatedAt: "2026-12-30",
      verifiedAt: "2026-12-30",
      confidence: 0.8,
      entities: ["Hybrid-Search", "RRF", "sqlite-fts5"],
      evidence: [{ session: "sess_a", date: "2026-12-29", turn: 2 }],
      supersedes: ["env/old-bm25-only"],
      content: "RRF avoids cross-retriever score calibration drift.",
    });

    const parsed = parseMemoryCardMarkdown(serialized.markdown);
    expect(parsed.category).toBe("decision");
    expect(parsed.confidence).toBe(0.8);
    expect(parsed.entities).toEqual(["hybrid-search", "rrf", "sqlite-fts5"]);
    expect(parsed.evidence).toEqual([{ session: "sess_a", date: "2026-12-29", turn: 2 }]);
    expect(parsed.supersedes).toEqual(["env/old-bm25-only"]);

    // Upsert + corroborate on disk
    const up = await store.upsertCard({
      scope: "global",
      category: "decision",
      key: "hybrid-rrf-k60",
      summary: "Use RRF k=60 for hybrid search fusion",
      content: "RRF avoids cross-retriever score calibration drift.",
      confidence: 0.8,
      entities: ["hybrid-search", "rrf"],
      evidence: [{ session: "sess_a", date: "2026-12-29", turn: 2 }],
      supersedes: ["env/old-bm25-only"],
    });
    expect(up.card.confidence).toBe(0.8);

    const cor1 = await store.corroborateCard({
      scope: "global",
      category: "decision",
      key: "hybrid-rrf-k60",
      sessionId: "sess_b",
      turnIndex: 4,
      date: "2026-12-30",
    });
    expect(cor1.changed).toBe(true);
    expect(cor1.previousConfidence).toBe(0.8);
    expect(cor1.confidence).toBe(0.85);
    expect(cor1.card.content).toBe("RRF avoids cross-retriever score calibration drift.");
    expect(cor1.card.evidence).toEqual([
      { session: "sess_a", date: "2026-12-29", turn: 2 },
      { session: "sess_b", date: "2026-12-30", turn: 4 },
    ]);

    // Corroborating the exact same session/date/turn again is a zero-churn no-op!
    const cor2 = await store.corroborateCard({
      scope: "global",
      category: "decision",
      key: "hybrid-rrf-k60",
      sessionId: "sess_b",
      turnIndex: 4,
      date: "2026-12-30",
    });
    expect(cor2.changed).toBe(false);
    expect(cor2.confidence).toBe(0.85);
    expect(cor2.commitOid).toBe(cor1.commitOid);
  });

  it("expands bilingual & custom aliases, computes token similarity, and fuses RRF scores accurately", () => {
    const exp = expandQueryWithAliases("鉴权失败", [["aurora", "postgres-prod", "主库"]]);
    expect(exp.aliasTerms).toContain("auth");
    expect(exp.aliasTerms).toContain("oauth");

    const customExp = expandQueryWithAliases("主库超时", [["aurora", "postgres-prod", "主库"]]);
    expect(customExp.aliasTerms).toContain("aurora");
    expect(customExp.aliasTerms).toContain("postgres-prod");

    const simNear = computeBilingualTokenSimilarity(
      "Always run pnpm build before vitest in this monorepo",
      "Always run pnpm build before vitest in this monorepo.",
    );
    expect(simNear).toBeGreaterThanOrEqual(0.95);

    const simDiff = computeBilingualTokenSimilarity(
      "Use SQLite WAL mode for local persistence",
      "Configure Playwright headless browser streaming acks",
    );
    expect(simDiff).toBeLessThan(0.2);

    const sBoth = computeHybridRrfScore({ id: "a", lexicalRank: 1, vectorRank: 1, entityRank: 1 });
    const sLexOnly = computeHybridRrfScore({ id: "b", lexicalRank: 1 });
    expect(sBoth).toBeGreaterThan(sLexOnly);
  });

  it("supports pluggable embedding client (none, openai_compat with tokenFile + redaction, ollama) and degrades cleanly on HTTP 500 or timeout", async () => {
    const dir = makeDir("nous-emb-");
    const tokenFile = join(dir, "emb-token.txt");
    writeFileSync(tokenFile, "sk-test-secret-embedding-key-999999999999\n", "utf-8");

    // 1. provider: "none" is a zero-network no-op
    const noneClient = createKnowledgeEmbeddingClient({ provider: "none" });
    expect(noneClient.isEnabled()).toBe(false);
    expect(await noneClient.embedQuery("hello")).toBeNull();

    // 2. openai_compat redacts secrets from inputs and passes Bearer token from tokenFile
    let capturedAuth = "";
    let capturedBody = "";
    const okClient = createKnowledgeEmbeddingClient(
      {
        provider: "openai_compat",
        baseUrl: "http://127.0.0.1:9999/v1",
        model: "text-embedding-3-small",
        tokenFile,
      },
      {
        fetchImpl: async (_url, init) => {
          const headers = (init?.headers ?? {}) as Record<string, string>;
          capturedAuth = headers.authorization ?? "";
          capturedBody = String(init?.body ?? "");
          return new Response(
            JSON.stringify({
              data: [{ index: 0, embedding: [0.6, 0.8, 0.0] }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      },
    );
    expect(okClient.isEnabled()).toBe(true);
    const fakeGhPat = ["ghp", "1234567890abcdef1234567890abcdef123456"].join("_");
    const vec = await okClient.embedQuery(`API token ${fakeGhPat} should be redacted`);
    expect(vec).not.toBeNull();
    expect(capturedAuth).toBe("Bearer sk-test-secret-embedding-key-999999999999");
    expect(capturedBody).not.toContain(fakeGhPat);

    // Float32 buffer round-trip + cosine similarity
    const roundTripped = bufferToFloat32(float32ToBuffer(vec!));
    expect(cosineSimilarity(vec!, roundTripped)).toBeCloseTo(1.0, 5);

    // 3. HTTP 500 degrades silently to null
    const errClient = createKnowledgeEmbeddingClient(
      { provider: "openai_compat", baseUrl: "http://127.0.0.1:9999", model: "m" },
      {
        fetchImpl: async () => new Response("Internal error", { status: 500 }),
      },
    );
    expect(await errClient.embedQuery("anything")).toBeNull();

    // 4. Timeout degrades silently to null
    const timeoutClient = createKnowledgeEmbeddingClient(
      { provider: "openai_compat", baseUrl: "http://127.0.0.1:9999", model: "m", timeoutMs: 100 },
      {
        fetchImpl: async (_u, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          }),
      },
    );
    expect(await timeoutClient.embedQuery("anything", { timeoutMs: 50 })).toBeNull();
  });
});
