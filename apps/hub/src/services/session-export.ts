import { GuardrailError, redactContinuitySecrets, type SessionRecord } from "@nous/core-engine";
import { redactSecrets, redactUnknownPayload } from "@nous/knowledge";
import {
  computeTokenQuadrant,
  estimateTokenCostUsd,
  roundUsd,
  SessionExportFormatSchema,
  type SessionExportFormat,
  type TokenQuadrant,
} from "@nous/protocol";
import type { HubContext } from "../context.js";
import { renderSessionHtmlReport } from "./session-export-html.js";

export { HTML_REPORT_CSP, escapeHtml, renderMarkdownToSafeHtml, renderSessionHtmlReport } from "./session-export-html.js";

export interface ExportedSessionMetadata {
  sessionId: string;
  generationIndex: number;
  title: string | null;
  botId: string;
  botName: string;
  nodeId: string;
  provider: string;
  model: string;
  branchName: string | null;
  status: string;
  turnCount: number;
  stepCount: number;
  tokens: TokenQuadrant;
  estimatedCostUsd: number | null;
  rolledOverTo: string | null;
  rolloverReason: string | null;
  continuityBrief: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ExportedAuditEvent {
  sessionId: string;
  generation: number;
  generationIndex: number;
  seq: number;
  turnIndex: number;
  kind: string;
  createdAt: number;
  durationMs: number | null;
  payload: unknown;
}

export interface SessionExportResult {
  format: SessionExportFormat;
  contentType: string;
  filename: string;
  body: string;
}

function sanitizeFilenameSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^_+|_+$/g, "");
  return cleaned.slice(0, 80) || "session";
}

const EXTCB_TOKEN_RE = /\bextcb_[A-Za-z0-9_-]{8,}\b/gi;

function redactTextSafe(value: string | null | undefined): string {
  if (!value) return "";
  return redactContinuitySecrets(redactSecrets(value)).replace(EXTCB_TOKEN_RE, "[REDACTED_SECRET]");
}

function redactPayloadDeep(value: unknown, depth = 0): unknown {
  if (depth > 16 || value === null || value === undefined) return value;
  if (typeof value === "string") return redactTextSafe(value);
  if (Array.isArray(value)) return value.map((item) => redactPayloadDeep(item, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactPayloadDeep(v, depth + 1);
    }
    return out;
  }
  return value;
}

function formatUsdLabel(usd: number | null): string {
  if (usd === null) return "N/A (unknown model pricing)";
  return `$${usd.toFixed(6)}`;
}

/**
 * Generates a secret-redacted session export (`markdown`, `jsonl`, `trace_bundle`, or `html_report`)
 * for either a single session or its full ordered rollover generation chain.
 */
