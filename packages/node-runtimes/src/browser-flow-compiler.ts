import {
  BROWSER_FLOW_EPHEMERAL_REF_REGEX,
  BrowserFlowSchema,
  type BrowserExtractSpec,
  type BrowserFlow,
  type BrowserFlowCompileParams,
  type BrowserFlowStep,
  type BrowserFlowStepOp,
  type RecipeInputField,
} from "@nous/protocol";

export const MAX_LEASE_TRAJECTORY_ENTRIES = 60;

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i,
  /\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,})\b/,
  /\bnous_(?:enroll_|dev_|hk_)?[a-f0-9]{16,}\b/i,
  /\bsk-(?:ant-[A-Za-z0-9_-]{12,}|[A-Za-z0-9_-]{16,})\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/i,
  /\b(?:Set-)?Cookie\s*:\s*\S+/i,
];

const SENSITIVE_HINT_RE = /\b(?:password|passwd|pwd|passcode|secret|api[_-]?key|token|otp|pin|auth)\b/i;

export function looksLikeSecretString(value: string): boolean {
  if (!value) return false;
  for (const re of SECRET_VALUE_PATTERNS) {
    if (re.test(value)) return true;
  }
  return false;
}

export function sanitizeCandidateLocators(rawLocators: readonly (string | undefined)[]): string[] {
  const out: string[] = [];
  for (const raw of rawLocators) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 512) continue;
    if (trimmed.startsWith("-")) continue;
    const stripped = trimmed.replace(/^css=/i, "").trim();
    if (BROWSER_FLOW_EPHEMERAL_REF_REGEX.test(trimmed) || BROWSER_FLOW_EPHEMERAL_REF_REGEX.test(stripped)) {
      continue;
    }
    if (!out.includes(trimmed)) {
      out.push(trimmed);
      if (out.length >= 8) break;
    }
  }
  return out;
}

export interface RecordedBrowserTrajectoryEntry {
  op: BrowserFlowStepOp;
  url?: string;
  locators?: string[];
  rawTarget?: string;
  value?: string;
  isSensitiveValue?: boolean;
  inputHint?: string;
  by?: "value" | "label";
  direction?: "up" | "down" | "left" | "right";
  amount?: number;
  files?: string[];
  savePath?: string;
  materializeArtifact?: boolean;
  maxBytes?: number;
  waitMode?: "selector" | "text" | "url" | "load";
  waitState?: "visible" | "hidden" | "attached" | "detached";
  loadState?: "domcontentloaded" | "load" | "networkidle";
  extract?: BrowserExtractSpec;
  dialogAction?: "status" | "accept" | "dismiss";
  timeoutMs?: number;
  timestamp: number;
}

export interface RecordTrajectoryInput {
  op: BrowserFlowStepOp;
  url?: string;
  locators?: readonly (string | undefined)[];
  rawTarget?: string;
  value?: string;
  isPasswordInput?: boolean;
  inputHint?: string;
  by?: "value" | "label";
  direction?: "up" | "down" | "left" | "right";
  amount?: number;
  files?: readonly string[];
  savePath?: string;
  materializeArtifact?: boolean;
  maxBytes?: number;
  waitMode?: "selector" | "text" | "url" | "load";
  waitState?: "visible" | "hidden" | "attached" | "detached";
  loadState?: "domcontentloaded" | "load" | "networkidle";
  extract?: BrowserExtractSpec;
  dialogAction?: "status" | "accept" | "dismiss";
  timeoutMs?: number;
}

/**
 * Bounded per-lease in-memory ring buffer storing redacted browser interaction steps
 * for trajectory-to-BrowserFlow compilation. Never retains raw password values or secrets.
 */
export class LeaseTrajectoryBuffer {
  private readonly entries: RecordedBrowserTrajectoryEntry[] = [];

  constructor(private readonly maxEntries = MAX_LEASE_TRAJECTORY_ENTRIES) {}

