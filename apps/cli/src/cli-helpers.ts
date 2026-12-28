import { Command } from "commander";
import {
  loadCredentialsEnvFile,
  loadProfile,
  normalizeRemotePathInput,
  readCurrentProfileName,
} from "./profiles.js";

export interface CliContext {
  program: Command;
  hubApi: (path: string, init?: RequestInit) => Promise<unknown>;
  json: () => boolean;
}

export type CliTokenSource = "flag" | "env" | "profile_credentials" | "none";

export function resolveEffectiveProfileName(explicitProfile?: string): string | undefined {
  const explicit = explicitProfile?.trim();
  if (explicit) return explicit;
  const envProfile = process.env.NOUS_PROFILE?.trim();
  if (envProfile) return envProfile;
  return readCurrentProfileName() ?? undefined;
}

export function defaultHubUrl(profileName?: string): string {
  const explicitProfile = profileName?.trim();
  if (!explicitProfile && process.env.NOUS_HUB_URL?.trim()) {
    return process.env.NOUS_HUB_URL.trim();
  }
  const resolvedProfile =
    explicitProfile || process.env.NOUS_PROFILE?.trim() || readCurrentProfileName() || undefined;
  if (resolvedProfile) {
    try {
      const cfg = loadProfile(resolvedProfile);
      const rawHost = cfg.hub.host.trim();
      const connectHost =
        !rawHost || rawHost === "0.0.0.0" || rawHost === "::" || rawHost === "[::]"
          ? "127.0.0.1"
          : rawHost;
      return `http://${connectHost}:${cfg.hub.port}`;
    } catch {
      // Fall back below if profile config cannot be read
    }
  }
  if (process.env.NOUS_HUB_URL?.trim()) {
    return process.env.NOUS_HUB_URL.trim();
  }
  return "http://127.0.0.1:8787";
}

export function resolveCliTokenWithSource(
  explicitToken?: string,
  explicitProfile?: string,
): { token?: string; source: CliTokenSource; profile?: string } {
  const activeProfile = resolveEffectiveProfileName(explicitProfile);
  if (explicitToken?.trim()) {
    return { token: explicitToken.trim(), source: "flag", profile: activeProfile };
  }
  const profileArg = explicitProfile?.trim();
  if (profileArg) {
    try {
      const cfg = loadProfile(profileArg);
      const creds = loadCredentialsEnvFile(cfg.paths.credentialsFile);
      if (creds.NOUS_API_TOKEN) {
        return { token: creds.NOUS_API_TOKEN, source: "profile_credentials", profile: profileArg };
      }
    } catch {
      // Fall back to ambient env
    }
  }
  if (process.env.NOUS_API_TOKEN?.trim()) {
    return { token: process.env.NOUS_API_TOKEN.trim(), source: "env", profile: activeProfile };
  }
  const fallbackProfile = process.env.NOUS_PROFILE?.trim() || readCurrentProfileName() || undefined;
  if (fallbackProfile) {
    try {
      const cfg = loadProfile(fallbackProfile);
      const creds = loadCredentialsEnvFile(cfg.paths.credentialsFile);
      if (creds.NOUS_API_TOKEN) {
        return {
          token: creds.NOUS_API_TOKEN,
          source: "profile_credentials",
          profile: fallbackProfile,
        };
      }
    } catch {
      // Ignore unreadable default profile
    }
  }
  return { source: "none", profile: activeProfile };
}

export function resolveCliToken(explicitToken?: string, explicitProfile?: string): string | undefined {
  return resolveCliTokenWithSource(explicitToken, explicitProfile).token;
}

