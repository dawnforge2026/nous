import { createRequire } from "node:module";
import type { Command } from "commander";
import {
  defaultHubUrl,
  parseBoundedIntOption,
  resolveCliToken,
  type CliContext,
} from "../cli-helpers.js";

export interface NodeWebSocketLike {
  readonly readyState: number;
  on(event: "message", listener: (data: Buffer | ArrayBuffer | Buffer[]) => void): this;
  on(event: "open", listener: () => void): this;
  on(event: "close", listener: (code: number, reason: Buffer) => void): this;
  on(event: "error", listener: (err: Error) => void): this;
  once(event: "open", listener: () => void): this;
  once(event: "close", listener: (code: number, reason: Buffer) => void): this;
  once(event: "error", listener: (err: Error) => void): this;
  send(data: string): void;
  close(code?: number, data?: string): void;
}

type WebSocketConstructor = new (
  address: string,
  options?: { headers?: Record<string, string> },
) => NodeWebSocketLike;

async function loadWebSocketConstructor(): Promise<WebSocketConstructor> {
  const candidates = ["@nous/hub", "@nous/node-runtimes"];
  for (const pkg of candidates) {
    try {
      const entry = import.meta.resolve(pkg);
      const req = createRequire(entry);
      const loaded = req("ws") as { WebSocket?: WebSocketConstructor; default?: WebSocketConstructor } | WebSocketConstructor;
      const ctor =
        typeof loaded === "function"
          ? loaded
          : (loaded.WebSocket ?? loaded.default);
      if (typeof ctor === "function") {
        return ctor;
      }
    } catch {
      // try next candidate
    }
  }
  const direct = (await import("node:module")).createRequire(import.meta.url)("ws") as
    | { WebSocket?: WebSocketConstructor; default?: WebSocketConstructor }
    | WebSocketConstructor;
  const ctor =
    typeof direct === "function"
      ? direct
      : (direct.WebSocket ?? direct.default);
  if (typeof ctor !== "function") {
    throw new Error("Unable to load WebSocket client (`ws`)");
  }
  return ctor;
}

export function buildUiWsUrl(hubBaseUrl: string): string {
  const normalized = hubBaseUrl.replace(/\/+$/, "");
  if (normalized.startsWith("https://")) {
    return `wss://${normalized.slice("https://".length)}/ws/ui`;
  }
  if (normalized.startsWith("http://")) {
    return `ws://${normalized.slice("http://".length)}/ws/ui`;
  }
  if (normalized.startsWith("ws://") || normalized.startsWith("wss://")) {
    return `${normalized}/ws/ui`;
  }
  return `ws://${normalized}/ws/ui`;
}

function wsRawToString(raw: Buffer | ArrayBuffer | Buffer[]): string {
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf-8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf-8");
  return Buffer.from(raw).toString("utf-8");
}

interface RawSessionEvent {
  seq?: number;
  sessionId?: string;
  runId?: string;
  kind?: string;
  type?: string;
  payload?: Record<string, unknown>;
  createdAt?: number;
  timestamp?: number;
}

function extractEventKind(ev: RawSessionEvent): string {
  if (typeof ev.kind === "string" && ev.kind) return ev.kind;
  if (typeof ev.type === "string" && ev.type) return ev.type;
  return "unknown";
}

function extractPayloadText(payload: Record<string, unknown> | undefined): string {
  if (!payload) return "";
  for (const key of ["finalText", "text", "delta", "message", "error", "reason", "question", "title"] as const) {
    if (typeof payload[key] === "string" && payload[key]) {
      return String(payload[key]);
    }
  }
  return "";
}

