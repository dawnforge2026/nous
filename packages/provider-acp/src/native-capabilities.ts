import type * as acp from "@agentclientprotocol/sdk";
import {
  classifyNativeSlashCommand,
  classifyProviderModeSemantic,
  detectBlockedNativeSlashPrompt,
  getBuiltinProviderNativeCapabilitiesFallback,
  isPermissionShadowedModeSemantic,
  isWriteCapableModeId,
  type EffortLevel,
  type ProviderCapabilityModelOption,
  type ProviderExtraConfigOption,
  type ProviderExtraConfigOptionItem,
  type ProviderMode,
  type ProviderNativeCapabilitiesSnapshot,
  type ProviderNativeCapabilitiesSource,
  type ProviderSlashCommand,
  type SessionNativeGoalState,
} from "@nous/protocol";

export {
  classifyNativeSlashCommand,
  classifyProviderModeSemantic,
  detectBlockedNativeSlashPrompt,
  getBuiltinProviderNativeCapabilitiesFallback,
  isPermissionShadowedModeSemantic,
  isWriteCapableModeId,
};

function asRecord(v: unknown): Record<string, unknown> | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  return v as Record<string, unknown>;
}

function readString(obj: Record<string, unknown> | null, keys: readonly string[]): string | undefined {
  if (!obj) return undefined;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim().length > 0) {
      return v.trim();
    }
  }
  return undefined;
}

function readNonNegNumber(obj: Record<string, unknown> | null, keys: readonly string[]): number | undefined {
  if (!obj) return undefined;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
      return v;
    }
  }
  return undefined;
}

/**
 * Extracts and classifies ACP `availableCommands` payloads (from `available_commands_update`
 * notifications or `session/new|resume|load` responses) into the 4-tier Nous command list.
 */
export function extractAvailableCommandsFromAcp(rawCommands: unknown): ProviderSlashCommand[] {
  if (!Array.isArray(rawCommands)) return [];
  const out: ProviderSlashCommand[] = [];
  const seen = new Set<string>();

  for (const item of rawCommands) {
    const rec = asRecord(item);
    if (!rec) continue;
    const rawName = readString(rec, ["name"]);
    if (!rawName) continue;
    const description = typeof rec.description === "string" ? rec.description.trim() : "";
    const inputObj = asRecord(rec.input);
    const inputHint =
      readString(inputObj, ["hint", "placeholder", "description"]) ??
      readString(rec, ["inputHint", "input_hint"]) ??
      null;

    const classified = classifyNativeSlashCommand({
      name: rawName,
      description,
      inputHint,
    });
    const dedupKey = classified.name.toLowerCase();
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push(classified);
  }

  return out;
}

function flattenSelectOptionItems(rawOptions: unknown): ProviderExtraConfigOptionItem[] {
  if (!Array.isArray(rawOptions)) return [];
  const flat: ProviderExtraConfigOptionItem[] = [];
  const seen = new Set<string>();
  const pushItem = (rec: Record<string, unknown>) => {
    if (typeof rec.value !== "string") return;
    if (seen.has(rec.value)) return;
    seen.add(rec.value);
    flat.push({
      value: rec.value,
      name: typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : rec.value,
      description:
        typeof rec.description === "string" && rec.description.trim()
          ? rec.description.trim()
          : null,
    });
  };
  for (const entry of rawOptions) {
    const rec = asRecord(entry);
    if (!rec) continue;
    if (typeof rec.value === "string") {
      pushItem(rec);
    } else if (Array.isArray(rec.options)) {
      for (const nested of rec.options) {
        const nestedRec = asRecord(nested);
        if (nestedRec) pushItem(nestedRec);
      }
    }
  }
  return flat;
}

export function isModelConfigOption(opt: acp.SessionConfigOption): boolean {
  const id = String(opt.id ?? "");
  return opt.category === "model" || id === "model" || /(^|[_-])model$/i.test(id);
}

export function isEffortConfigOption(opt: acp.SessionConfigOption): boolean {
  const id = String(opt.id ?? "");
  const name = String(opt.name ?? "");
  return (
    opt.category === "thought_level" ||
    /(effort|reasoning|thought)/i.test(id) ||
    /(effort|reasoning|thought)/i.test(name)
  );
}

export function isPrimaryModeConfigOption(opt: acp.SessionConfigOption): boolean {
  const id = String(opt.id ?? "").toLowerCase();
  return id === "mode" || id === "permission_mode";
}

export function isCollaborationModeConfigOption(opt: acp.SessionConfigOption): boolean {
  return String(opt.id ?? "").toLowerCase() === "collaboration_mode";
}