export async function apiJson(
  hubUrl: string,
  path: string,
  init?: RequestInit,
  token?: string,
  opts?: { profile?: string; timeoutMs?: number },
): Promise<unknown> {
  const bearer = resolveCliToken(token, opts?.profile);
  const timeoutMs = opts?.timeoutMs ?? 30_000;
  const signal =
    init?.signal ?? (timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined);
  const res = await fetch(`${hubUrl.replace(/\/$/, "")}${path}`, {
    ...init,
    ...(signal ? { signal } : {}),
    headers: {
      "content-type": "application/json",
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${JSON.stringify(data)}`);
  }
  return data;
}

export function parseNonNegativeIntOption(raw: string, flagName: string): number {
  const trimmed = String(raw).trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${flagName} "${raw}": must be a non-negative integer.`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid ${flagName} "${raw}": must be a non-negative integer.`);
  }
  return value;
}

export function parseBoundedIntOption(
  raw: string,
  flagName: string,
  min: number,
  max: number,
): number {
  const trimmed = String(raw).trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${flagName} "${raw}": must be an integer between ${min} and ${max}.`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${flagName} "${raw}": must be an integer between ${min} and ${max}.`);
  }
  return value;
}

export function parseFiniteNumberOption(raw: string, flagName: string): number {
  const trimmed = String(raw).trim();
  if (!trimmed) {
    throw new Error(`Invalid ${flagName} "${raw}": must be a finite number.`);
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value)) {
    throw new Error(`Invalid ${flagName} "${raw}": must be a finite number.`);
  }
  return value;
}

export function parseDesktopCuaBoundsOption(raw: string): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  const parts = String(raw)
    .split(",")
    .map((entry) => entry.trim());
  if (parts.length !== 4 || parts.some((entry) => entry.length === 0)) {
    throw new Error(
      `Invalid --bounds "${raw}": expected 4 comma-separated numbers "x,y,width,height".`,
    );
  }
  const nums = parts.map((entry) => Number(entry));
  if (nums.some((n) => !Number.isFinite(n))) {
    throw new Error(
      `Invalid --bounds "${raw}": expected 4 finite numbers "x,y,width,height".`,
    );
  }
  const [x, y, width, height] = nums as [number, number, number, number];
  if (width < 0 || height < 0) {
    throw new Error(
      `Invalid --bounds "${raw}": width and height must be non-negative.`,
    );
  }
  return { x, y, width, height };
}

export function collectBrowserFiles(raw: string, previous?: string[]): string[] {
  const next = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => normalizeRemotePathInput(entry));
  return [...(previous ?? []), ...next];
}

function padCol(val: string, width: number): string {
  return val.length >= width ? `${val.slice(0, Math.max(1, width - 1))} ` : val.padEnd(width, " ");
}

function formatHumanReadableOutput(data: unknown): string | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return null;
  }
  const obj = data as Record<string, unknown>;

  // 1. `nous doctor` report
  if (
    Array.isArray(obj.checks) &&
    typeof obj.platform === "string" &&
    typeof obj.nodeVersion === "string" &&
    typeof obj.healthy === "boolean"
  ) {
    const lines = [
      `Nous Doctor (${obj.platform}/${String(obj.arch ?? "")}, Node ${obj.nodeVersion}, Sandbox: ${String(obj.osSandbox ?? "none")}) — ${obj.healthy ? "HEALTHY" : "UNHEALTHY"}`,
    ];
    for (const raw of obj.checks as Array<Record<string, unknown>>) {
      const status = String(raw.status ?? "warn").toUpperCase().padEnd(7, " ");
      const name = padCol(String(raw.name ?? ""), 16);
      const ver = raw.detectedVersion ? String(raw.detectedVersion) : "-";
      const extra = raw.note ? ` — ${String(raw.note)}` : raw.path ? ` (${String(raw.path)})` : "";
      lines.push(`  [${status}] ${name} ${ver}${extra}`);
    }
    return lines.join("\n");
  }

  // 2. `nous nodes list`
  if (Array.isArray(obj.nodes) && Object.keys(obj).length <= 3) {
    const nodes = obj.nodes as Array<Record<string, unknown>>;
    if (nodes.length === 0) return "No nodes registered.";
    const lines = [`Nodes (${nodes.length}):`];
    for (const n of nodes) {
      const caps = (n.capabilities ?? {}) as Record<string, unknown>;
      const providers = Array.isArray(caps.acpProviders)
        ? (caps.acpProviders as string[]).join(",")
        : "";
      lines.push(
        `  ${padCol(String(n.id ?? ""), 24)} ${padCol(String(n.status ?? "unknown"), 10)} ${padCol(`${String(n.platform ?? "?")}/${String(n.arch ?? "?")}`, 14)} ${providers || "-"}`,
      );
    }
    return lines.join("\n");
  }

  // 3. `nous bots list`
  if (Array.isArray(obj.bots) && Object.keys(obj).length <= 3) {
    const bots = obj.bots as Array<Record<string, unknown>>;
    if (bots.length === 0) return "No bots configured.";
    const lines = [`Bots (${bots.length}):`];
    for (const b of bots) {
      const modelSpec = `${String(b.defaultProvider ?? "?")}/${String(b.defaultModel ?? "?")}`;
      lines.push(
        `  ${padCol(String(b.id ?? ""), 20)} ${padCol(String(b.name ?? ""), 20)} ${padCol(modelSpec, 28)} ${String(b.permissionPolicy ?? "")}`,
      );
    }
    return lines.join("\n");
  }

  // 4. `nous sessions list`
  if (Array.isArray(obj.sessions) && Object.keys(obj).length <= 4) {
    const sessions = obj.sessions as Array<Record<string, unknown>>;
    if (sessions.length === 0) return "No sessions found.";
    const lines = [`Sessions (${sessions.length}):`];
    for (const s of sessions) {
      const flags = [s.pinned ? "pinned" : "", s.archived ? "archived" : ""]
        .filter(Boolean)
        .join(",");
      const title = String(s.title ?? s.lastUserMessagePreview ?? s.botId ?? "").replace(/\s+/g, " ");
      lines.push(
        `  ${padCol(String(s.id ?? ""), 22)} ${padCol(String(s.status ?? ""), 12)} ${flags ? `[${flags}] ` : ""}${title.slice(0, 80)}`,
      );
    }
    return lines.join("\n");
  }

  // 5. `nous inbox`
  if (
    typeof obj.counts === "object" &&
    obj.counts !== null &&
    ("approvals" in obj || "decisions" in obj || "drafts" in obj || "items" in obj)
  ) {
    const counts = obj.counts as Record<string, unknown>;
    const summaryPairs = Object.entries(counts)
      .map(([k, v]) => `${k}=${String(v)}`)
      .join(", ");
    const lines = [`Needs You Inbox (${summaryPairs || "empty"}):`];
    const sections: Array<[string, unknown]> = [
      ["Decisions", obj.decisions],
      ["Approvals", obj.approvals],
      ["Browser Takeovers", obj.takeovers ?? obj.browserTakeovers],
      ["Terminal Attention", obj.terminalAttention],
      ["Skill Drafts", obj.drafts],
      ["Offline Nodes", obj.offlineNodes],
      ["Failed Jobs", obj.failedJobs],
    ];
    let anyItems = false;
    for (const [label, list] of sections) {
      if (!Array.isArray(list) || list.length === 0) continue;
      anyItems = true;
      lines.push(`  ${label} (${list.length}):`);
      for (const item of list as Array<Record<string, unknown>>) {
        const id = String(item.id ?? item.approvalId ?? item.decisionId ?? item.nodeId ?? "");
        const desc = String(item.title ?? item.summary ?? item.question ?? item.toolTitle ?? item.error ?? "").slice(0, 90);
        lines.push(`    - ${id}${desc ? `: ${desc}` : ""}`);
      }
    }
    if (!anyItems) {
      lines.push("  All clear — no pending items.");
    }
    return lines.join("\n");
  }

  // 5b. `nous doctor --fix` / extended doctor report
  if (
    typeof obj.ok === "boolean" &&
    typeof obj.before === "object" &&
    obj.before !== null &&
    typeof obj.after === "object" &&
    obj.after !== null &&
    Array.isArray(obj.actionsTaken)
  ) {
    const after = obj.after as Record<string, unknown>;
    const actions = obj.actionsTaken as Array<Record<string, unknown>>;
    const lines = [`Nous Doctor Repair — ${obj.ok ? "OK" : "ISSUES REMAIN"}`];
    if (actions.length === 0) {
      lines.push("  Actions: none needed");
    } else {
      lines.push(`  Actions Taken (${actions.length}):`);
      for (const a of actions) {
        lines.push(
          `    - [${String(a.status ?? "ok").toUpperCase()}] ${String(a.action ?? "")} ${String(a.target ?? "")}${a.detail ? ` — ${String(a.detail)}` : ""}`,
        );
      }
    }
    const afterDoctor = after.doctor as Record<string, unknown> | undefined;
    if (afterDoctor) {
      const sub = formatHumanReadableOutput(afterDoctor);
      if (sub) lines.push(sub);
    }
    const afterProfile = after.profile as Record<string, unknown> | undefined;
    if (afterProfile) {
      lines.push(
        `  Profile (${String(afterProfile.profile ?? "-")}): ${afterProfile.ok ? "OK" : "ISSUES"}`,
      );
      if (Array.isArray(afterProfile.issues)) {
        for (const issue of afterProfile.issues as string[]) {
          lines.push(`    ! ${issue}`);
        }
      }
    }
    const afterHub = after.hub as Record<string, unknown> | undefined;
    if (afterHub && afterHub.checked) {
      lines.push(
        `  Hub (${String(afterHub.hubUrl ?? "")}): ${afterHub.reachable ? "REACHABLE" : "UNREACHABLE"}, health=${String(afterHub.healthOk)}, auth=${String(afterHub.authenticated)}`,
      );
    }
    return lines.join("\n");
  }

  // 5c. `nous auth status`
  if (
    typeof obj.authenticated === "boolean" &&
    typeof obj.hubUrl === "string" &&
    typeof obj.tokenSource === "string"
  ) {
    return [
      `Auth Status: ${obj.authenticated ? "AUTHENTICATED" : "UNAUTHENTICATED"}`,
      `  Hub URL:      ${obj.hubUrl}`,
      `  Profile:      ${String(obj.profile ?? "(none)")}`,
      `  Token Source: ${obj.tokenSource}`,
      ...(obj.error ? [`  Error:        ${String(obj.error)}`] : []),
    ].join("\n");
  }

  // 6. `nous search` (grouped global or history hits)
  if (Array.isArray(obj.hits) && !("workstream" in obj)) {
    const hits = obj.hits as Array<Record<string, unknown>>;
    if (hits.length === 0) return "No search hits found.";
    const grouped = new Map<string, Array<Record<string, unknown>>>();
    for (const h of hits) {
      const group = String(h.type ?? (h.workstreamId && !h.sessionId ? "workstream" : "result"));
      const bucket = grouped.get(group) ?? [];
      bucket.push(h);
      grouped.set(group, bucket);
    }
    const lines = [`Search Hits (${hits.length}):`];
    for (const [group, items] of grouped.entries()) {
      lines.push(`  ${group} (${items.length}):`);
      for (const item of items) {
        const id = String(item.sessionId ?? item.workstreamId ?? item.id ?? "");
        const title = String(item.title ?? item.slug ?? "").replace(/\s+/g, " ");
        const snippet = String(item.snippet ?? item.content ?? "")
          .replace(/<\/?mark>/g, "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 110);
        lines.push(`    - ${padCol(id, 22)} ${title ? `${title.slice(0, 42)} — ` : ""}${snippet}`);
      }
    }
    return lines.join("\n");
  }

  // 7. `nous memory list`
  if (Array.isArray(obj.cards) && typeof obj.quotas === "object" && obj.quotas !== null) {
    const cards = obj.cards as Array<Record<string, unknown>>;
    const quotas = obj.quotas as { global?: { used?: number; limit?: number } };
    if (cards.length === 0) {
      const gq = quotas.global ? ` (global ${quotas.global.used ?? 0}/${quotas.global.limit ?? "?"})` : "";
      return `No memory cards found${gq}.`;
    }
    const lines = [`Memory Cards (${cards.length}):`];
    lines.push(`  ${padCol("SCOPE", 18)} ${padCol("CATEGORY", 12)} ${padCol("KEY", 24)} SUMMARY`);
    for (const c of cards) {
      const scopeDisp =
        c.scope === "global"
          ? "global"
          : `${String(c.scope ?? "")}:${String(c.scopeLabel ?? c.scopeId ?? "")}`;
      const flags = [c.isExpired ? "expired" : "", c.isStale ? "stale" : ""].filter(Boolean).join(",");
      const summary = String(c.summary ?? "").replace(/\s+/g, " ").slice(0, 72);
      lines.push(
        `  ${padCol(scopeDisp, 18)} ${padCol(String(c.category ?? ""), 12)} ${padCol(String(c.key ?? ""), 24)} ${flags ? `[${flags}] ` : ""}${summary}`,
      );
    }
    return lines.join("\n");
  }

  // 8. `nous approvals list`
  if (Array.isArray(obj.approvals) && !("counts" in obj) && Object.keys(obj).length <= 3) {
    const approvals = obj.approvals as Array<Record<string, unknown>>;
    if (approvals.length === 0) return "No pending approvals.";
    const lines = [`Pending Approvals (${approvals.length}):`];
    for (const a of approvals) {
      const id = String(a.id ?? a.approvalId ?? "");
      const sess = String(a.sessionId ?? "");
      const tool = String(a.toolTitle ?? a.toolName ?? a.kind ?? "");
      const rule = a.matchedRule ? ` [${String(a.matchedRule)}]` : "";
      lines.push(`  ${padCol(id, 22)} ${padCol(sess, 22)} ${tool.slice(0, 56)}${rule}`);
    }
    return lines.join("\n");
  }

  // 9. `nous decisions list`
  if (Array.isArray(obj.decisions) && !("counts" in obj) && Object.keys(obj).length <= 3) {
    const decisions = obj.decisions as Array<Record<string, unknown>>;
    if (decisions.length === 0) return "No decisions found.";
    const lines = [`Decisions (${decisions.length}):`];
    for (const d of decisions) {
      const id = String(d.id ?? d.decisionId ?? "");
      const status = String(d.status ?? "");
      const sess = String(d.sessionId ?? "");
      const q = String(d.question ?? d.title ?? "").replace(/\s+/g, " ").slice(0, 68);
      const optCount = Array.isArray(d.options) ? ` (${d.options.length} opts)` : "";
      lines.push(`  ${padCol(id, 20)} ${padCol(status, 12)} ${padCol(sess, 20)} ${q}${optCount}`);
    }
    return lines.join("\n");
  }

  // 10. `nous projects list`
  if (Array.isArray(obj.projects) && Object.keys(obj).length <= 3) {
    const projects = obj.projects as Array<Record<string, unknown>>;
    if (projects.length === 0) return "No projects registered.";
    const lines = [`Projects (${projects.length}):`];
    for (const p of projects) {
      lines.push(
        `  ${padCol(String(p.id ?? ""), 20)} ${padCol(String(p.name ?? ""), 20)} ${padCol(String(p.nodeId ?? ""), 18)} ${padCol(String(p.defaultBranch ?? "main"), 12)} ${String(p.repoPath ?? "")}`,
      );
    }
    return lines.join("\n");
  }

  // 11. `nous workstreams list`
  if (Array.isArray(obj.workstreams) && Object.keys(obj).length <= 3) {
    const workstreams = obj.workstreams as Array<Record<string, unknown>>;
    if (workstreams.length === 0) return "No workstreams found.";
    const lines = [`Workstreams (${workstreams.length}):`];
    for (const w of workstreams) {
      const counts = `s=${String(w.activeSessionCount ?? w.sessionCount ?? 0)} d=${String(w.docCount ?? 0)} wt=${String(w.worktreeCount ?? 0)}`;
      lines.push(
        `  ${padCol(String(w.id ?? ""), 20)} ${padCol(String(w.status ?? ""), 10)} ${padCol(String(w.phase ?? "-"), 16)} ${padCol(counts, 18)} ${String(w.title ?? "").slice(0, 56)}`,
      );
    }
    return lines.join("\n");
  }

  // 12. `nous cron list`
  if (Array.isArray(obj.jobs) && Object.keys(obj).length <= 3) {
    const jobs = obj.jobs as Array<Record<string, unknown>>;
    if (jobs.length === 0) return "No scheduled cron jobs or wakeups.";
    const lines = [`Cron Jobs (${jobs.length}):`];
    for (const j of jobs) {
      const mode = String(j.scheduleMode ?? "recurring");
      const state = j.enabled === false ? "disabled" : String(j.status ?? "enabled");
      const sched =
        mode === "once"
          ? (j.runAt ? new Date(Number(j.runAt)).toISOString() : "once")
          : `${String(j.cronExpr ?? "")}${j.timezone ? ` (${String(j.timezone)})` : ""}`;
      lines.push(
        `  ${padCol(String(j.id ?? ""), 20)} ${padCol(mode, 10)} ${padCol(state, 10)} ${padCol(sched, 28)} ${String(j.name ?? "").slice(0, 44)}`,
      );
    }
    return lines.join("\n");
  }

  // 13. `nous providers quota`
  if (Array.isArray(obj.readings) && Array.isArray(obj.nodeStatuses)) {
    const readings = obj.readings as Array<Record<string, unknown>>;
    if (readings.length === 0) return "No provider quota readings available.";
    const lines = [`Provider Quota (${readings.length} readings):`];
    for (const r of readings) {
      const nodeLabel = String(r.nodeName ?? r.nodeId ?? "");
      const provider = String(r.displayName ?? r.provider ?? "");
      const status = String(r.status ?? "unknown");
      const windows = Array.isArray(r.windows) ? (r.windows as Array<Record<string, unknown>>) : [];
      const winSummary = windows
        .slice(0, 3)
        .map((w) => {
          const pct =
            typeof w.remainingPercent === "number"
              ? `${Math.round(w.remainingPercent)}% left`
              : typeof w.usedPercent === "number"
                ? `${Math.round(w.usedPercent)}% used`
                : w.limitAmount !== undefined && w.remainingAmount !== undefined
                  ? `${String(w.remainingAmount)}/${String(w.limitAmount)}${w.unit ? ` ${String(w.unit)}` : ""}`
                  : "";
          return `${String(w.label ?? "win")}${pct ? `=${pct}` : ""}`;
        })
        .join(", ");
      const note = r.lastError ? ` (err: ${String(r.lastError).slice(0, 40)})` : r.reason ? ` (${String(r.reason)})` : "";
      lines.push(
        `  ${padCol(nodeLabel, 18)} ${padCol(provider, 20)} ${padCol(status, 12)} ${winSummary || "-"}${note}`,
      );
    }
    return lines.join("\n");
  }

  return null;
}

export function printOut(data: unknown, asJson: boolean): void {
  if (asJson) {
    console.log(JSON.stringify(data, null, 2));
  } else if (typeof data === "string") {
    console.log(data);
  } else {
    const formatted = formatHumanReadableOutput(data);
    if (formatted !== null) {
      console.log(formatted);
    } else {
      console.log(JSON.stringify(data, null, 2));
    }
  }
}

export const splitCsv = (val?: string) =>
  val !== undefined
    ? val
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;

export const parseTokenBudgetOption = (raw: string): number => {
  const trimmed = String(raw).trim();
  if (!trimmed) {
    throw new Error(`Invalid --token-budget "${raw}": must be a non-negative integer (0 = unlimited).`);
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid --token-budget "${raw}": must be a non-negative integer (0 = unlimited).`);
  }
  return value;
};

export const parseOptionIds = (raw: string[] | undefined): string[] => {
  if (!raw || raw.length === 0) return [];
  const out: string[] = [];
  for (const entry of raw) {
    for (const part of String(entry).split(",")) {
      const clean = part.trim();
      if (clean && !out.includes(clean)) out.push(clean);
    }
  }
  return out;
};

export const parseDelayDurationSeconds = (raw: string): number => {
  const trimmed = raw.trim().toLowerCase();
  const match = /^(\d+(?:\.\d+)?)\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|day|days)?$/.exec(trimmed);
  if (!match) {
    throw new Error(
      `Invalid duration "${raw}". Use formats like 30s, 5m, 2h, 1d, or plain seconds (e.g. 120).`,
    );
  }
  const num = Number(match[1]);
  const unit = match[2] ?? "s";
  const multiplier = unit.startsWith("d")
    ? 86_400
    : unit.startsWith("h")
      ? 3_600
      : unit.startsWith("m")
        ? 60
        : 1;
  const seconds = Math.round(num * multiplier);
  if (!Number.isFinite(seconds) || seconds < 1 || seconds > 604_800) {
    throw new Error(`Duration "${raw}" resolves to ${seconds}s; must be between 1s and 7d (604800s).`);
  }
  return seconds;
};

