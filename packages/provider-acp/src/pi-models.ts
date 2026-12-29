import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ProviderModelOption } from "@nous/protocol";

function readPositiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.trunc(value);
}

/**
 * Pure-metadata discovery of configured Pi models from `<agentDir>/models.json`.
 *
 * Security invariant:
 * - Reads ONLY `models.json` (NEVER reads `auth.json` or any credential/session file).
 * - Returns ONLY sanitized `{ id, label, contextWindowTokens? }` objects.
 * - NEVER exposes `baseUrl`, `apiKey`, `headers`, or any other provider configuration field.
 * - Fail-safe: returns `[]` if `agentDir` or `models.json` is missing, unreadable, or malformed.
 */
export function discoverPiModelsFromDir(agentDir: string | null | undefined): ProviderModelOption[] {
  const trimmed = typeof agentDir === "string" ? agentDir.trim() : "";
  if (!trimmed) return [];

  const modelsPath = join(resolve(trimmed), "models.json");
  if (!existsSync(modelsPath)) return [];

  let parsed: unknown;
  try {
    const raw = readFileSync(modelsPath, "utf-8").replace(/^\uFEFF/, "");
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return [];
  }

  const providers = (parsed as { providers?: unknown }).providers;
  if (!providers || typeof providers !== "object" || Array.isArray(providers)) {
    return [];
  }

  const seen = new Set<string>();
  const out: ProviderModelOption[] = [];

  for (const [rawProviderId, rawProviderCfg] of Object.entries(providers as Record<string, unknown>)) {
    const providerId = rawProviderId.trim();
    if (!providerId || !rawProviderCfg || typeof rawProviderCfg !== "object" || Array.isArray(rawProviderCfg)) {
      continue;
    }

    const providerCfg = rawProviderCfg as Record<string, unknown>;
    const rawModels = providerCfg.models;
    if (Array.isArray(rawModels)) {
      for (const item of rawModels) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const m = item as Record<string, unknown>;
        const rawType = typeof m.type === "string" ? m.type.trim().toLowerCase() : "";
        if (rawType && rawType !== "chat") continue;

        const modelId = typeof m.id === "string" ? m.id.trim() : "";
        if (!modelId) continue;

        const qualifiedId = modelId.startsWith(`${providerId}/`)
          ? modelId
          : `${providerId}/${modelId}`;
        if (seen.has(qualifiedId)) continue;
        seen.add(qualifiedId);

        const rawName = typeof m.name === "string" ? m.name.trim() : "";
        const label = rawName
          ? rawName.toLowerCase().includes(providerId.toLowerCase())
            ? rawName
            : `${rawName} (${providerId})`
          : qualifiedId;
        const contextWindowTokens = readPositiveInt(m.contextWindow);
        const reasoningExplicitFalse = m.reasoning === false;
        const reasoningExplicitTrue = m.reasoning === true;

        out.push({
          id: qualifiedId,
          label,
          ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
          ...(reasoningExplicitFalse
            ? { supportsEffort: false, supportedEfforts: [] }
            : reasoningExplicitTrue
              ? { supportsEffort: true }
              : {}),
        });
      }
    }

    const rawOverrides = providerCfg.modelOverrides;
    if (rawOverrides && typeof rawOverrides === "object" && !Array.isArray(rawOverrides)) {
      for (const [rawModelId, rawOverride] of Object.entries(rawOverrides as Record<string, unknown>)) {
        const modelId = rawModelId.trim();
        if (!modelId) continue;
        const qualifiedId = modelId.startsWith(`${providerId}/`)
          ? modelId
          : `${providerId}/${modelId}`;
        if (seen.has(qualifiedId)) continue;
        seen.add(qualifiedId);

        const ov =
          rawOverride && typeof rawOverride === "object" && !Array.isArray(rawOverride)
            ? (rawOverride as Record<string, unknown>)
            : {};
        const rawName = typeof ov.name === "string" ? ov.name.trim() : "";
        const label = rawName
          ? rawName.toLowerCase().includes(providerId.toLowerCase())
            ? rawName
            : `${rawName} (${providerId})`
          : qualifiedId;
        const contextWindowTokens = readPositiveInt(ov.contextWindow);
        const reasoningExplicitFalse = ov.reasoning === false;
        const reasoningExplicitTrue = ov.reasoning === true;

        out.push({
          id: qualifiedId,
          label,
          ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
          ...(reasoningExplicitFalse
            ? { supportsEffort: false, supportedEfforts: [] }
            : reasoningExplicitTrue
              ? { supportsEffort: true }
              : {}),
        });
      }
    }
  }

  return out;
}
