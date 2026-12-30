import { hubFetch } from "./api.js";

export type PromptTemplateCategory = "engineering" | "review" | "ops" | "planning" | "custom";
export type PromptTemplateSource = "builtin" | "global" | "bot";
export type PromptTemplateScope = "global" | "bot";

export interface PromptTemplateVariable {
  name: string;
  label?: string;
  defaultValue?: string;
  required?: boolean;
}

export interface PromptTemplateRecord {
  name: string;
  title: string;
  description: string;
  category: PromptTemplateCategory;
  variables: PromptTemplateVariable[];
  defaultBotSlug?: string;
  body: string;
  source: PromptTemplateSource;
  path?: string;
  overridesBuiltin?: boolean;
}

export interface PromptTemplateUpsertPayload {
  name: string;
  title: string;
  description?: string;
  category?: PromptTemplateCategory;
  variables?: PromptTemplateVariable[];
  defaultBotSlug?: string;
  body: string;
  scope?: PromptTemplateScope;
  botId?: string;
  commitMessage?: string;
}

export interface PromptTemplateRenderResult {
  rendered: string;
  missingRequired: string[];
}

export const PROMPT_TEMPLATES_CHANGED_EVENT = "nous:prompt-templates-changed";
export const OPEN_TEMPLATE_MANAGER_EVENT = "nous:open-template-manager";
export const TOGGLE_GLOBAL_SEARCH_EVENT = "nous:toggle-global-search";

export interface OpenTemplateManagerDetail {
  mode?: "list" | "create";
  prefillBody?: string;
  prefillTitle?: string;
  botId?: string | null;
}

export function dispatchOpenTemplateManager(detail?: OpenTemplateManagerDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<OpenTemplateManagerDetail>(OPEN_TEMPLATE_MANAGER_EVENT, { detail }));
}

export function dispatchPromptTemplatesChanged(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(PROMPT_TEMPLATES_CHANGED_EVENT));
}

export const PROMPT_TEMPLATE_CATEGORIES: readonly PromptTemplateCategory[] = [
  "engineering",
  "review",
  "ops",
  "planning",
  "custom",
];

export const PROMPT_TEMPLATE_CATEGORY_LABELS: Record<PromptTemplateCategory, string> = {
  engineering: "研发",
  review: "评审",
  ops: "排障",
  planning: "方案",
  custom: "自定义",
};

export const PROMPT_TEMPLATE_SOURCE_LABELS: Record<PromptTemplateSource, string> = {
  builtin: "内置",
  global: "全局",
  bot: "Bot 专属",
};

export const TEMPLATE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const PLACEHOLDER_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_-]{0,63})\s*\}\}/g;

/**
 * Extracts unique `{{var_name}}` placeholders from template markdown body in appearance order.
 */
export function extractTemplateVariables(body: string): PromptTemplateVariable[] {
  const seen = new Set<string>();
  const out: PromptTemplateVariable[] = [];
  PLACEHOLDER_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PLACEHOLDER_RE.exec(body)) !== null) {
    const name = match[1]?.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push({ name });
  }
  return out;
}

/**
 * Merges explicitly declared variables with auto-discovered `{{var}}` placeholders from body.
 */
export function mergeTemplateVariables(
  declared: readonly PromptTemplateVariable[] | undefined,
  body: string,
): PromptTemplateVariable[] {
  const byName = new Map<string, PromptTemplateVariable>();
  const out: PromptTemplateVariable[] = [];
  for (const item of declared ?? []) {
    if (!item.name?.trim() || byName.has(item.name.trim())) continue;
    const clean: PromptTemplateVariable = {
      name: item.name.trim(),
      ...(item.label?.trim() ? { label: item.label.trim() } : {}),
      ...(item.defaultValue !== undefined ? { defaultValue: item.defaultValue } : {}),
      ...(item.required !== undefined ? { required: item.required } : {}),
    };
    byName.set(clean.name, clean);
    out.push(clean);
  }
  for (const discovered of extractTemplateVariables(body)) {
    if (!byName.has(discovered.name)) {
      byName.set(discovered.name, discovered);
      out.push(discovered);
    }
  }
  return out;
}

/**
 * Renders `{{var}}` placeholders using `values` with fallback to `defaultValue`.
 */
export function renderPromptTemplate(
  template: Pick<PromptTemplateRecord, "body" | "variables">,
  values: Record<string, string | undefined> = {},
): PromptTemplateRenderResult {
  const variables = mergeTemplateVariables(template.variables, template.body);
  const varByName = new Map(variables.map((v) => [v.name, v]));

  const missingRequired: string[] = [];
  for (const v of variables) {
    if (!v.required) continue;
    const provided = values[v.name];
    const hasProvided = typeof provided === "string" && provided.trim().length > 0;
    const hasDefault = typeof v.defaultValue === "string" && v.defaultValue.trim().length > 0;
    if (!hasProvided && !hasDefault) {
      missingRequired.push(v.name);
    }
  }

  const rendered = template.body.replace(PLACEHOLDER_RE, (fullMatch, rawName: string) => {
    const name = rawName.trim();
    const provided = values[name];
    if (typeof provided === "string" && provided.length > 0) {
      return provided;
    }
    const meta = varByName.get(name);
    if (meta && meta.defaultValue !== undefined) {
      return meta.defaultValue;
    }
    return fullMatch;
  });

  return { rendered, missingRequired };
}

/**
 * Generates a valid lowercase ASCII template slug from any title (including Chinese titles).
 */
