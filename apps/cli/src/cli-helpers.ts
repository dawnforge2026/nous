import { Command } from "commander";
import { loadCredentialsEnvFile, loadProfile, normalizeRemotePathInput } from "./profiles.js";

export interface CliContext {
  program: Command;
  hubApi: (path: string, init?: RequestInit) => Promise<unknown>;
  json: () => boolean;
}

export function defaultHubUrl(profileName?: string): string {
  const explicitProfile = profileName?.trim();
  if (!explicitProfile && process.env.NOUS_HUB_URL?.trim()) {
    return process.env.NOUS_HUB_URL.trim();
  }
  const resolvedProfile = explicitProfile || process.env.NOUS_PROFILE?.trim();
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

export function resolveCliToken(explicitToken?: string, explicitProfile?: string): string | undefined {
  if (explicitToken?.trim()) return explicitToken.trim();
  const profileArg = explicitProfile?.trim();
  if (profileArg) {
    try {
      const cfg = loadProfile(profileArg);
      const creds = loadCredentialsEnvFile(cfg.paths.credentialsFile);
      if (creds.NOUS_API_TOKEN) return creds.NOUS_API_TOKEN;
    } catch {
      // Fall back to ambient env
    }
  }
  if (process.env.NOUS_API_TOKEN?.trim()) return process.env.NOUS_API_TOKEN.trim();
  if (process.env.NOUS_PROFILE?.trim()) {
    const cfg = loadProfile(process.env.NOUS_PROFILE.trim());
    const creds = loadCredentialsEnvFile(cfg.paths.credentialsFile);
    if (creds.NOUS_API_TOKEN) return creds.NOUS_API_TOKEN;
  }
  return undefined;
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