export const assertHttpOrHttpsUrl = (rawUrl: string, contextLabel: string): void => {
  const parsedUrl = new URL(rawUrl);
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error(
      `Invalid ${contextLabel}: scheme "${parsedUrl.protocol}" is not allowed; only http:// and https:// URLs are permitted.`,
    );
  }
};

export async function resolveOnlineNodeId(
  hubApi: CliContext["hubApi"],
  explicitNodeId?: string,
  preferredCapability?: (capabilities?: {
    agentBrowser?: boolean;
    desktopCua?: { available?: boolean };
  }) => boolean,
): Promise<string> {
  if (explicitNodeId?.trim()) return explicitNodeId.trim();
  if (process.env.NOUS_NODE_ID?.trim()) return process.env.NOUS_NODE_ID.trim();
  const res = (await hubApi("/api/v1/nodes")) as {
    nodes?: Array<{
      id: string;
      status?: string;
      capabilities?: {
        agentBrowser?: boolean;
        desktopCua?: { available?: boolean };
      };
    }>;
  };
  const nodes = Array.isArray(res?.nodes) ? res.nodes : [];
  const online = nodes.filter((n) => n.status === "online");
  if (online.length === 1) {
    return online[0]!.id;
  }
  if (online.length > 1) {
    if (preferredCapability) {
      const capable = online.filter((n) => preferredCapability(n.capabilities));
      if (capable.length === 1) {
        return capable[0]!.id;
      }
    }
    throw new Error(
      `Multiple online nodes available (${online.map((n) => n.id).join(", ")}). Pass --node <nodeId>.`,
    );
  }
  throw new Error("No online nodes found on Hub. Start a node or pass --node <nodeId>.");
}