  public push(
    input: RecordTrajectoryInput,
    redactUrl: (url: string) => string,
    redactText: (text: string) => string,
  ): void {
    const cleanLocators = input.locators ? sanitizeCandidateLocators(input.locators) : undefined;
    const rawTarget =
      typeof input.rawTarget === "string" && input.rawTarget.trim().length > 0
        ? input.rawTarget.trim()
        : undefined;

    const hintLooksSensitive = Boolean(
      input.isPasswordInput ||
        (input.inputHint && SENSITIVE_HINT_RE.test(input.inputHint)) ||
        (cleanLocators && cleanLocators.some((l) => SENSITIVE_HINT_RE.test(l))),
    );
    const valueLooksSecret = typeof input.value === "string" && looksLikeSecretString(input.value);
    const isSensitiveValue =
      (input.op === "fill" || input.op === "insert_text") &&
      (hintLooksSensitive || valueLooksSecret);

    let safeValue: string | undefined;
    if (input.value !== undefined) {
      if (isSensitiveValue) {
        // NEVER retain raw password or secret strings in memory
        safeValue = undefined;
      } else {
        safeValue = redactText(input.value);
      }
    }

    const safeUrl = input.url ? redactUrl(input.url) : undefined;

    const entry: RecordedBrowserTrajectoryEntry = {
      op: input.op,
      ...(safeUrl ? { url: safeUrl } : {}),
      ...(cleanLocators && cleanLocators.length > 0 ? { locators: cleanLocators } : {}),
      ...(rawTarget ? { rawTarget } : {}),
      ...(safeValue !== undefined ? { value: safeValue } : {}),
      ...(isSensitiveValue ? { isSensitiveValue: true } : {}),
      ...(input.inputHint ? { inputHint: input.inputHint.slice(0, 64) } : {}),
      ...(input.by ? { by: input.by } : {}),
      ...(input.direction ? { direction: input.direction } : {}),
      ...(input.amount !== undefined ? { amount: input.amount } : {}),
      ...(input.files && input.files.length > 0 ? { files: [...input.files] } : {}),
      ...(input.savePath ? { savePath: input.savePath } : {}),
      ...(input.materializeArtifact !== undefined
        ? { materializeArtifact: input.materializeArtifact }
        : {}),
      ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
      ...(input.waitMode ? { waitMode: input.waitMode } : {}),
      ...(input.waitState ? { waitState: input.waitState } : {}),
      ...(input.loadState ? { loadState: input.loadState } : {}),
      ...(input.extract ? { extract: { ...input.extract, fields: [...input.extract.fields] } } : {}),
      ...(input.dialogAction ? { dialogAction: input.dialogAction } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      timestamp: Date.now(),
    };

    this.entries.push(entry);
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries);
    }
  }

  public snapshot(): RecordedBrowserTrajectoryEntry[] {
    return this.entries.map((e) => ({
      ...e,
      ...(e.locators ? { locators: [...e.locators] } : {}),
      ...(e.files ? { files: [...e.files] } : {}),
      ...(e.extract ? { extract: { ...e.extract, fields: [...e.extract.fields] } } : {}),
    }));
  }

  public clear(): void {
    this.entries.length = 0;
  }

  public get size(): number {
    return this.entries.length;
  }
}

export interface CompiledBrowserFlowResult {
  flow: BrowserFlow;
  recordedEntryCount: number;
  compiledStepCount: number;
  skippedUnstableSteps: number;
  parameterizedInputs: string[];
}

function toSafeInputKey(rawHint: string | undefined, fallback: string, existing: Set<string>): string {
  const cleaned = (rawHint ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^[^a-z_]+/, "")
    .replace(/_+$/, "")
    .slice(0, 32);
  const base = cleaned.length >= 2 ? cleaned : fallback;
  let candidate = base;
  let idx = 2;
  while (existing.has(candidate)) {
    candidate = `${base}_${idx}`;
    idx += 1;
  }
  existing.add(candidate);
  return candidate;
}