export function isModeConfigOption(opt: acp.SessionConfigOption): boolean {
  const id = String(opt.id ?? "").toLowerCase();
  return (
    opt.category === "mode" ||
    id === "mode" ||
    id === "collaboration_mode" ||
    id === "permission_mode"
  );
}

/**
 * Extracts normalized `ProviderMode[]` and `currentModeId` from either:
 * 1) Explicit ACP `modes` object (`{ availableModes, currentModeId }`), merging any non-duplicate
 *    workflow modes (such as `plan`) advertised in a separate `collaboration_mode` `configOption`, OR
 * 2) A mode-category `SessionConfigOption` (e.g. Codex `collaboration_mode`, Claude `mode`).
 */
export function extractModesFromAcp(input: {
  modes?: unknown;
  configOptions?: readonly acp.SessionConfigOption[] | null;
}): {
  availableModes: ProviderMode[];
  currentModeId: string | null;
  modeConfigOptionId: string | null;
} {
  const modesRec = asRecord(input.modes);
  if (modesRec && Array.isArray(modesRec.availableModes) && modesRec.availableModes.length > 0) {
    const availableModes: ProviderMode[] = [];
    const seen = new Set<string>();
    for (const rawMode of modesRec.availableModes) {
      const m = asRecord(rawMode);
      if (!m) continue;
      const id = readString(m, ["id"]);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const name = readString(m, ["name"]) ?? id;
      const description =
        typeof m.description === "string" && m.description.trim() ? m.description.trim() : null;
      const { semantic, requiresWritePermission } = classifyProviderModeSemantic(id, name);
      availableModes.push({
        id,
        name,
        description,
        semantic,
        requiresWritePermission,
      });
    }
    const currentModeId = readString(modesRec, ["currentModeId", "current_mode_id"]) ?? null;
    const modeConfigOpts = (input.configOptions ?? []).filter(
      (o) => o.type === "select" && isModeConfigOption(o),
    );
    // Preserve orthogonal workflow modes (e.g. Codex `collaboration_mode`: `plan` / `default`)
    // when explicit `modes.availableModes` only advertises permission-tier modes.
    for (const opt of modeConfigOpts) {
      if (opt.type !== "select" || !isCollaborationModeConfigOption(opt)) continue;
      const items = flattenSelectOptionItems(opt.options);
      for (const item of items) {
        if (!item.value || seen.has(item.value)) continue;
        seen.add(item.value);
        const { semantic, requiresWritePermission } = classifyProviderModeSemantic(
          item.value,
          item.name,
        );
        availableModes.push({
          id: item.value,
          name: item.name,
          description: item.description ?? null,
          semantic,
          requiresWritePermission,
        });
      }
    }
    const primaryModeOpt =
      modeConfigOpts.find((o) => isPrimaryModeConfigOption(o)) ?? modeConfigOpts[0];
    return {
      availableModes,
      currentModeId,
      modeConfigOptionId: primaryModeOpt ? String(primaryModeOpt.id) : null,
    };
  }

  if (Array.isArray(input.configOptions)) {
    const modeOpt =
      input.configOptions.find((o) => o.type === "select" && isPrimaryModeConfigOption(o)) ??
      input.configOptions.find((o) => o.type === "select" && isModeConfigOption(o));
    if (modeOpt && modeOpt.type === "select") {
      const items = flattenSelectOptionItems(modeOpt.options);
      const availableModes: ProviderMode[] = items.map((item) => {
        const { semantic, requiresWritePermission } = classifyProviderModeSemantic(
          item.value,
          item.name,
        );
        return {
          id: item.value,
          name: item.name,
          description: item.description ?? null,
          semantic,
          requiresWritePermission,
        };
      });
      const seen = new Set(availableModes.map((m) => m.id));
      for (const opt of input.configOptions) {
        if (opt.type !== "select" || opt === modeOpt || !isCollaborationModeConfigOption(opt)) {
          continue;
        }
        for (const item of flattenSelectOptionItems(opt.options)) {
          if (!item.value || seen.has(item.value)) continue;
          seen.add(item.value);
          const { semantic, requiresWritePermission } = classifyProviderModeSemantic(
            item.value,
            item.name,
          );
          availableModes.push({
            id: item.value,
            name: item.name,
            description: item.description ?? null,
            semantic,
            requiresWritePermission,
          });
        }
      }
      const currentModeId =
        typeof modeOpt.currentValue === "string" && modeOpt.currentValue.trim()
          ? modeOpt.currentValue.trim()
          : null;
      return {
        availableModes,
        currentModeId,
        modeConfigOptionId: String(modeOpt.id),
      };
    }
  }

  return {
    availableModes: [],
    currentModeId: null,
    modeConfigOptionId: null,
  };
}

