import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  PROMPT_TEMPLATE_CATEGORIES,
  PromptTemplateCategorySchema,
  PromptTemplateVariableSchema,
  TEMPLATE_SLUG_REGEX,
  TEMPLATE_VARIABLE_NAME_REGEX,
  type PromptTemplate,
  type PromptTemplateCategory,
  type PromptTemplateRenderResult,
  type PromptTemplateSource,
  type PromptTemplateVariable,
} from "@nous/protocol";
import { assertNoSecrets, KnowledgeGuardError } from "./secret-guard.js";

const TEMPLATE_PLACEHOLDER_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_-]{0,63})\s*\}\}/g;

export function assertValidTemplateSlug(slug: string): string {
  const clean = slug.trim();
  if (!TEMPLATE_SLUG_REGEX.test(clean)) {
    throw new KnowledgeGuardError(
      "INVALID_TEMPLATE_SLUG",
      `Invalid template slug "${slug}": must match ${TEMPLATE_SLUG_REGEX.source}`,
    );
  }
  return clean;
}

/**
 * Auto-discovers unique `{{var_name}}` placeholders from a template body in appearance order.
 */
export function extractTemplateVariables(body: string): PromptTemplateVariable[] {
  const seen = new Set<string>();
  const out: PromptTemplateVariable[] = [];
  TEMPLATE_PLACEHOLDER_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TEMPLATE_PLACEHOLDER_RE.exec(body)) !== null) {
    const name = match[1]?.trim();
    if (!name || seen.has(name) || !TEMPLATE_VARIABLE_NAME_REGEX.test(name)) continue;
    seen.add(name);
    out.push({ name });
  }
  return out;
}

/**
 * Merges declared frontmatter variable metadata with any additional `{{var}}` placeholders
 * discovered in the template body.
 */
export function mergeTemplateVariables(
  declared: readonly PromptTemplateVariable[] | undefined,
  body: string,
): PromptTemplateVariable[] {
  const byName = new Map<string, PromptTemplateVariable>();
  const ordered: PromptTemplateVariable[] = [];

  for (const item of declared ?? []) {
    const parsed = PromptTemplateVariableSchema.safeParse(item);
    if (!parsed.success) {
      throw new KnowledgeGuardError(
        "INVALID_TEMPLATE_FRONTMATTER",
        `Invalid variable definition in prompt template: ${parsed.error.message}`,
      );
    }
    const cleanVar: PromptTemplateVariable = {
      name: parsed.data.name,
      ...(parsed.data.label?.trim() ? { label: parsed.data.label.trim() } : {}),
      ...(parsed.data.defaultValue !== undefined ? { defaultValue: parsed.data.defaultValue } : {}),
      ...(parsed.data.required !== undefined ? { required: parsed.data.required } : {}),
    };
    if (!byName.has(cleanVar.name)) {
      byName.set(cleanVar.name, cleanVar);
      ordered.push(cleanVar);
    }
  }

  for (const discovered of extractTemplateVariables(body)) {
    if (!byName.has(discovered.name)) {
      byName.set(discovered.name, discovered);
      ordered.push(discovered);
    }
  }

  return ordered;
}

function normalizeCategory(raw: unknown): PromptTemplateCategory {
  if (typeof raw === "string") {
    const trimmed = raw.trim().toLowerCase();
    const parsed = PromptTemplateCategorySchema.safeParse(trimmed);
    if (parsed.success) return parsed.data;
  }
  return "custom";
}

export interface ParsePromptTemplateOptions {
  fallbackSlug?: string;
  source?: PromptTemplateSource;
  path?: string;
  overridesBuiltin?: boolean;
}

/**
 * Parses a YAML-frontmatter Markdown prompt template into a validated `PromptTemplate` object.
 */
