import { readFileSync } from "node:fs";
import {
  DEFAULT_KNOWLEDGE_EMBEDDING_CONFIG,
  KnowledgeEmbeddingConfigSchema,
  type KnowledgeEmbeddingConfig,
  type KnowledgeEmbeddingProvider,
} from "@nous/protocol";
import { redactSecrets } from "./secret-guard.js";

export interface KnowledgeEmbeddingClient {
  readonly provider: KnowledgeEmbeddingProvider;
  readonly modelId: string;
  isEnabled(): boolean;
  embedTexts(texts: readonly string[], opts?: { timeoutMs?: number }): Promise<Float32Array[] | null>;
  embedQuery(text: string, opts?: { timeoutMs?: number }): Promise<Float32Array | null>;
}

export interface CreateKnowledgeEmbeddingClientOptions {
  fetchImpl?: typeof fetch;
  credentials?: Readonly<Record<string, string>>;
  env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Encodes a Float32Array vector into a compact little-endian Buffer for SQLite BLOB storage.
 */
export function float32ToBuffer(vec: Float32Array): Buffer {
  const buf = Buffer.allocUnsafe(vec.length * 4);
  for (let i = 0; i < vec.length; i += 1) {
    buf.writeFloatLE(vec[i]!, i * 4);
  }
  return buf;
}

/**
 * Decodes a little-endian BLOB (Buffer or Uint8Array) back into a Float32Array.
 */
export function bufferToFloat32(raw: Buffer | Uint8Array): Float32Array {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  const count = Math.floor(buf.byteLength / 4);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = buf.readFloatLE(i * 4);
  }
  return out;
}

/**
 * Exact cosine similarity between two equal-length Float32Array vectors.
 * Returns 0 for mismatched or zero-norm vectors.
 */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (!Number.isFinite(denom) || denom <= 0) return 0;
  return dot / denom;
}

function parseTokenFileContent(raw: string, preferredKey?: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
  if (lines.length === 0) return null;
  // Support KEY=VALUE .env files as well as raw single-line token files
  if (preferredKey) {
    for (const line of lines) {
      const idx = line.indexOf("=");
      if (idx > 0 && line.slice(0, idx).trim() === preferredKey) {
        const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
        if (val) return val;
      }
    }
  }
  const first = lines[0]!;
  if (first.includes("=")) {
    const idx = first.indexOf("=");
    const val = first.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
    return val || null;
  }
  return first;
}

function resolveBearerTokenInMemory(
  cfg: KnowledgeEmbeddingConfig,
  opts: CreateKnowledgeEmbeddingClientOptions,
): string | null {
  if (cfg.tokenFile?.trim()) {
    try {
      const content = readFileSync(cfg.tokenFile.trim(), "utf-8");
      const token = parseTokenFileContent(content, cfg.apiKeyEnv?.trim());
      if (token) return token;
    } catch {
      // Fall through to apiKeyEnv silently
    }
  }
  const envKey = cfg.apiKeyEnv?.trim();
  if (envKey) {
    const fromCreds = opts.credentials?.[envKey]?.trim();
    if (fromCreds) return fromCreds;
    const envSource = opts.env ?? process.env;
    const fromEnv = envSource[envKey]?.trim();
    if (fromEnv) return fromEnv;
  }
  return null;
}

function resolveOpenAiEmbeddingsUrl(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  if (clean.endsWith("/embeddings")) return clean;
  if (clean.endsWith("/v1")) return `${clean}/embeddings`;
  return `${clean}/v1/embeddings`;
}

function toValidFloat32Vector(raw: unknown): Float32Array | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const vec = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    const num = Number(raw[i]);
    if (!Number.isFinite(num)) return null;
    vec[i] = num;
  }
  return vec;
}

function createNoopEmbeddingClient(): KnowledgeEmbeddingClient {
  return {
    provider: "none",
    modelId: "none",
    isEnabled: () => false,
    embedTexts: async () => null,
    embedQuery: async () => null,
  };
}

/**
 * Pluggable Knowledge Embedding Client (Hybrid Option A):
 * - `provider: "none"`: zero-network no-op returning `null` immediately
 * - `provider: "openai_compat"`: POST `<baseUrl>/v1/embeddings` (or `/embeddings`)
 * - `provider: "ollama"`: POST `<baseUrl>/api/embed` (fallback `/api/embeddings`)
 *
 * Security & Resilience invariants:
 * - Always calls `redactSecrets()` on every text BEFORE sending over HTTP
 * - Credentials resolved strictly in memory from `tokenFile` or `apiKeyEnv` (never logged)
 * - Bounded `timeoutMs` (default 4000ms) with silent non-fatal fallback (`null`) on any error
 */