function formatDurableTailEvent(ev: RawSessionEvent, showThinking: boolean): string | null {
  const kind = extractEventKind(ev);
  const p = ev.payload ?? {};
  const seqPrefix = typeof ev.seq === "number" ? `#${ev.seq} ` : "";

  if (kind === "thinking_delta" && !showThinking) {
    return null;
  }
  if (kind === "user_msg" || kind === "user_message") {
    return `${seqPrefix}[user] ${extractPayloadText(p)}`;
  }
  if (kind === "assistant_final") {
    return `${seqPrefix}[assistant] ${extractPayloadText(p)}`;
  }
  if (kind === "tool_call") {
    const name = String(p.name ?? p.toolName ?? p.title ?? "tool");
    const callId = p.callId ? ` (${String(p.callId)})` : "";
    return `${seqPrefix}[tool_call] ${name}${callId}`;
  }
  if (kind === "tool_result") {
    const name = String(p.name ?? p.toolName ?? p.callId ?? "tool");
    const status = p.isError || p.error ? "ERROR" : "ok";
    const summary = extractPayloadText(p).replace(/\s+/g, " ").slice(0, 120);
    return `${seqPrefix}[tool_result] ${name} [${status}]${summary ? ` ${summary}` : ""}`;
  }
  if (kind === "approval_req") {
    const id = String(p.approvalId ?? p.id ?? "");
    const title = String(p.toolTitle ?? p.toolName ?? p.summary ?? "");
    return `${seqPrefix}[approval_req] ${id}${title ? ` — ${title}` : ""}`;
  }
  if (kind === "decision_requested") {
    const id = String(p.decisionId ?? p.id ?? "");
    const q = String(p.question ?? p.title ?? "");
    return `${seqPrefix}[decision] ${id}${q ? ` — ${q}` : ""}`;
  }
  if (kind === "error") {
    const code = p.code ? `${String(p.code)}: ` : "";
    return `${seqPrefix}[error] ${code}${extractPayloadText(p) || "unknown error"}`;
  }
  if (kind === "cancelled") {
    return `${seqPrefix}[cancelled] ${extractPayloadText(p) || "turn cancelled"}`;
  }
  const text = extractPayloadText(p).replace(/\s+/g, " ").slice(0, 140);
  return `${seqPrefix}[${kind}]${text ? ` ${text}` : ""}`;
}

export interface SessionTailOptions {
  hubUrl: string;
  token?: string;
  sessionId: string;
  follow: boolean;
  tail: number;
  showThinking: boolean;
  asJson: boolean;
  hubApi: CliContext["hubApi"];
  write?: (chunk: string) => void;
  signal?: AbortSignal;
}

