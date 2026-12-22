export interface NodeSummary {
  id: string;
  name: string;
  platform: "linux" | "darwin" | "win32";
  arch: string;
  status: string;
  lastHeartbeat: number;
  capabilities: {
    acpProviders: string[];
    herdrCore: boolean;
    agentBrowser: boolean;
    osSandbox: string;
    cow: string;
  };
}

export interface BotSummary {
  id: string;
  name: string;
  defaultNodeId: string;
  defaultProvider: string;
  defaultModel: string;
  defaultEffort: string;
  permissionPolicy: string;
  homeDir: string;
}

export interface SessionSummary {
  id: string;
  botId: string;
  nodeId: string;
  provider: string;
  model: string;
  effort: string;
  generation: number;
  status: string;
  turnCount: number;
  totalInputTokens: number;
  totalCachedTokens: number;
  totalOutputTokens: number;
  createdAt: number;
  updatedAt: number;
}

export interface DurableEventRecord {
  seq: number;
  eventId: string;
  sessionId: string;
  turnIndex: number;
  generation: number;
  kind: string;
  payload: Record<string, unknown>;
  createdAt: number;
}

export interface SkillDraftRecord {
  id: string;
  kind: "skill" | "invariant" | "bot_blueprint";
  sourceSession: string;
  title: string;
  contentMd: string;
  status: "proposed" | "approved" | "rejected" | "applied";
  createdAt: number;
  reviewedAt?: number | null;
}

export interface ObservatoryOverview {
  generatedAt: number;
  tokens: {
    totalInput: number;
    totalCached: number;
    totalOutput: number;
    cacheHitRatio: number;
  };
  sessions: { total: number; byStatus: Record<string, number> };
  jobs: { total: number; byState: Record<string, number> };
  drafts: { proposed: number; applied: number; rejected: number };
  toolStats: Array<{
    toolName: string;
    calls: number;
    errors: number;
    avgDurationMs: number;
    maxDurationMs: number;
  }>;
  nodes: NodeSummary[];
}

export interface DiffLine {
  kind: "context" | "add" | "del" | "hunk" | "meta";
  lineNo: string;
  text: string;
}

export function defaultHubBaseUrl(): string {
  if (typeof window !== "undefined" && window.location.protocol.startsWith("http")) {
    return window.location.origin;
  }
  return "http://127.0.0.1:8787";
}

export function toWsUrl(baseUrl: string, path: string): string {
  const clean = baseUrl.replace(/\/$/, "");
  const wsBase = clean.replace(/^https:/, "wss:").replace(/^http:/, "ws:");
  return `${wsBase}${path.startsWith("/") ? path : `/${path}`}`;
}

/**
 * Scales browser `<canvas>` client pointer coordinates into exact remote Chrome
 * device pixels using the JPEG frame's `metadata.deviceWidth` & `deviceHeight`.
 */
export function scaleCanvasPoint(params: {
  clientX: number;
  clientY: number;
  rectLeft: number;
  rectTop: number;
  rectWidth: number;
  rectHeight: number;
  deviceWidth: number;
  deviceHeight: number;
}): { x: number; y: number } {
  if (params.rectWidth <= 0 || params.rectHeight <= 0) {
    return { x: 0, y: 0 };
  }
  const rx = Math.max(0, Math.min(1, (params.clientX - params.rectLeft) / params.rectWidth));
  const ry = Math.max(0, Math.min(1, (params.clientY - params.rectTop) / params.rectHeight));
  return {
    x: Math.round(rx * params.deviceWidth),
    y: Math.round(ry * params.deviceHeight),
  };
}

export function parseUnifiedDiff(rawDiff: string): DiffLine[] {
  if (!rawDiff.trim()) return [];
  const lines = rawDiff.split(/\r?\n/);
  const result: DiffLine[] = [];
  let lineNum = 0;

  for (const line of lines) {
    if (line.startsWith("@@")) {
      const m = /\+(\d+)/.exec(line);
      lineNum = m ? Number(m[1]) - 1 : 0;
      result.push({ kind: "hunk", lineNo: "@@", text: line });
    } else if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git") || line.startsWith("index ")) {
      result.push({ kind: "meta", lineNo: "", text: line });
    } else if (line.startsWith("+")) {
      lineNum += 1;
      result.push({ kind: "add", lineNo: String(lineNum), text: line });
    } else if (line.startsWith("-")) {
      result.push({ kind: "del", lineNo: "-", text: line });
    } else {
      lineNum += 1;
      result.push({ kind: "context", lineNo: String(lineNum), text: line });
    }
  }
  return result;
}

export async function hubFetch<T>(
  baseUrl: string,
  path: string,
  init?: RequestInit,
): Promise<T> {
  const res = await fetch(`${baseUrl.replace(/\/$/, "")}${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    const errObj = json as { message?: string; error?: string };
    throw new Error(errObj.message ?? errObj.error ?? `HTTP ${res.status}`);
  }
  return json as T;
}