export function createKnowledgeEmbeddingClient(
  rawConfig?: Partial<KnowledgeEmbeddingConfig> | null,
  opts: CreateKnowledgeEmbeddingClientOptions = {},
): KnowledgeEmbeddingClient {
  const cfg = KnowledgeEmbeddingConfigSchema.parse({
    ...DEFAULT_KNOWLEDGE_EMBEDDING_CONFIG,
    ...(rawConfig ?? {}),
  });

  if (cfg.provider === "none") {
    return createNoopEmbeddingClient();
  }

  const baseUrl = cfg.baseUrl?.trim();
  const model = cfg.model?.trim();
  if (!baseUrl || !model) {
    return createNoopEmbeddingClient();
  }

  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    return createNoopEmbeddingClient();
  }

  const modelId = `${cfg.provider}:${model}${cfg.dimensions ? `:${cfg.dimensions}` : ""}`;

  async function fetchJsonWithTimeout(
    url: string,
    body: Record<string, unknown>,
    headers: Record<string, string>,
    timeoutMs: number,
  ): Promise<{ ok: boolean; status: number; json: unknown } | null> {
    const controller = new AbortController();
    const effectiveTimeout = Math.max(50, Math.min(30_000, Math.trunc(timeoutMs)));
    const timer = setTimeout(() => controller.abort(), effectiveTimeout);
    timer.unref?.();
    try {
      const res = await fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        return { ok: false, status: res.status, json: null };
      }
      const json: unknown = await res.json();
      return { ok: true, status: res.status, json };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function embedOpenAiCompat(
    redactedTexts: readonly string[],
    timeoutMs: number,
  ): Promise<Float32Array[] | null> {
    const url = resolveOpenAiEmbeddingsUrl(baseUrl!);
    const token = resolveBearerTokenInMemory(cfg, opts);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    };
    const body: Record<string, unknown> = {
      model,
      input: redactedTexts,
      ...(cfg.dimensions ? { dimensions: cfg.dimensions } : {}),
    };
    const res = await fetchJsonWithTimeout(url, body, headers, timeoutMs);
    if (!res?.ok || !res.json || typeof res.json !== "object") return null;

    const data = (res.json as { data?: unknown }).data;
    if (!Array.isArray(data) || data.length !== redactedTexts.length) return null;

    // Sort by optional `index` field when present to guarantee positional alignment
    const entries = data.map((item, idx) => {
      const obj = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
      const position = typeof obj.index === "number" && Number.isInteger(obj.index) ? obj.index : idx;
      return { position, embedding: obj.embedding };
    });
    entries.sort((a, b) => a.position - b.position);

    const vectors: Float32Array[] = [];
    for (const entry of entries) {
      const vec = toValidFloat32Vector(entry.embedding);
      if (!vec) return null;
      vectors.push(vec);
    }
    return vectors;
  }

  async function embedOllama(
    redactedTexts: readonly string[],
    timeoutMs: number,
  ): Promise<Float32Array[] | null> {
    const cleanBase = baseUrl!.replace(/\/+$/, "");
    const headers: Record<string, string> = { "content-type": "application/json" };

    // Modern Ollama endpoint: POST /api/embed (supports batch input[])
    const modernRes = await fetchJsonWithTimeout(
      `${cleanBase}/api/embed`,
      { model, input: redactedTexts },
      headers,
      timeoutMs,
    );
    if (modernRes?.ok && modernRes.json && typeof modernRes.json === "object") {
      const embeddings = (modernRes.json as { embeddings?: unknown }).embeddings;
      if (Array.isArray(embeddings) && embeddings.length === redactedTexts.length) {
        const vectors: Float32Array[] = [];
        for (const rawVec of embeddings) {
          const vec = toValidFloat32Vector(rawVec);
          if (!vec) return null;
          vectors.push(vec);
        }
        return vectors;
      }
    }

    // Legacy Ollama fallback: POST /api/embeddings (single prompt per request)
    if (modernRes && modernRes.status === 404) {
      const vectors: Float32Array[] = [];
      const perItemTimeout = Math.max(100, Math.floor(timeoutMs / Math.max(1, redactedTexts.length)));
      for (const prompt of redactedTexts) {
        const legacyRes = await fetchJsonWithTimeout(
          `${cleanBase}/api/embeddings`,
          { model, prompt },
          headers,
          perItemTimeout,
        );
        if (!legacyRes?.ok || !legacyRes.json || typeof legacyRes.json !== "object") {
          return null;
        }
        const vec = toValidFloat32Vector((legacyRes.json as { embedding?: unknown }).embedding);
        if (!vec) return null;
        vectors.push(vec);
      }
      return vectors;
    }

    return null;
  }

  async function embedTexts(
    texts: readonly string[],
    callOpts?: { timeoutMs?: number },
  ): Promise<Float32Array[] | null> {
    if (texts.length === 0) return [];
    const redacted = texts.map((t) => redactSecrets(String(t ?? "")).slice(0, 8000));
    const timeoutMs = callOpts?.timeoutMs ?? cfg.timeoutMs;
    if (cfg.provider === "openai_compat") {
      return embedOpenAiCompat(redacted, timeoutMs);
    }
    if (cfg.provider === "ollama") {
      return embedOllama(redacted, timeoutMs);
    }
    return null;
  }

  return {
    provider: cfg.provider,
    modelId,
    isEnabled: () => true,
    embedTexts,
    async embedQuery(text: string, callOpts?: { timeoutMs?: number }): Promise<Float32Array | null> {
      const res = await embedTexts([text], callOpts);
      return res?.[0] ?? null;
    },
  };
}