export async function runSessionTail(opts: SessionTailOptions): Promise<void> {
  const write = opts.write ?? ((chunk: string) => {
    process.stdout.write(chunk);
  });

  let lastSeenSeq = 0;
  let openDeltaLine = false;
  const flushDeltaLine = () => {
    if (openDeltaLine) {
      write("\n");
      openDeltaLine = false;
    }
  };

  // 1. Backfill recent persisted events
  if (opts.tail > 0) {
    const resp = (await opts.hubApi(
      `/api/v1/sessions/${encodeURIComponent(opts.sessionId)}/events?tail=${opts.tail}`,
    )) as { events?: RawSessionEvent[] } | RawSessionEvent[];
    const events = Array.isArray(resp) ? resp : Array.isArray(resp?.events) ? resp.events : [];
    for (const ev of events) {
      if (typeof ev.seq === "number" && ev.seq > lastSeenSeq) {
        lastSeenSeq = ev.seq;
      }
      const kind = extractEventKind(ev);
      if (kind === "thinking_delta" && !opts.showThinking) continue;
      if (opts.asJson) {
        write(
          `${JSON.stringify({
            scope: "backfill",
            sessionId: ev.sessionId ?? opts.sessionId,
            seq: ev.seq,
            runId: ev.runId,
            kind,
            type: kind,
            payload: ev.payload ?? {},
            createdAt: ev.createdAt,
          })}\n`,
        );
      } else {
        const formatted = formatDurableTailEvent(ev, opts.showThinking);
        if (formatted !== null) write(`${formatted}\n`);
      }
    }
  }

  if (!opts.follow) {
    return;
  }

  // 2. Connect to /ws/ui with Bearer header, attaching message listener BEFORE awaiting open!
  const WebSocketCtor = await loadWebSocketConstructor();
  const wsUrl = buildUiWsUrl(opts.hubUrl);
  const ws = new WebSocketCtor(wsUrl, {
    headers: opts.token ? { authorization: `Bearer ${opts.token}` } : undefined,
  });

  await new Promise<void>((resolvePromise, rejectPromise) => {
    let opened = false;
    let settled = false;

    const cleanupAndResolve = () => {
      if (settled) return;
      settled = true;
      flushDeltaLine();
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      opts.signal?.removeEventListener("abort", onAbort);
      resolvePromise();
    };

    const cleanupAndReject = (err: Error) => {
      if (settled) return;
      settled = true;
      flushDeltaLine();
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      opts.signal?.removeEventListener("abort", onAbort);
      rejectPromise(err);
    };

    const closeSocket = () => {
      try {
        ws.close(1000, "cli_exit");
      } catch {
        // ignore
      }
      cleanupAndResolve();
    };

    const onSignal = () => closeSocket();
    const onAbort = () => closeSocket();

    // CRITICAL (AGENTS.md Rule 5): attach message/error/close listeners BEFORE waiting for open!
    ws.on("message", (raw) => {
      let frame: { scope?: string; event?: Record<string, unknown>; syncSeq?: number; type?: string };
      try {
        frame = JSON.parse(wsRawToString(raw)) as {
          scope?: string;
          event?: Record<string, unknown>;
          syncSeq?: number;
          type?: string;
        };
      } catch {
        return;
      }

      if (frame.type === "pong" || frame.scope === "system") {
        return;
      }

      const ev = frame.event;
      if (!ev || typeof ev !== "object") return;

      if (frame.scope === "ephemeral") {
        const evSessionId = typeof ev.sessionId === "string" ? ev.sessionId : "";
        if (evSessionId !== opts.sessionId) return;

        const deltaObj =
          ev.delta && typeof ev.delta === "object" && !Array.isArray(ev.delta)
            ? (ev.delta as Record<string, unknown>)
            : ev;
        const deltaType = String(deltaObj.type ?? "");
        const text = typeof deltaObj.text === "string" ? deltaObj.text : "";

        if (deltaType === "thinking_delta" && !opts.showThinking) return;
        if (deltaType !== "text_delta" && deltaType !== "thinking_delta") return;
        if (!text) return;

        if (opts.asJson) {
          write(
            `${JSON.stringify({
              scope: "ephemeral",
              sessionId: evSessionId,
              runId: ev.runId,
              kind: deltaType,
              type: deltaType,
              text,
              timestamp: ev.timestamp ?? Date.now(),
            })}\n`,
          );
        } else if (deltaType === "thinking_delta") {
          flushDeltaLine();
          write(`[thinking] ${text}\n`);
        } else {
          write(text);
          openDeltaLine = !text.endsWith("\n");
        }
        return;
      }

      if (frame.scope === "durable") {
        const payload =
          ev.payload && typeof ev.payload === "object" && !Array.isArray(ev.payload)
            ? (ev.payload as Record<string, unknown>)
            : {};
        const evSessionId =
          typeof ev.sessionId === "string"
            ? ev.sessionId
            : typeof payload.sessionId === "string"
              ? payload.sessionId
              : "";
        if (evSessionId !== opts.sessionId) return;

        const seq = typeof ev.seq === "number" ? ev.seq : undefined;
        if (seq !== undefined) {
          if (seq <= lastSeenSeq) return;
          lastSeenSeq = seq;
        }

        const kind = extractEventKind(ev as RawSessionEvent);
        if (kind === "thinking_delta" && !opts.showThinking) return;

        if (opts.asJson) {
          write(
            `${JSON.stringify({
              scope: "durable",
              sessionId: evSessionId,
              seq,
              runId: ev.runId,
              kind,
              type: kind,
              payload,
              syncSeq: frame.syncSeq,
              createdAt: ev.createdAt ?? ev.timestamp ?? Date.now(),
            })}\n`,
          );
        } else {
          flushDeltaLine();
          const formatted = formatDurableTailEvent(
            { seq, sessionId: evSessionId, runId: typeof ev.runId === "string" ? ev.runId : undefined, kind, payload },
            opts.showThinking,
          );
          if (formatted !== null) write(`${formatted}\n`);
        }
      }
    });

    ws.on("error", (err) => {
      if (!opened) {
        cleanupAndReject(err instanceof Error ? err : new Error(String(err)));
      } else {
        cleanupAndResolve();
      }
    });

    ws.on("close", () => {
      cleanupAndResolve();
    });

    ws.once("open", () => {
      opened = true;
      ws.send(
        JSON.stringify({
          type: "subscribe",
          activeSessionId: opts.sessionId,
          ephemeralMode: "active_only",
        }),
      );
    });

    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    if (opts.signal) {
      if (opts.signal.aborted) {
        closeSocket();
      } else {
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }
    }
  });
}

export type WatchKindCategory =
  | "approvals"
  | "decisions"
  | "drafts"
  | "takeovers"
  | "failed_jobs"
  | "terminal_attention";

const ALL_WATCH_CATEGORIES: ReadonlySet<WatchKindCategory> = new Set([
  "approvals",
  "decisions",
  "drafts",
  "takeovers",
  "failed_jobs",
  "terminal_attention",
]);