export const CANONICAL_EFFORT_ORDER: readonly EffortLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

const CANONICAL_EFFORT_SET: ReadonlySet<string> = new Set<string>(CANONICAL_EFFORT_ORDER);

/**
 * Normalizes a raw ACP effort/thought-level option value into a valid canonical `EffortLevel`.
 * - Maps `"none"` -> `"off"`.
 * - Drops synthetic sentinel values (e.g. `"default"`, `"auto"`) so `switch-model` never sends an invalid effort.
 */
export function normalizeCanonicalEffortLevel(raw: unknown): EffortLevel | null {
  if (typeof raw !== "string") return null;
  const lower = raw.trim().toLowerCase();
  if (!lower) return null;
  if (lower === "none") return "off";
  if (CANONICAL_EFFORT_SET.has(lower)) {
    return lower as EffortLevel;
  }
  return null;
}

/**
 * Normalizes and deduplicates an array of raw effort values into canonical `EffortLevel[]`,
 * preserving canonical ordering (`off -> minimal -> low -> medium -> high -> xhigh -> max`).
 */
export function normalizeCanonicalEffortList(rawValues: readonly unknown[]): EffortLevel[] {
  const seen = new Set<EffortLevel>();
  for (const item of rawValues) {
    const normalized = normalizeCanonicalEffortLevel(item);
    if (normalized) seen.add(normalized);
  }
  return CANONICAL_EFFORT_ORDER.filter((lvl) => seen.has(lvl));
}

function flattenRawSelectOptionEntries(rawOptions: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(rawOptions)) return [];
  const flat: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  const pushRec = (rec: Record<string, unknown>) => {
    if (typeof rec.value !== "string" || seen.has(rec.value)) return;
    seen.add(rec.value);
    flat.push(rec);
  };
  for (const entry of rawOptions) {
    const rec = asRecord(entry);
    if (!rec) continue;
    if (typeof rec.value === "string") {
      pushRec(rec);
    } else if (Array.isArray(rec.options)) {
      for (const nested of rec.options) {
        const nestedRec = asRecord(nested);
        if (nestedRec) pushRec(nestedRec);
      }
    }
  }
  return flat;
}

function extractOpportunisticAirModelEfforts(
  optionRec: Record<string, unknown>,
): { supportedEfforts?: EffortLevel[]; supportsEffort?: boolean } {
  const meta = asRecord(optionRec._meta);
  const jetbrains = asRecord(meta?.jetbrains);
  const air = asRecord(jetbrains?.air);
  const reasoningEfforts = asRecord(air?.reasoningEfforts);
  if (!reasoningEfforts || !Array.isArray(reasoningEfforts.values)) {
    return {};
  }
  const normalized = normalizeCanonicalEffortList(reasoningEfforts.values);
  return {
    supportedEfforts: normalized,
    supportsEffort: normalized.length > 0,
  };
}

/**
 * Extracts live selectable models from an ACP `model` `SessionConfigOption`,
 * opportunistically reading `_meta.jetbrains.air.reasoningEfforts.values` when already present.
 */
export function extractAvailableModelsFromAcp(
  configOptions: readonly acp.SessionConfigOption[] | null | undefined,
): ProviderCapabilityModelOption[] {
  if (!Array.isArray(configOptions) || configOptions.length === 0) return [];
  const modelOpt = configOptions.find((opt) => opt && opt.type === "select" && isModelConfigOption(opt));
  if (!modelOpt || modelOpt.type !== "select") return [];
  const entries = flattenRawSelectOptionEntries(modelOpt.options);
  const out: ProviderCapabilityModelOption[] = [];
  for (const rec of entries) {
    const id = typeof rec.value === "string" ? rec.value.trim() : "";
    if (!id) continue;
    const label =
      typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : id;
    const description =
      typeof rec.description === "string" && rec.description.trim()
        ? rec.description.trim()
        : undefined;
    const airEfforts = extractOpportunisticAirModelEfforts(rec);
    out.push({
      id,
      label,
      ...(description ? { description } : {}),
      ...(airEfforts.supportedEfforts !== undefined
        ? { supportedEfforts: airEfforts.supportedEfforts }
        : {}),
      ...(airEfforts.supportsEffort !== undefined
        ? { supportsEffort: airEfforts.supportsEffort }
        : {}),
    });
  }
  return out;
}