export function slugifyTemplateTitle(raw: string): string {
  const ascii = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (ascii && TEMPLATE_SLUG_RE.test(ascii)) return ascii;
  return `tpl-${Date.now().toString(36).slice(-5)}`;
}

export interface ActiveSlashTemplateRange {
  start: number;
  end: number;
  query: string;
}

/**
 * Detects an active `/query` slash invocation ending at `caretPos` either at start-of-input
 * OR mid-draft immediately after whitespace/newline — never falsely triggering inside URLs
 * (`https://...`) or relative paths (`src/foo`).
 */
export function detectActiveSlashTemplateRange(
  text: string,
  caretPos: number = text.length,
): ActiveSlashTemplateRange | null {
  if (!text) return null;
  const clampedCaret = Math.max(0, Math.min(caretPos, text.length));
  const before = text.slice(0, clampedCaret);
  const slashIdx = before.lastIndexOf("/");
  if (slashIdx < 0) return null;
  if (slashIdx > 0 && !/[\s\u3000]/.test(before[slashIdx - 1]!)) {
    return null;
  }
  const query = before.slice(slashIdx + 1);
  if (/[\s\n\r/]/.test(query) || query.length > 64) return null;
  return { start: slashIdx, end: clampedCaret, query };
}

/**
 * Detects an active `/query` slash invocation at start-of-input or mid-draft after whitespace/newline.
 */
export function detectActiveSlashTemplateQuery(
  text: string,
  caretPos: number = text.length,
): string | null {
  return detectActiveSlashTemplateRange(text, caretPos)?.query ?? null;
}

/**
 * Replaces an active `/query` range with rendered template text cleanly (preserving surrounding text).
 */
export function applySlashTemplateInsertion(
  text: string,
  range: Pick<ActiveSlashTemplateRange, "start" | "end">,
  renderedText: string,
): { nextText: string; nextCaret: number } {
  const prefix = text.slice(0, range.start);
  const suffix = text.slice(range.end);
  const nextText = `${prefix}${renderedText}${suffix}`;
  return {
    nextText,
    nextCaret: prefix.length + renderedText.length,
  };
}

/**
 * Fuzzy-filters prompt templates across slug, title, description, and category.
 */
export function filterPromptTemplates(
  templates: readonly PromptTemplateRecord[],
  query: string,
  category: PromptTemplateCategory | "all" = "all",
): PromptTemplateRecord[] {
  const q = query.trim().toLowerCase();
  const base =
    category === "all" ? templates : templates.filter((t) => t.category === category);
  if (!q) return [...base];

  const scored: Array<{ tpl: PromptTemplateRecord; score: number }> = [];
  for (const tpl of base) {
    const nameLower = tpl.name.toLowerCase();
    const titleLower = tpl.title.toLowerCase();
    const catLabel = (PROMPT_TEMPLATE_CATEGORY_LABELS[tpl.category] ?? tpl.category).toLowerCase();
    const hay = `${nameLower} ${titleLower} ${tpl.description.toLowerCase()} ${tpl.category} ${catLabel}`;

    if (nameLower === q) {
      scored.push({ tpl, score: 100 });
      continue;
    }
    if (nameLower.startsWith(q)) {
      scored.push({ tpl, score: 90 });
      continue;
    }
    if (titleLower.includes(q) || nameLower.includes(q)) {
      scored.push({ tpl, score: 75 });
      continue;
    }
    if (hay.includes(q)) {
      scored.push({ tpl, score: 60 });
      continue;
    }
    // Subsequence fuzzy fallback on slug + title
    const target = `${nameLower} ${titleLower}`;
    let idx = 0;
    for (let i = 0; i < target.length && idx < q.length; i++) {
      if (target[i] === q[idx]) idx++;
    }
    if (idx === q.length) {
      scored.push({ tpl, score: 35 });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.tpl.name.localeCompare(b.tpl.name));
  return scored.map((s) => s.tpl);
}

export async function fetchPromptTemplates(
  hubUrl: string,
  opts?: { botId?: string; category?: string; signal?: AbortSignal },
): Promise<PromptTemplateRecord[]> {
  const params = new URLSearchParams();
  if (opts?.botId) params.set("botId", opts.botId);
  if (opts?.category) params.set("category", opts.category);
  const qs = params.toString() ? `?${params.toString()}` : "";
  const res = await hubFetch<{ templates?: PromptTemplateRecord[] }>(
    hubUrl,
    `/api/v1/knowledge/templates${qs}`,
    { signal: opts?.signal },
  );
  return res.templates ?? [];
}

export async function savePromptTemplate(
  hubUrl: string,
  payload: PromptTemplateUpsertPayload,
): Promise<{
  template: PromptTemplateRecord;
  path: string;
  commitOid: string;
  changed: boolean;
}> {
  return hubFetch(hubUrl, "/api/v1/knowledge/templates", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function deletePromptTemplate(
  hubUrl: string,
  slug: string,
  opts?: { scope?: PromptTemplateScope; botId?: string },
): Promise<{ ok: boolean; slug: string; path: string; commitOid: string; deleted: boolean }> {
  const params = new URLSearchParams({ scope: opts?.scope ?? "global" });
  if (opts?.botId) params.set("botId", opts.botId);
  return hubFetch(
    hubUrl,
    `/api/v1/knowledge/templates/${encodeURIComponent(slug)}?${params.toString()}`,
    { method: "DELETE" },
  );
}