export function parseWatchKinds(raw?: string): Set<WatchKindCategory> {
  if (!raw || !raw.trim() || raw.trim().toLowerCase() === "all") {
    return new Set(ALL_WATCH_CATEGORIES);
  }
  const out = new Set<WatchKindCategory>();
  for (const part of raw.split(",")) {
    const clean = part.trim().toLowerCase().replace(/-/g, "_");
    if (!clean) continue;
    if (clean === "all") return new Set(ALL_WATCH_CATEGORIES);
    if (!ALL_WATCH_CATEGORIES.has(clean as WatchKindCategory)) {
      throw new Error(
        `Invalid --kinds entry "${part.trim()}". Expected comma-separated values from: approvals,decisions,drafts,takeovers,failed_jobs,terminal_attention`,
      );
    }
    out.add(clean as WatchKindCategory);
  }
  return out.size > 0 ? out : new Set(ALL_WATCH_CATEGORIES);
}

export function classifyNeedsYouEvent(
  kind: string,
  payload: Record<string, unknown>,
): WatchKindCategory | null {
  if (kind === "approval_req" || kind === "approvals_updated" || kind === "approval_res") {
    return "approvals";
  }
  if (
    kind === "decision_requested" ||
    kind === "decision_answered" ||
    kind === "decision_dismissed" ||
    kind === "decisions_updated"
  ) {
    return "decisions";
  }
  if (kind === "draft_proposed" || kind === "draft_reviewed" || kind === "drafts_updated") {
    return "drafts";
  }
  if (kind === "browser_takeover_req" || kind === "browser_takeovers_updated") {
    return "takeovers";
  }
  if (kind === "terminal_attention_opened" || kind === "terminal_attention_updated") {
    return "terminal_attention";
  }
  if (
    kind === "error" ||
    kind === "failed_jobs_updated" ||
    kind === "jobs_auto_dismissed" ||
    (kind === "job_state" &&
      (payload.state === "failed" || payload.state === "stalled" || payload.status === "failed"))
  ) {
    return "failed_jobs";
  }
  return null;
}

function formatWatchAlertLine(
  category: WatchKindCategory,
  kind: string,
  sessionId: string | undefined,
  payload: Record<string, unknown>,
  useColor: boolean,
): string {
  const colorCode =
    category === "approvals"
      ? "\x1b[33m"
      : category === "decisions"
        ? "\x1b[36m"
        : category === "failed_jobs"
          ? "\x1b[31m"
          : category === "takeovers" || category === "terminal_attention"
            ? "\x1b[35m"
            : "\x1b[32m";
  const reset = useColor ? "\x1b[0m" : "";
  const badge = `${useColor ? colorCode : ""}[${category.toUpperCase()}:${kind}]${reset}`;
  const detail =
    extractPayloadText(payload) ||
    String(payload.toolTitle ?? payload.toolName ?? payload.draftId ?? payload.approvalId ?? payload.decisionId ?? payload.takeoverId ?? "");
  const sessPart = sessionId ? ` session=${sessionId}` : "";
  const detailPart = detail ? ` — ${detail.replace(/\s+/g, " ").slice(0, 140)}` : "";
  return `${badge}${sessPart}${detailPart}`;
}

export interface WatchOptions {
  hubUrl: string;
  token?: string;
  kinds: Set<WatchKindCategory>;
  asJson: boolean;
  write?: (chunk: string) => void;
  signal?: AbortSignal;
}