/**
 * Extracts canonical selectable reasoning/effort levels from an ACP `thought_level` `SessionConfigOption`.
 * - Normalizes `"none"` -> `"off"`.
 * - Filters strictly to valid canonical `EffortLevel` values (dropping sentinels like `"default"`).
 */
export function extractAvailableEffortsFromAcp(
  configOptions: readonly acp.SessionConfigOption[] | null | undefined,
): EffortLevel[] {
  if (!Array.isArray(configOptions) || configOptions.length === 0) return [];
  const effortOpt = configOptions.find(
    (opt) => opt && opt.type === "select" && isEffortConfigOption(opt),
  );
  if (!effortOpt || effortOpt.type !== "select") return [];
  const items = flattenSelectOptionItems(effortOpt.options);
  const out: EffortLevel[] = [];
  const seen = new Set<EffortLevel>();
  for (const item of items) {
    const normalized = normalizeCanonicalEffortLevel(item.value);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

/**
 * Distinguishes between:
 * - `true`: live `configOptions` includes a `thought_level`/effort select option with >=1 valid canonical effort level.
 * - `false`: live `configOptions` arrived (non-empty) and contains NO valid `thought_level`/effort select option.
 * - `undefined`: no live `configOptions` observed yet (unknown).
 */
export function extractSupportsEffortFromAcp(
  configOptions: readonly acp.SessionConfigOption[] | null | undefined,
): boolean | undefined {
  if (!Array.isArray(configOptions) || configOptions.length === 0) return undefined;
  const efforts = extractAvailableEffortsFromAcp(configOptions);
  return efforts.length > 0;
}

/**
 * Extracts non-`model`, non-`thought_level`/effort, non-primary-`mode` select `SessionConfigOption`s
 * (such as `fast`, `ultracode`, and orthogonal `collaboration_mode` when explicit `modes` or a
 * primary `mode`/`permission_mode` option is also present) into canonical `ProviderExtraConfigOption[]`.
 */
export function extractExtraConfigOptionsFromAcp(
  configOptions: readonly acp.SessionConfigOption[] | null | undefined,
  opts?: { hasExplicitModes?: boolean },
): ProviderExtraConfigOption[] {
  if (!Array.isArray(configOptions) || configOptions.length === 0) return [];
  const hasPrimaryModeOption = configOptions.some(
    (opt) => opt && opt.type === "select" && isPrimaryModeConfigOption(opt),
  );
  const preserveCollaborationMode = Boolean(opts?.hasExplicitModes || hasPrimaryModeOption);
  const out: ProviderExtraConfigOption[] = [];
  const seen = new Set<string>();

  for (const opt of configOptions) {
    if (!opt || opt.type !== "select") continue;
    if (isModelConfigOption(opt) || isEffortConfigOption(opt)) {
      continue;
    }
    if (isModeConfigOption(opt)) {
      if (!(preserveCollaborationMode && isCollaborationModeConfigOption(opt))) {
        continue;
      }
    }
    const id = String(opt.id ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = typeof opt.name === "string" && opt.name.trim() ? opt.name.trim() : id;
    const description =
      typeof opt.description === "string" && opt.description.trim() ? opt.description.trim() : null;
    const category =
      typeof opt.category === "string" && opt.category.trim() ? opt.category.trim() : null;
    const currentValue = typeof opt.currentValue === "string" ? opt.currentValue : "";
    const options = flattenSelectOptionItems(opt.options);
    out.push({
      id,
      name,
      description,
      category,
      type: "select",
      currentValue,
      options,
    });
  }

  return out;
}

/**
 * Extracts optional native goal status state if a provider emits goal status updates
 * (e.g. `goal_status_update` or `_ext/goal_status_update`).
 */
export function extractGoalStateFromUpdate(
  raw: unknown,
  now = Date.now(),
): SessionNativeGoalState | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const tag = readString(rec, ["sessionUpdate", "type", "method"]) ?? "";
  if (
    tag !== "goal_status_update" &&
    tag !== "_ext/goal_status_update" &&
    tag !== "goal_update"
  ) {
    return null;
  }
  const goalObj = asRecord(rec.goal) ?? rec;
  const objective = readString(goalObj, ["objective", "goal", "title", "description"]) ?? "";
  const status = readString(goalObj, ["status", "state"]) ?? "running";
  const tokenBudget = readNonNegNumber(goalObj, ["tokenBudget", "token_budget"]);
  const tokensUsed = readNonNegNumber(goalObj, ["tokensUsed", "tokens_used"]);
  const timeUsedSeconds = readNonNegNumber(goalObj, ["timeUsedSeconds", "time_used_seconds"]);

  return {
    objective,
    status,
    ...(tokenBudget !== undefined ? { tokenBudget: Math.trunc(tokenBudget) } : {}),
    ...(tokensUsed !== undefined ? { tokensUsed: Math.trunc(tokensUsed) } : {}),
    ...(timeUsedSeconds !== undefined ? { timeUsedSeconds } : {}),
    updatedAt: now,
  };
}

/**
 * Builds a complete `ProviderNativeCapabilitiesSnapshot` from session-recorded state.
 */
export function buildNativeCapabilitiesSnapshot(params: {
  provider: string;
  source?: ProviderNativeCapabilitiesSource;
  availableCommands?: readonly ProviderSlashCommand[];
  availableModes?: readonly ProviderMode[];
  currentModeId?: string | null;
  extraConfigOptions?: readonly ProviderExtraConfigOption[];
  availableModels?: readonly ProviderCapabilityModelOption[];
  availableEfforts?: readonly string[];
  supportsEffort?: boolean;
  supportsSteer?: boolean;
  goalState?: SessionNativeGoalState | null;
  updatedAt?: number;
}): ProviderNativeCapabilitiesSnapshot {
  const availableCommands = [...(params.availableCommands ?? [])];
  const supportsCompact = availableCommands.some(
    (cmd) =>
      cmd.name.toLowerCase() === "compact" || cmd.semanticTags.includes("compact"),
  );
  const availableModels =
    params.availableModels && params.availableModels.length > 0
      ? [...params.availableModels]
      : undefined;
  const availableEfforts =
    params.availableEfforts && params.availableEfforts.length > 0
      ? [...params.availableEfforts]
      : undefined;
  const supportsEffort =
    params.supportsEffort !== undefined
      ? params.supportsEffort
      : availableEfforts && availableEfforts.length > 0
        ? true
        : undefined;
  return {
    provider: params.provider,
    source: params.source ?? "live",
    availableCommands,
    availableModes: [...(params.availableModes ?? [])],
    currentModeId: params.currentModeId ?? null,
    extraConfigOptions: [...(params.extraConfigOptions ?? [])],
    ...(availableModels ? { availableModels } : {}),
    ...(availableEfforts && supportsEffort !== false ? { availableEfforts } : {}),
    ...(supportsEffort !== undefined ? { supportsEffort } : {}),
    ...(params.supportsSteer !== undefined ? { supportsSteer: params.supportsSteer } : {}),
    supportsCompact,
    ...(params.goalState !== undefined ? { goalState: params.goalState } : {}),
    updatedAt: params.updatedAt ?? Date.now(),
  };
}

/**
 * Two-Block Slash Protection Invariant:
 * Whenever `prompt.trimStart().startsWith("/")`, block 0 MUST remain strictly `prompt.trimStart()`
 * so every ACP server's slash-command detector (`prompt[0].text.trimStart().startsWith("/")`)
 * triggers natively, while any required `<system_instructions>`, `[SYSTEM_CONTEXT_UPDATE]`, or
 * `ephemeralContext` is placed in block 1.
 *
 * For non-slash prompts, preserves existing single-block prepending behavior verbatim.
 */
export function assemblePromptTextBlocks(params: {
  prompt: string;
  systemPrompt?: string;
  systemContextUpdate?: string;
  ephemeralContext?: string;
  injectSystemPrompt: boolean;
  injectSystemContextUpdate: boolean;
}): string[] {
  const systemPrefix =
    params.injectSystemPrompt && params.systemPrompt?.trim()
      ? `<system_instructions>\n${params.systemPrompt.trim()}\n</system_instructions>`
      : params.injectSystemContextUpdate && params.systemContextUpdate?.trim()
        ? `[SYSTEM_CONTEXT_UPDATE]\n${params.systemContextUpdate.trim()}\n[/SYSTEM_CONTEXT_UPDATE]`
        : null;

  const ephemeralPrefix = params.ephemeralContext?.trim() || null;

  const trimmedStart = params.prompt.trimStart();
  if (trimmedStart.startsWith("/")) {
    const blocks: string[] = [trimmedStart];
    const trailingContext = [systemPrefix, ephemeralPrefix].filter(
      (part): part is string => Boolean(part),
    );
    if (trailingContext.length > 0) {
      blocks.push(trailingContext.join("\n\n"));
    }
    return blocks;
  }

  const promptWithEphemeral = ephemeralPrefix
    ? `${ephemeralPrefix}\n\n${params.prompt}`
    : params.prompt;
  const effectivePrompt = systemPrefix
    ? `${systemPrefix}\n\n${promptWithEphemeral}`
    : promptWithEphemeral;
  return [effectivePrompt];
}
