import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AgentSession, ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  PiRoleProfilesSchema,
  type EffortLevel,
  type PiRoleModelRule,
  type PiRoleName,
  type PiRoleProfiles,
} from "@nous/protocol";
import { discoverPiModelsFromDir } from "@nous/provider-acp";

type PiModel = NonNullable<AgentSession["model"]>;

export interface PiModelRef {
  provider: string;
  id: string;
}

export interface ResolvePiRoleModelParams {
  role: PiRoleName;
  modelRuntime: Pick<ModelRuntime, "getModel" | "getAvailableSnapshot" | "getModels">;
  agentDir: string;
  roleProfiles?: PiRoleProfiles;
  siblingModels?: Partial<Record<PiRoleName, PiModelRef | string>>;
  fallbackModel?: PiModel;
}

export interface ResolvedPiRoleModel {
  role: PiRoleName;
  model: PiModel | undefined;
  family: string | undefined;
  effort?: EffortLevel;
  matchedPattern?: string;
  distinctFamilySatisfied: boolean;
  usedFallback: boolean;
}

const MODEL_FAMILY_PATTERNS: ReadonlyArray<{ family: string; re: RegExp }> = [
  { family: "claude", re: /\bclaude\b|claude[-_.\d]/i },
  { family: "gemini", re: /\bgemini\b|gemini[-_.\d]|\bgemma\b|gemma[-_.\d]/i },
  { family: "gpt", re: /\bgpt\b|gpt[-_.\d]|\bchatgpt\b|\bcodex\b|(^|[-_/])o[134]([-_.a-z0-9]*|$)/i },
  { family: "deepseek", re: /\bdeepseek\b|deepseek[-_.\d]/i },
  { family: "kimi", re: /\bkimi\b|kimi[-_.\d]|\bmoonshot\b/i },
  { family: "glm", re: /\bglm\b|glm[-_.\d]|\bchatglm\b|\bzhipu\b/i },
  { family: "qwen", re: /\bqwen\b|qwen[-_.\d]|\bqwq\b/i },
  { family: "llama", re: /\bllama\b|llama[-_.\d]/i },
  { family: "mistral", re: /\bmistral\b|\bmixtral\b|\bcodestral\b|\bdevstral\b|\bpixtral\b/i },
  { family: "grok", re: /\bgrok\b|grok[-_.\d]/i },
  { family: "minimax", re: /\bminimax\b|minimax[-_.\d]|abab\d/i },
  { family: "doubao", re: /\bdoubao\b|\bseed[-_.\d]/i },
  { family: "cohere", re: /\bcommand[-_.\s]?[ar+]/i },
  { family: "perplexity", re: /\bsonar\b/i },
];

/**
 * Infers a normalized model family identifier (e.g. `"gpt"`, `"claude"`, `"gemini"`, `"kimi"`,
 * `"glm"`, `"deepseek"`, `"qwen"`) from `(provider, modelId)` without vendor hardcoding.
 * Works with direct providers (`openai/gpt-5`), aggregators (`openrouter/google/gemini-2.5-pro`),
 * and arbitrary custom proxies in `models.json`.
 */
export function inferModelFamily(provider: string, modelId: string): string {
  const cleanProvider = provider.trim().toLowerCase();
  const cleanModel = modelId.trim().toLowerCase();
  const lastSegment = cleanModel.split("/").filter(Boolean).pop() ?? cleanModel;

  // Match against the model leaf segment first (handles `openrouter/google/gemini-2.5-pro`)
  for (const { family, re } of MODEL_FAMILY_PATTERNS) {
    if (re.test(lastSegment)) {
      return family;
    }
  }

  // Then check full model ID and provider name
  const combined = `${cleanProvider}/${cleanModel}`;
  for (const { family, re } of MODEL_FAMILY_PATTERNS) {
    if (re.test(combined)) {
      return family;
    }
  }

  // Provider-name hints for custom aliases
  if (cleanProvider.includes("anthropic")) return "claude";
  if (cleanProvider.includes("openai")) return "gpt";
  if (cleanProvider.includes("google") || cleanProvider.includes("vertex")) return "gemini";
  if (cleanProvider.includes("moonshot")) return "kimi";
  if (cleanProvider.includes("zhipu") || cleanProvider === "zai") return "glm";

  // Generic deterministic fallback: leading alphabetic prefix of model leaf, else provider
  const prefixMatch = /^([a-z][a-z0-9]{1,23})/.exec(lastSegment);
  if (prefixMatch?.[1]) return prefixMatch[1];
  return cleanProvider || "unknown";
}