export async function runNeedsYouWatch(opts: WatchOptions): Promise<void> {
  const write = opts.write ?? ((chunk: string) => {
    process.stdout.write(chunk);
  });
  const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
  const WebSocketCtor = await loadWebSocketConstructor();
  const wsUrl = buildUiWsUrl(opts.hubUrl);
  const ws = new WebSocketCtor(wsUrl, {
    headers: opts.token ? { authorization: `Bearer ${opts.token}` } : undefined,
  });

  await new Promise<void>((resolvePromise, rejectPromise) => {
    let opened = false;
    let settled = false;

    const cleanupAndResolve = () => {
      if (settled) return;
      settled = true;
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      opts.signal?.removeEventListener("abort", onAbort);
      resolvePromise();
    };

    const cleanupAndReject = (err: Error) => {
      if (settled) return;
      settled = true;
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      opts.signal?.removeEventListener("abort", onAbort);
      rejectPromise(err);
    };

    const closeSocket = () => {
      try {
        ws.close(1000, "cli_exit");
      } catch {
        // ignore
      }
      cleanupAndResolve();
    };

    const onSignal = () => closeSocket();
    const onAbort = () => closeSocket();

    // CRITICAL (AGENTS.md Rule 5): attach listeners BEFORE awaiting open!
    ws.on("message", (raw) => {
      let frame: { scope?: string; event?: Record<string, unknown>; syncSeq?: number; type?: string };
      try {
        frame = JSON.parse(wsRawToString(raw)) as {
          scope?: string;
          event?: Record<string, unknown>;
          syncSeq?: number;
          type?: string;
        };
      } catch {
        return;
      }
      if (frame.type === "pong" || frame.scope !== "durable" || !frame.event) {
        return;
      }
      const ev = frame.event;
      const kind = extractEventKind(ev as RawSessionEvent);
      const payload =
        ev.payload && typeof ev.payload === "object" && !Array.isArray(ev.payload)
          ? (ev.payload as Record<string, unknown>)
          : {};
      const category = classifyNeedsYouEvent(kind, payload);
      if (!category || !opts.kinds.has(category)) {
        return;
      }
      const sessionId =
        typeof ev.sessionId === "string"
          ? ev.sessionId
          : typeof payload.sessionId === "string"
            ? payload.sessionId
            : undefined;
      const timestamp =
        typeof ev.createdAt === "number"
          ? ev.createdAt
          : typeof ev.timestamp === "number"
            ? ev.timestamp
            : Date.now();

      if (opts.asJson) {
        write(
          `${JSON.stringify({
            category,
            kind,
            ...(sessionId ? { sessionId } : {}),
            payload,
            timestamp,
            ...(frame.syncSeq !== undefined ? { syncSeq: frame.syncSeq } : {}),
          })}\n`,
        );
      } else {
        write(`${formatWatchAlertLine(category, kind, sessionId, payload, useColor)}\n`);
      }
    });

    ws.on("error", (err) => {
      if (!opened) {
        cleanupAndReject(err instanceof Error ? err : new Error(String(err)));
      } else {
        cleanupAndResolve();
      }
    });

    ws.on("close", () => {
      cleanupAndResolve();
    });

    ws.once("open", () => {
      opened = true;
      ws.send(
        JSON.stringify({
          type: "subscribe",
          ephemeralMode: "none",
        }),
      );
    });

    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    if (opts.signal) {
      if (opts.signal.aborted) {
        closeSocket();
      } else {
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }
    }
  });
}

export function registerTailWatchCommands(ctx: CliContext): void {
  const { program, hubApi } = ctx;

  const sessCmd: Command | undefined = program.commands.find((c) => c.name() === "session");
  if (sessCmd) {
    sessCmd
      .command("tail <sessionId>")
      .description("Backfill recent session events and optionally stream real-time updates over /ws/ui")
      .option("-f, --follow", "Stream real-time events via /ws/ui until interrupted", false)
      .option("--tail <n>", "Number of recent persisted events to backfill (0..1000)", "20")
      .option("--show-thinking", "Include thinking_delta chunks in output", false)
      .action(async (sessionId: string, opts) => {
        const g = program.opts<{ hub?: string; profile?: string; token?: string; json: boolean }>();
        const hubUrl = g.hub?.trim() || defaultHubUrl(g.profile);
        const token = resolveCliToken(g.token, g.profile);
        const tail = parseBoundedIntOption(String(opts.tail ?? "20"), "--tail", 0, 1000);
        await runSessionTail({
          hubUrl,
          token,
          sessionId: sessionId.trim(),
          follow: Boolean(opts.follow),
          tail,
          showThinking: Boolean(opts.showThinking),
          asJson: Boolean(g.json),
          hubApi,
        });
      });
  }

  program
    .command("watch")
    .description("Live-stream Needs You events (approvals, decisions, drafts, takeovers, failed jobs, terminal attention) via /ws/ui")
    .option(
      "--kinds <csv>",
      "Comma-separated categories: approvals,decisions,drafts,takeovers,failed_jobs,terminal_attention",
      "all",
    )
    .action(async (opts) => {
      const g = program.opts<{ hub?: string; profile?: string; token?: string; json: boolean }>();
      const hubUrl = g.hub?.trim() || defaultHubUrl(g.profile);
      const token = resolveCliToken(g.token, g.profile);
      const kinds = parseWatchKinds(opts.kinds);
      await runNeedsYouWatch({
        hubUrl,
        token,
        kinds,
        asJson: Boolean(g.json),
      });
    });
}