function extractHostname(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.hostname.toLowerCase();
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Compiles recorded lease trajectory entries (or explicit `draftSteps`) into a validated,
 * parameterized, secret-free `BrowserFlow` with stable multi-candidate locators and zero `@eN` refs.
 */
export function compileTrajectoryToBrowserFlow(
  entries: readonly RecordedBrowserTrajectoryEntry[],
  params: BrowserFlowCompileParams,
  opts: {
    leaseAllowedDomains: readonly string[];
    redactUrl: (url: string) => string;
    redactText: (text: string) => string;
  },
): CompiledBrowserFlowResult {
  const inputs: RecipeInputField[] = [...(params.inputs ?? [])];
  const usedInputKeys = new Set<string>(inputs.map((i) => i.key));
  const parameterizedInputs: string[] = [];
  let skippedUnstableSteps = 0;

  const steps: BrowserFlowStep[] = [];
  const maxSteps = Math.max(1, Math.min(60, params.maxSteps ?? 60));

  if (params.draftSteps && params.draftSteps.length > 0) {
    for (let i = 0; i < Math.min(maxSteps, params.draftSteps.length); i += 1) {
      const rawStep = params.draftSteps[i]!;
      if (rawStep.value && looksLikeSecretString(rawStep.value)) {
        throw new Error(
          `SECRET_DETECTED: Browser flow draft step #${i} contains a hardcoded secret; use {{inputs.<key>}} instead.`,
        );
      }
      steps.push({
        ...rawStep,
        id: rawStep.id ?? `step-${i + 1}`,
        ...(rawStep.url ? { url: opts.redactUrl(rawStep.url) } : {}),
      });
    }
  } else {
    let extractCounter = 0;
    let textCounter = 0;
    let urlCounter = 0;
    let downloadCounter = 0;

    for (const entry of entries) {
      if (steps.length >= maxSteps) break;
      const stepNum = steps.length + 1;
      const locators = sanitizeCandidateLocators([
        ...(entry.locators ?? []),
        ...(entry.rawTarget ? [entry.rawTarget] : []),
      ]);

      switch (entry.op) {
        case "open": {
          if (!entry.url) {
            skippedUnstableSteps += 1;
            continue;
          }
          steps.push({
            id: `step-${stepNum}`,
            op: "open",
            url: opts.redactUrl(entry.url),
          });
          break;
        }
        case "click":
        case "dblclick":
        case "hover":
        case "dismiss_if_present": {
          if (locators.length === 0) {
            skippedUnstableSteps += 1;
            continue;
          }
          steps.push({
            id: `step-${stepNum}`,
            op: entry.op,
            locators,
            ...(entry.timeoutMs ? { timeoutMs: entry.timeoutMs } : {}),
          });
          break;
        }
        case "fill": {
          if (locators.length === 0) {
            skippedUnstableSteps += 1;
            continue;
          }
          let stepValue: string;
          if (entry.isSensitiveValue || entry.value === undefined || looksLikeSecretString(entry.value)) {
            const key = toSafeInputKey(entry.inputHint, "secret_input", usedInputKeys);
            inputs.push({
              key,
              label: entry.inputHint ? `${entry.inputHint} (secret input)` : "Sensitive Input",
              type: "string",
              required: true,
              description: "Parameterized sensitive input (never stored in BrowserFlow JSON)",
            });
            parameterizedInputs.push(key);
            stepValue = `{{inputs.${key}}}`;
          } else {
            stepValue = opts.redactText(entry.value);
          }
          steps.push({
            id: `step-${stepNum}`,
            op: "fill",
            locators,
            value: stepValue,
          });
          break;
        }
        case "insert_text": {
          let stepValue: string;
          if (entry.isSensitiveValue || entry.value === undefined || looksLikeSecretString(entry.value)) {
            const key = toSafeInputKey(entry.inputHint, "text_input", usedInputKeys);
            inputs.push({
              key,
              label: entry.inputHint ? `${entry.inputHint} (text input)` : "Text Input",
              type: "string",
              required: true,
              description: "Parameterized text input (never stored in BrowserFlow JSON)",
            });
            parameterizedInputs.push(key);
            stepValue = `{{inputs.${key}}}`;
          } else {
            stepValue = opts.redactText(entry.value);
          }
          steps.push({
            id: `step-${stepNum}`,
            op: "insert_text",
            value: stepValue,
          });
          break;
        }
        case "select": {
          if (locators.length === 0 || entry.value === undefined) {
            skippedUnstableSteps += 1;
            continue;
          }
          steps.push({
            id: `step-${stepNum}`,
            op: "select",
            locators,
            value: opts.redactText(entry.value),
            ...(entry.by ? { by: entry.by } : {}),
          });
          break;
        }
        case "press": {
          if (!entry.value) {
            skippedUnstableSteps += 1;
            continue;
          }
          steps.push({
            id: `step-${stepNum}`,
            op: "press",
            value: entry.value,
          });
          break;
        }
        case "scroll": {
          if (!entry.direction && locators.length === 0) {
            skippedUnstableSteps += 1;
            continue;
          }
          steps.push({
            id: `step-${stepNum}`,
            op: "scroll",
            ...(entry.direction ? { direction: entry.direction } : {}),
            ...(entry.amount !== undefined ? { amount: entry.amount } : {}),
            ...(locators.length > 0 ? { locators } : {}),
          });
          break;
        }
        case "wait": {
          const mode = entry.waitMode;
          if (!mode) {
            skippedUnstableSteps += 1;
            continue;
          }
          if (mode === "selector" && locators.length === 0) {
            skippedUnstableSteps += 1;
            continue;
          }
          steps.push({
            id: `step-${stepNum}`,
            op: "wait",
            waitMode: mode,
            ...(locators.length > 0 ? { locators } : {}),
            ...(entry.value ? { value: opts.redactText(entry.value) } : {}),
            ...(entry.waitState ? { waitState: entry.waitState } : {}),
            ...(entry.loadState ? { loadState: entry.loadState } : {}),
            ...(entry.timeoutMs ? { timeoutMs: entry.timeoutMs } : {}),
          });
          break;
        }
        case "extract": {
          if (!entry.extract || BROWSER_FLOW_EPHEMERAL_REF_REGEX.test(entry.extract.selector.trim())) {
            skippedUnstableSteps += 1;
            continue;
          }
          extractCounter += 1;
          steps.push({
            id: `step-${stepNum}`,
            op: "extract",
            extract: { ...entry.extract, fields: [...entry.extract.fields] },
            saveAs: `extracted_${extractCounter}`,
          });
          break;
        }
        case "text": {
          if (locators.length === 0) {
            skippedUnstableSteps += 1;
            continue;
          }
          textCounter += 1;
          steps.push({
            id: `step-${stepNum}`,
            op: "text",
            locators,
            saveAs: `text_${textCounter}`,
          });
          break;
        }
        case "url": {
          // Deduplicate consecutive identical `url` reads
          if (steps.length > 0 && steps[steps.length - 1]?.op === "url") {
            continue;
          }
          urlCounter += 1;
          steps.push({
            id: `step-${stepNum}`,
            op: "url",
            saveAs: `url_${urlCounter}`,
          });
          break;
        }
        case "dialog": {
          steps.push({
            id: `step-${stepNum}`,
            op: "dialog",
            dialogAction: entry.dialogAction ?? "status",
            ...(entry.value ? { value: opts.redactText(entry.value) } : {}),
          });
          break;
        }
        case "upload": {
          if (locators.length === 0 || !entry.files || entry.files.length === 0) {
            skippedUnstableSteps += 1;
            continue;
          }
          const compiledFiles = entry.files.map((f, idx) => {
            if (looksLikeSecretString(f)) {
              const key = toSafeInputKey(`upload_file_${idx + 1}`, "upload_file", usedInputKeys);
              inputs.push({
                key,
                label: `Upload File #${idx + 1}`,
                type: "string",
                required: true,
                description: "Parameterized local file path for browser upload",
              });
              parameterizedInputs.push(key);
              return `{{inputs.${key}}}`;
            }
            return f;
          });
          steps.push({
            id: `step-${stepNum}`,
            op: "upload",
            locators,
            files: compiledFiles,
          });
          break;
        }
        case "download": {
          downloadCounter += 1;
          let compiledSavePath = entry.savePath;
          if (compiledSavePath && looksLikeSecretString(compiledSavePath)) {
            const key = toSafeInputKey(`download_path_${downloadCounter}`, "download_path", usedInputKeys);
            inputs.push({
              key,
              label: `Download Save Path #${downloadCounter}`,
              type: "string",
              required: true,
              description: "Parameterized local save path for browser download",
            });
            parameterizedInputs.push(key);
            compiledSavePath = `{{inputs.${key}}}`;
          }
          steps.push({
            id: `step-${stepNum}`,
            op: "download",
            ...(locators.length > 0 ? { locators } : {}),
            ...(compiledSavePath ? { savePath: compiledSavePath } : {}),
            ...(entry.materializeArtifact !== undefined
              ? { materializeArtifact: entry.materializeArtifact }
              : {}),
            ...(entry.maxBytes !== undefined ? { maxBytes: entry.maxBytes } : {}),
            ...(entry.timeoutMs !== undefined ? { timeoutMs: entry.timeoutMs } : {}),
            saveAs: `download_${downloadCounter}`,
          });
          break;
        }
        case "sleep": {
          steps.push({
            id: `step-${stepNum}`,
            op: "sleep",
            timeoutMs: entry.timeoutMs ?? 250,
          });
          break;
        }
      }
    }
  }

  if (steps.length === 0) {
    throw new Error(
      "BROWSER_FLOW_COMPILE_EMPTY: No compilable stable steps found in lease trajectory (provide draftSteps or perform browser actions with stable DOM elements first).",
    );
  }

  const inferredDomains = new Set<string>();
  const explicitDomains =
    params.allowedDomains && params.allowedDomains.length > 0
      ? params.allowedDomains
      : opts.leaseAllowedDomains;
  for (const d of explicitDomains) {
    const trimmed = d.trim();
    if (trimmed) inferredDomains.add(trimmed);
  }
  if (inferredDomains.size === 0) {
    for (const s of steps) {
      if (s.op === "open" && s.url) {
        const host = extractHostname(s.url);
        if (host) inferredDomains.add(host);
      }
    }
  }

  const candidateFlow = BrowserFlowSchema.parse({
    slug: params.slug,
    name: params.name,
    description: params.description ?? "",
    version: 1,
    allowedDomains: [...inferredDomains],
    inputs,
    steps,
    assertions: params.assertions ?? [],
    tags: params.tags ?? [],
    selfHealCount: 0,
  });

  // Final defense-in-depth secret scan over serialized candidate
  const serialized = JSON.stringify(candidateFlow);
  if (looksLikeSecretString(serialized)) {
    throw new Error(
      "SECRET_DETECTED: Compiled browser flow still contains potential secret material; parameterize with {{inputs.<key>}}.",
    );
  }

  return {
    flow: candidateFlow,
    recordedEntryCount: entries.length,
    compiledStepCount: candidateFlow.steps.length,
    skippedUnstableSteps,
    parameterizedInputs,
  };
}