/**
 * Case-insensitive glob matcher supporting `*` and `?` against both qualified
 * `<provider>/<modelId>` and bare `<modelId>`.
 */
export function matchesModelGlob(pattern: string, model: PiModelRef): boolean {
  const trimmed = pattern.trim();
  if (!trimmed) return false;
  const escaped = trimmed.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const regexStr = `^${escaped.replace(/\*/g, ".*").replace(/\?/g, ".")}$`;
  const re = new RegExp(regexStr, "i");
  const qualified = `${model.provider}/${model.id}`;
  return re.test(qualified) || re.test(model.id);
}

/**
 * Loads optional `roleProfiles` from `<agentDir>/settings.json` and merges with
 * explicit provider/server overrides (overrides win per role).
 */
export function loadPiRoleProfiles(
  agentDir: string,
  overrides?: PiRoleProfiles,
): PiRoleProfiles {
  let fromSettings: PiRoleProfiles = {};
  const settingsPath = join(resolve(agentDir), "settings.json");
  if (existsSync(settingsPath)) {
    try {
      const raw = readFileSync(settingsPath, "utf-8").replace(/^\uFEFF/, "");
      const parsed = JSON.parse(raw) as { roleProfiles?: unknown };
      if (parsed && typeof parsed === "object" && parsed.roleProfiles !== undefined) {
        const validated = PiRoleProfilesSchema.safeParse(parsed.roleProfiles);
        if (validated.success) {
          fromSettings = validated.data;
        }
      }
    } catch {
      // Ignore malformed settings.json and fall back to overrides/defaults
    }
  }

  if (!overrides) return fromSettings;
  const validatedOverrides = PiRoleProfilesSchema.safeParse(overrides);
  if (!validatedOverrides.success) return fromSettings;

  return {
    ...fromSettings,
    ...validatedOverrides.data,
  };
}

function parseModelRef(ref: PiModelRef | string | undefined): PiModelRef | null {
  if (!ref) return null;
  if (typeof ref !== "string") {
    const provider = ref.provider.trim();
    const id = ref.id.trim();
    return id ? { provider, id } : null;
  }
  const trimmed = ref.trim();
  if (!trimmed) return null;
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx > 0) {
    return {
      provider: trimmed.slice(0, slashIdx),
      id: trimmed.slice(slashIdx + 1),
    };
  }
  return { provider: "", id: trimmed };
}