export function parsePromptTemplateMarkdown(
  raw: string,
  opts: ParsePromptTemplateOptions = {},
): PromptTemplate {
  const trimmedRaw = raw.trimStart();
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(trimmedRaw);
  if (!fmMatch) {
    throw new KnowledgeGuardError(
      "INVALID_TEMPLATE_FRONTMATTER",
      "Prompt template markdown must start with YAML frontmatter delimited by ---",
    );
  }

  let metaObj: Record<string, unknown>;
  try {
    const parsed = parseYaml(fmMatch[1] ?? "");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Frontmatter must be a YAML mapping");
    }
    metaObj = parsed as Record<string, unknown>;
  } catch (err) {
    throw new KnowledgeGuardError(
      "INVALID_TEMPLATE_FRONTMATTER",
      `Failed to parse prompt template YAML frontmatter: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const rawName = typeof metaObj.name === "string" ? metaObj.name : (opts.fallbackSlug ?? "");
  const name = assertValidTemplateSlug(rawName);
  const title =
    typeof metaObj.title === "string" && metaObj.title.trim().length > 0
      ? metaObj.title.trim()
      : name;
  const description =
    typeof metaObj.description === "string" ? metaObj.description.trim() : "";
  const category = normalizeCategory(metaObj.category);

  let defaultBotSlug: string | undefined;
  const rawDefaultBot = metaObj.defaultBotSlug ?? metaObj.default_bot_slug;
  if (typeof rawDefaultBot === "string" && rawDefaultBot.trim()) {
    defaultBotSlug = assertValidTemplateSlug(rawDefaultBot);
  }

  let declaredVars: PromptTemplateVariable[] | undefined;
  if (metaObj.variables !== undefined) {
    if (!Array.isArray(metaObj.variables)) {
      throw new KnowledgeGuardError(
        "INVALID_TEMPLATE_FRONTMATTER",
        "Frontmatter 'variables' field must be an array",
      );
    }
    declaredVars = metaObj.variables.map((item) => {
      if (typeof item === "string") {
        return { name: item.trim() };
      }
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new KnowledgeGuardError(
          "INVALID_TEMPLATE_FRONTMATTER",
          "Each variable entry must be an object or variable name string",
        );
      }
      const rec = item as Record<string, unknown>;
      return {
        name: typeof rec.name === "string" ? rec.name.trim() : "",
        ...(typeof rec.label === "string" && rec.label.trim() ? { label: rec.label.trim() } : {}),
        ...(rec.defaultValue !== undefined
          ? { defaultValue: String(rec.defaultValue) }
          : rec.default_value !== undefined
            ? { defaultValue: String(rec.default_value) }
            : {}),
        ...(typeof rec.required === "boolean" ? { required: rec.required } : {}),
      };
    });
  }

  const body = (fmMatch[2] ?? "").replace(/^\r?\n/, "").trimEnd();
  if (!body.trim()) {
    throw new KnowledgeGuardError(
      "INVALID_TEMPLATE_FRONTMATTER",
      `Prompt template "${name}" body cannot be empty`,
    );
  }

  const variables = mergeTemplateVariables(declaredVars, body);

  return {
    name,
    title,
    description,
    category,
    variables,
    ...(defaultBotSlug ? { defaultBotSlug } : {}),
    body,
    source: opts.source ?? "global",
    ...(opts.path ? { path: opts.path } : {}),
    ...(opts.overridesBuiltin ? { overridesBuiltin: true } : {}),
  };
}

export type PromptTemplateSerializable = Omit<
  PromptTemplate,
  "source" | "path" | "overridesBuiltin"
> & {
  source?: PromptTemplateSource;
  path?: string;
  overridesBuiltin?: boolean;
};

/**
 * Serializes a prompt template into canonical YAML-frontmatter Markdown.
 */
export function serializePromptTemplateMarkdown(template: PromptTemplateSerializable): string {
  const name = assertValidTemplateSlug(template.name);
  const title = template.title.trim();
  if (!title) {
    throw new KnowledgeGuardError("INVALID_TEMPLATE_FRONTMATTER", "Template title cannot be empty");
  }
  const body = template.body.replace(/\r\n/g, "\n").trimEnd();
  if (!body.trim()) {
    throw new KnowledgeGuardError("INVALID_TEMPLATE_FRONTMATTER", "Template body cannot be empty");
  }

  const category = PROMPT_TEMPLATE_CATEGORIES.includes(template.category)
    ? template.category
    : "custom";
  const variables = mergeTemplateVariables(template.variables, body);

  const frontmatter: Record<string, unknown> = {
    name,
    title,
    description: (template.description ?? "").trim(),
    category,
  };
  if (template.defaultBotSlug?.trim()) {
    frontmatter.defaultBotSlug = assertValidTemplateSlug(template.defaultBotSlug);
  }
  if (variables.length > 0) {
    frontmatter.variables = variables.map((v) => ({
      name: v.name,
      ...(v.label ? { label: v.label } : {}),
      ...(v.defaultValue !== undefined ? { defaultValue: v.defaultValue } : {}),
      ...(v.required !== undefined ? { required: v.required } : {}),
    }));
  }

  const yamlBlock = stringifyYaml(frontmatter).trimEnd();
  const output = `---\n${yamlBlock}\n---\n\n${body}\n`;
  assertNoSecrets(output);
  return output;
}

/**
 * Safely renders a prompt template by substituting `{{var}}` placeholders using `values`
 * with fallback to each variable's `defaultValue`. Reports any required variables still missing.
 */
export function renderPromptTemplate(
  template: Pick<PromptTemplate, "body" | "variables">,
  values: Record<string, string | undefined> = {},
): PromptTemplateRenderResult {
  const variables = mergeTemplateVariables(template.variables, template.body);
  const varByName = new Map<string, PromptTemplateVariable>(variables.map((v) => [v.name, v]));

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

  const rendered = template.body.replace(
    TEMPLATE_PLACEHOLDER_RE,
    (fullMatch, rawName: string) => {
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
    },
  );

  return { rendered, missingRequired };
}

/**
 * Four clean generic read-only starter templates bundled with Nous.
 * Never written to the user's Knowledge Git repository on read; can be overridden
 * by a global or per-bot template of the same slug.
 */
export const BUILTIN_PROMPT_TEMPLATES: readonly PromptTemplate[] = Object.freeze([
  {
    name: "code-review",
    title: "Code Review",
    description: "Structured code review covering correctness, edge cases, security, and tests.",
    category: "review",
    variables: [
      { name: "target", label: "Target (files, branch, or PR)", required: true },
      {
        name: "focus",
        label: "Primary focus areas",
        defaultValue: "correctness, edge cases, security, and test coverage",
        required: false,
      },
    ],
    body: [
      "Please perform a thorough code review of {{target}}.",
      "",
      "Focus especially on: {{focus}}.",
      "",
      "Organize findings by severity (Critical / Major / Minor / Nit), include exact file paths and line references, and propose concrete fixes for each issue.",
    ].join("\n"),
    source: "builtin",
  },
  {
    name: "bug-triage",
    title: "Bug Triage & Root Cause",
    description: "Reproduce, isolate root cause, and propose a minimal regression-tested fix.",
    category: "ops",
    variables: [
      { name: "symptom", label: "Observed symptom / error", required: true },
      { name: "repro", label: "Reproduction steps", defaultValue: "Inspect logs and tests to reproduce", required: false },
      { name: "env", label: "Environment", defaultValue: "local development", required: false },
    ],
    body: [
      "Investigate and triage the following bug:",
      "",
      "- **Symptom**: {{symptom}}",
      "- **Reproduction**: {{repro}}",
      "- **Environment**: {{env}}",
      "",
      "Please trace the root cause with concrete evidence from code or tests, propose the smallest safe fix, and identify regression test cases to prevent recurrence.",
    ].join("\n"),
    source: "builtin",
  },
  {
    name: "rfc-draft",
    title: "Technical RFC Draft",
    description: "Draft a concise engineering design doc with trade-offs and rollout plan.",
    category: "planning",
    variables: [
      { name: "topic", label: "RFC topic / feature", required: true },
      {
        name: "constraints",
        label: "Key constraints",
        defaultValue: "backward compatibility, cross-platform support, and low operational overhead",
        required: false,
      },
    ],
    body: [
      "Draft a concise technical RFC for: **{{topic}}**.",
      "",
      "Key constraints: {{constraints}}.",
      "",
      "Include: 1) Problem statement & goals, 2) Non-goals, 3) Proposed architecture & API contracts, 4) Alternatives considered & trade-offs, 5) Verification and rollout plan.",
    ].join("\n"),
    source: "builtin",
  },
  {
    name: "pr-checklist",
    title: "PR Readiness Checklist",
    description: "Audit a branch before opening or merging a Pull Request.",
    category: "engineering",
    variables: [
      { name: "branch", label: "Branch or diff target", defaultValue: "current branch", required: false },
      {
        name: "test_scope",
        label: "Verification scope",
        defaultValue: "affected package builds, typecheck, and unit tests",
        required: false,
      },
    ],
    body: [
      "Audit {{branch}} for Pull Request readiness.",
      "",
      "Please check:",
      "1. Diff cleanliness (no unintended files, debug logs, or secrets).",
      "2. Architecture boundaries and protocol/type safety.",
      "3. Verification coverage for: {{test_scope}}.",
      "4. Summary of changes and any remaining risks or follow-ups.",
    ].join("\n"),
    source: "builtin",
  },
]);

const BUILTIN_BY_SLUG = new Map<string, PromptTemplate>(
  BUILTIN_PROMPT_TEMPLATES.map((t) => [t.name, t]),
);

export function isBuiltinPromptTemplateSlug(slug: string): boolean {
  return BUILTIN_BY_SLUG.has(slug.trim());
}

export function getBuiltinPromptTemplate(slug: string): PromptTemplate | null {
  const found = BUILTIN_BY_SLUG.get(slug.trim());
  if (!found) return null;
  return {
    ...found,
    variables: found.variables.map((v) => ({ ...v })),
  };
}
