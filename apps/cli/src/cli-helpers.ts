import { Command } from "commander";
import { loadCredentialsEnvFile, loadProfile, normalizeRemotePathInput } from "./profiles.js";

export interface CliContext {
  program: Command;
  hubApi: (path: string, init?: RequestInit) => Promise<unknown>;
  json: () => boolean;
}

export function defaultHubUrl(): string {
  return process.env.NOUS_HUB_URL ?? "http://127.0.0.1:8787";
}

export function resolveCliToken(explicitToken?: string): string | undefined {
  if (explicitToken?.trim()) return explicitToken.trim();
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
): Promise<unknown> {
  const bearer = resolveCliToken(token);
  const res = await fetch(`${hubUrl.replace(/\/$/, "")}${path}`, {
    ...init,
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

export function printOut(data: unknown, asJson: boolean): void {
  if (asJson) {
    console.log(JSON.stringify(data, null, 2));
  } else if (typeof data === "string") {
    console.log(data);
  } else {
    console.log(JSON.stringify(data, null, 2));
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