function collectCandidateModels(
  modelRuntime: Pick<ModelRuntime, "getModel" | "getAvailableSnapshot" | "getModels">,
  agentDir: string,
): PiModel[] {
  const seen = new Set<string>();
  const out: PiModel[] = [];

  const pushModel = (m: PiModel | undefined) => {
    if (!m) return;
    const key = `${m.provider}/${m.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(m);
  };

  // 1. Custom models declared in `<agentDir>/models.json` take highest priority
  for (const discovered of discoverPiModelsFromDir(agentDir)) {
    const slashIdx = discovered.id.indexOf("/");
    if (slashIdx > 0) {
      const provider = discovered.id.slice(0, slashIdx);
      const id = discovered.id.slice(slashIdx + 1);
      pushModel(modelRuntime.getModel(provider, id));
    }
  }

  // 2. Authenticated/available snapshot models from ModelRuntime
  for (const m of modelRuntime.getAvailableSnapshot()) {
    pushModel(m);
  }

  // 3. Full catalog fallback only when no custom/available models exist
  if (out.length === 0) {
    for (const m of modelRuntime.getModels()) {
      pushModel(m);
    }
  }

  return out;
}

/**
 * Declarative heterogeneous model router for logical Pi roles (`coordinator`, `coder`,
 * `research`, `reviewer`, `fast`).
 *
 * - Reads `<agentDir>/settings.json` `roleProfiles` merged with optional overrides.
 * - Matches `prefer` globs against `models.json` custom models and `ModelRuntime` snapshots.
 * - Enforces `distinctFamilyFrom` when multiple model families are available, and gracefully
 *   falls back to the primary/matching model when only a single family is configured.
 */
export function resolvePiRoleModel(params: ResolvePiRoleModelParams): ResolvedPiRoleModel {
  const profiles = loadPiRoleProfiles(params.agentDir, params.roleProfiles);
  const rule: PiRoleModelRule | undefined = profiles[params.role];
  const candidates = collectCandidateModels(params.modelRuntime, params.agentDir);

  let excludedFamily: string | undefined;
  if (rule?.distinctFamilyFrom && params.siblingModels) {
    const siblingRef = parseModelRef(params.siblingModels[rule.distinctFamilyFrom]);
    if (siblingRef) {
      excludedFamily = inferModelFamily(siblingRef.provider, siblingRef.id);
    }
  }

  const preferPatterns = rule?.prefer ?? [];

  // Pass 1: Match `prefer` patterns while strictly enforcing `distinctFamilyFrom`
  for (const pattern of preferPatterns) {
    for (const candidate of candidates) {
      const family = inferModelFamily(candidate.provider, candidate.id);
      if (excludedFamily && family === excludedFamily) continue;
      if (matchesModelGlob(pattern, candidate)) {
        return {
          role: params.role,
          model: candidate,
          family,
          ...(rule?.effort ? { effort: rule.effort } : {}),
          matchedPattern: pattern,
          distinctFamilySatisfied: true,
          usedFallback: false,
        };
      }
    }
  }

  // Pass 2: If distinctFamilyFrom is requested and another family exists in candidates,
  // pick the first distinct-family candidate (even if no `prefer` pattern matched it).
  if (excludedFamily) {
    for (const candidate of candidates) {
      const family = inferModelFamily(candidate.provider, candidate.id);
      if (family !== excludedFamily) {
        return {
          role: params.role,
          model: candidate,
          family,
          ...(rule?.effort ? { effort: rule.effort } : {}),
          distinctFamilySatisfied: true,
          usedFallback: false,
        };
      }
    }
  }

  // Pass 3: Single-family graceful fallback — match `prefer` patterns without family exclusion
  for (const pattern of preferPatterns) {
    for (const candidate of candidates) {
      if (matchesModelGlob(pattern, candidate)) {
        const family = inferModelFamily(candidate.provider, candidate.id);
        return {
          role: params.role,
          model: candidate,
          family,
          ...(rule?.effort ? { effort: rule.effort } : {}),
          matchedPattern: pattern,
          distinctFamilySatisfied: !excludedFamily || family !== excludedFamily,
          usedFallback: Boolean(excludedFamily),
        };
      }
    }
  }

  // Pass 4: Fallback model or first available candidate
  const chosen = params.fallbackModel ?? candidates[0];
  const chosenFamily = chosen ? inferModelFamily(chosen.provider, chosen.id) : undefined;
  return {
    role: params.role,
    model: chosen,
    family: chosenFamily,
    ...(rule?.effort ? { effort: rule.effort } : {}),
    distinctFamilySatisfied: !excludedFamily || (chosenFamily !== undefined && chosenFamily !== excludedFamily),
    usedFallback: true,
  };
}