export function buildSessionExport(
  ctx: HubContext,
  params: {
    sessionId: string;
    format?: string;
    includeRolloverChain?: boolean;
  },
): SessionExportResult {
  const format = SessionExportFormatSchema.parse(params.format ?? "markdown");
  const includeRolloverChain = params.includeRolloverChain !== false;

  const baseSession = ctx.orchestrator.getSession(params.sessionId);
  if (!baseSession) {
    throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${params.sessionId}`);
  }

  const orderedSessions: Array<{
    session: SessionRecord;
    generationIndex: number;
    rolloverReason: string | null;
    continuityBrief: string | null;
  }> = [];

  if (includeRolloverChain) {
    const chain = ctx.orchestrator.getSessionRolloverChain(params.sessionId);
    for (const gen of chain.generations) {
      const rec = ctx.orchestrator.getSession(gen.sessionId);
      if (!rec) continue;
      orderedSessions.push({
        session: ctx.services.turnLifecycle.mergeLiveSessionUsage(rec),
        generationIndex: gen.generationIndex,
        rolloverReason: gen.rolloverReason ?? null,
        continuityBrief: gen.continuityBrief ?? rec.continuityBrief ?? null,
      });
    }
  } else {
    orderedSessions.push({
      session: ctx.services.turnLifecycle.mergeLiveSessionUsage(baseSession),
      generationIndex: 1,
      rolloverReason: null,
      continuityBrief: baseSession.continuityBrief ?? null,
    });
  }

  const exportedAt = Date.now();
  const botNameCache = new Map<string, string>();
  const resolveBotName = (botId: string): string => {
    if (!botNameCache.has(botId)) {
      botNameCache.set(botId, ctx.orchestrator.getBot(botId)?.name ?? botId);
    }
    return botNameCache.get(botId)!;
  };

  let totalGrossInput = 0;
  let totalCachedInput = 0;
  let totalOutput = 0;
  let totalEstimatedUsd = 0;
  let hasKnownCost = false;

  const sessionsMeta: ExportedSessionMetadata[] = [];
  const allEvents: ExportedAuditEvent[] = [];
  const checkpoints: Array<{
    sessionId: string;
    generationIndex: number;
    turnIndex: number;
    seq: number;
    createdAt: number;
    payload: unknown;
  }> = [];

  for (const item of orderedSessions) {
    const s = item.session;
    const tokens = computeTokenQuadrant({
      inputTokens: s.totalInputTokens,
      cachedTokens: s.totalCachedTokens,
      outputTokens: s.totalOutputTokens,
    });
    const estUsd = estimateTokenCostUsd({
      model: s.model,
      uncachedInputTokens: tokens.uncachedInput,
      cachedTokens: tokens.cachedInput,
      outputTokens: tokens.output,
    });
    totalGrossInput += tokens.grossInput;
    totalCachedInput += tokens.cachedInput;
    totalOutput += tokens.output;
    if (estUsd !== null) {
      totalEstimatedUsd += estUsd;
      hasKnownCost = true;
    }

    const safeTitle = s.title ? redactTextSafe(s.title) : null;
    const safeBrief = item.continuityBrief ? redactTextSafe(item.continuityBrief) : null;

    sessionsMeta.push({
      sessionId: s.id,
      generationIndex: item.generationIndex,
      title: safeTitle,
      botId: s.botId,
      botName: redactTextSafe(resolveBotName(s.botId)),
      nodeId: s.nodeId,
      provider: s.provider,
      model: s.model,
      branchName: s.branchName ? redactTextSafe(s.branchName) : null,
      status: s.status,
      turnCount: s.turnCount,
      stepCount: s.stepCount,
      tokens,
      estimatedCostUsd: estUsd,
      rolledOverTo: s.rolledOverTo ?? null,
      rolloverReason: item.rolloverReason ? redactTextSafe(item.rolloverReason) : null,
      continuityBrief: safeBrief,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    });

    const rawEvents = ctx.orchestrator.listSessionEvents(s.id, { limit: 50_000 });
    for (const ev of rawEvents) {
      const redactedPayload = redactPayloadDeep(redactUnknownPayload(ev.payload));
      const rawDuration =
        redactedPayload &&
        typeof redactedPayload === "object" &&
        !Array.isArray(redactedPayload) &&
        typeof (redactedPayload as { durationMs?: unknown }).durationMs === "number"
          ? ((redactedPayload as { durationMs: number }).durationMs)
          : null;
      const auditEvt: ExportedAuditEvent = {
        sessionId: s.id,
        generation: ev.generation,
        generationIndex: item.generationIndex,
        seq: ev.seq,
        turnIndex: ev.turnIndex,
        kind: ev.kind,
        createdAt: ev.createdAt,
        durationMs: rawDuration,
        payload: redactedPayload,
      };
      allEvents.push(auditEvt);
      if (ev.kind === "checkpoint") {
        checkpoints.push({
          sessionId: s.id,
          generationIndex: item.generationIndex,
          turnIndex: ev.turnIndex,
          seq: ev.seq,
          createdAt: ev.createdAt,
          payload: redactedPayload,
        });
      }
    }
  }

  const tokenSummary = computeTokenQuadrant({
    inputTokens: totalGrossInput,
    cachedTokens: totalCachedInput,
    outputTokens: totalOutput,
  });
  const estimatedCostUsd = hasKnownCost
    ? roundUsd(totalEstimatedUsd)
    : totalGrossInput === 0 && totalOutput === 0
      ? 0
      : null;

  const safeId = sanitizeFilenameSegment(params.sessionId);

  if (format === "jsonl") {
    const lines = allEvents.map((ev) =>
      redactSecrets(
        JSON.stringify({
          sessionId: ev.sessionId,
          generation: ev.generation,
          seq: ev.seq,
          turnIndex: ev.turnIndex,
          kind: ev.kind,
          createdAt: ev.createdAt,
          payload: ev.payload,
        }),
      ),
    );
    return {
      format,
      contentType: "application/x-ndjson; charset=utf-8",
      filename: `nous-session-${safeId}.jsonl`,
      body: lines.length > 0 ? `${lines.join("\n")}\n` : "",
    };
  }

  if (format === "html_report") {
    const primaryMeta = sessionsMeta[sessionsMeta.length - 1] ?? sessionsMeta[0]!;
    const slugSource = primaryMeta.title
      ? sanitizeFilenameSegment(primaryMeta.title)
      : safeId;
    const htmlSlug = slugSource && slugSource !== "session" ? slugSource : safeId;
    return {
      format,
      contentType: "text/html; charset=utf-8",
      filename: `${htmlSlug}-replay.html`,
      body: renderSessionHtmlReport({
        sessions: sessionsMeta,
        events: allEvents,
        tokenSummary,
        estimatedCostUsd,
        exportedAt,
        redactText: redactTextSafe,
      }),
    };
  }

  if (format === "trace_bundle") {
    const bundle = {
      exportedAt,
      includeRolloverChain,
      sessions: sessionsMeta,
      events: allEvents,
      checkpoints,
      tokenSummary,
      estimatedCostUsd,
    };
    return {
      format,
      contentType: "application/json; charset=utf-8",
      filename: `nous-session-${safeId}.json`,
      body: `${redactSecrets(JSON.stringify(bundle, null, 2))}\n`,
    };
  }

  // Markdown readable transcript
  const primary = sessionsMeta[sessionsMeta.length - 1] ?? sessionsMeta[0]!;
  const totalTurns = sessionsMeta.reduce((acc, s) => acc + s.turnCount, 0);
  const mdLines: string[] = [
    `# Session Export: ${primary.title ?? primary.sessionId}`,
    "",
    "| Field | Value |",
    "| --- | --- |",
    `| Session ID | \`${primary.sessionId}\` |`,
    `| Bot | ${primary.botName} (\`${primary.botId}\`) |`,
    `| Model | \`${primary.provider} / ${primary.model}\` |`,
    `| Branch | ${primary.branchName ? `\`${primary.branchName}\`` : "—"} |`,
    `| Generations | ${sessionsMeta.length} |`,
    `| Turns | ${totalTurns} |`,
    `| Tokens | uncached=${tokenSummary.uncachedInput}, cached=${tokenSummary.cachedInput}, output=${tokenSummary.output} |`,
    `| Estimated Cost (USD) | ${formatUsdLabel(estimatedCostUsd)} |`,
    `| Exported At | ${new Date(exportedAt).toISOString()} |`,
    "",
  ];

  const eventsBySession = new Map<string, ExportedAuditEvent[]>();
  for (const ev of allEvents) {
    const list = eventsBySession.get(ev.sessionId) ?? [];
    list.push(ev);
    eventsBySession.set(ev.sessionId, list);
  }

  for (let i = 0; i < sessionsMeta.length; i += 1) {
    const sm = sessionsMeta[i]!;
    if (sessionsMeta.length > 1) {
      mdLines.push("---", "");
      mdLines.push(`## Generation ${sm.generationIndex} — \`${sm.sessionId}\``);
      if (sm.rolloverReason) {
        mdLines.push(`> Rollover Reason: \`${sm.rolloverReason}\``);
      }
      mdLines.push("");
      if (sm.continuityBrief) {
        mdLines.push("### Continuity Brief", "");
        for (const line of sm.continuityBrief.split(/\r?\n/)) {
          mdLines.push(`> ${line}`);
        }
        mdLines.push("");
      }
    }

    const sessEvents = eventsBySession.get(sm.sessionId) ?? [];
    const toolNamesByCallId = new Map<string, string>();
    for (const ev of sessEvents) {
      const p =
        ev.payload && typeof ev.payload === "object" && !Array.isArray(ev.payload)
          ? (ev.payload as Record<string, unknown>)
          : {};
      if (ev.kind === "user_msg" || ev.kind === "child_report") {
        const heading =
          ev.kind === "child_report"
            ? `### Child Report (Turn ${ev.turnIndex})`
            : `### User (Turn ${ev.turnIndex})`;
        const text = typeof p.text === "string" ? p.text : JSON.stringify(p);
        mdLines.push(heading, "", text.trim() || "(empty)", "");
      } else if (ev.kind === "tool_call") {
        const callId = typeof p.callId === "string" ? p.callId : "";
        const name = typeof p.name === "string" ? p.name : "tool";
        if (callId) toolNamesByCallId.set(callId, name);
        const inputStr = p.input !== undefined ? JSON.stringify(p.input, null, 2) : "{}";
        mdLines.push(
          `<details><summary>Tool Call: <code>${name}</code></summary>`,
          "",
          "```json",
          inputStr.slice(0, 2000),
          "```",
          "</details>",
          "",
        );
      } else if (ev.kind === "tool_result") {
        const callId = typeof p.callId === "string" ? p.callId : "";
        const name = (callId ? toolNamesByCallId.get(callId) : undefined) ?? "tool";
        const isError = Boolean(p.isError);
        const dur = ev.durationMs ?? (typeof p.durationMs === "number" ? p.durationMs : null);
        const durText = dur !== null ? ` (${dur}ms)` : "";
        const out = typeof p.output === "string" ? p.output : JSON.stringify(p.output ?? "");
        mdLines.push(
          `<details><summary>Tool Result: <code>${name}</code> — ${isError ? "ERROR" : "OK"}${durText}</summary>`,
          "",
          "```text",
          out.slice(0, 2000),
          "```",
          "</details>",
          "",
        );
      } else if (ev.kind === "assistant_final") {
        const text = typeof p.finalText === "string" ? p.finalText : "";
        mdLines.push(`### Assistant (Turn ${ev.turnIndex})`, "", text.trim() || "(empty)", "");
      } else if (ev.kind === "checkpoint") {
        const oid = typeof p.commitOid === "string" ? p.commitOid.slice(0, 12) : "";
        const files = typeof p.filesChanged === "number" ? ` (${p.filesChanged} files)` : "";
        mdLines.push(`> Checkpoint Turn ${ev.turnIndex}: \`${oid}\`${files}`, "");
      } else if (ev.kind === "error") {
        const code = typeof p.code === "string" ? p.code : "ERROR";
        const msg = typeof p.message === "string" ? p.message : "";
        mdLines.push(`> **Error (${code})**: ${msg}`, "");
      }
    }
  }

  return {
    format,
    contentType: "text/markdown; charset=utf-8",
    filename: `nous-session-${safeId}.md`,
    body: redactSecrets(`${mdLines.join("\n")}\n`),
  };
}
