import {
  parseExternalDelegationUpdate,
  type ParsedExternalDelegationUpdate,
} from "../components/conversation/helpers.js";

export interface LifecycleReportEnvelope {
  kind: "lifecycle_report";
  operationId: string;
  action: string;
  status: string;
  profile?: string;
  fromVersion?: string;
  toVersion?: string;
  targetRef?: string;
  sourceKind?: string;
  rollbackStatus?: string;
  onlineNodesCount?: number;
  totalNodesCount?: number;
  nodesLines: string[];
  summaryMd?: string;
  logPath?: string;
  logExcerpt?: string;
  rawText: string;
}

export interface ScheduledWakeupEnvelope {
  kind: "scheduled_wakeup";
  id: string;
  title: string;
  scheduledAt?: string;
  firedAt?: string;
  prompt: string;
  rawText: string;
}

export interface DecisionAnsweredOption {
  label: string;
  id?: string;
}

export interface DecisionAnsweredEnvelope {
  kind: "decision_answered";
  decisionId: string;
  title: string;
  question: string;
  selectedOptions: DecisionAnsweredOption[];
  customAnswer?: string;
  answeredBy?: string;
  rawText: string;
}

export interface BrowserTakeoverEnvelope {
  kind: "browser_takeover";
  outcome: "completed" | "cancelled";
  takeoverId: string;
  nodeId: string;
  profileId: string;
  leaseId?: string;
  reacquiredLease?: boolean;
  resolvedUrl?: string;
  ssoStatus?: string;
  resolutionNote?: string;
  rawText: string;
}

export interface ExternalDelegationEnvelope {
  kind: "external_delegation_update";
  parsed: ParsedExternalDelegationUpdate;
  rawText: string;
}

export interface GenericSystemEventEnvelope {
  kind: "cron_event" | "system_event";
  tag: string;
  attributes: Record<string, string>;
  body: string;
  rawText: string;
}

export type ParsedSystemTurnEnvelope =
  | LifecycleReportEnvelope
  | ScheduledWakeupEnvelope
  | DecisionAnsweredEnvelope
  | BrowserTakeoverEnvelope
  | ExternalDelegationEnvelope
  | GenericSystemEventEnvelope;

/**
 * Parses `key=value` and `key="quoted value"` attributes inside a bracketed envelope header.
 */
function parseHeaderAttrs(attrStr: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z0-9_.-]+)=("(?:\\.|[^"\\])*"|\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(attrStr)) !== null) {
    const key = match[1]!;
    let rawVal = match[2]!;
    if (rawVal.startsWith('"') && rawVal.endsWith('"')) {
      try {
        rawVal = JSON.parse(rawVal) as string;
      } catch {
        rawVal = rawVal.slice(1, -1);
      }
    }
    attrs[key] = rawVal;
  }
  return attrs;
}

function stripLeadingControlTags(rawText: string): string {
  let working = rawText.replace(/\r\n/g, "\n").trim();
  for (let i = 0; i < 4; i++) {
    const next = working.replace(/^\[(?:TIER|turn):[^\]]+\]\s*/i, "");
    if (next === working) break;
    working = next.trimStart();
  }
  return working;
}

function parseLifecycleReport(text: string, rawText: string): LifecycleReportEnvelope | null {
  const headerRe = /^\[LIFECYCLE_REPORT\b([^\]]*)\]\s*(?:\n([\s\S]*))?$/i;
  const m = headerRe.exec(text);
  if (!m) return null;
  const attrs = parseHeaderAttrs(m[1] ?? "");
  const rest = (m[2] ?? "").trim();

  const lines = rest.split("\n");
  let profile: string | undefined;
  let fromVersion: string | undefined;
  let toVersion: string | undefined;
  let targetRef: string | undefined;
  let sourceKind: string | undefined;
  let rollbackStatus: string | undefined;
  let onlineNodesCount: number | undefined;
  let totalNodesCount: number | undefined;
  const nodesLines: string[] = [];
  let summaryMd: string | undefined;
  let logPath: string | undefined;
  let logExcerpt: string | undefined;

  let section: "header" | "nodes" | "summary" | "log" | "done" = "header";
  const summaryLines: string[] = [];
  const logLines: string[] = [];
  let inLogCodeFence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (/^Verify the running version, node status, and lifecycle outcome/i.test(trimmed)) {
      section = "done";
      continue;
    }

    if (section === "log") {
      if (trimmed.startsWith("```")) {
        if (!inLogCodeFence) {
          inLogCodeFence = true;
          continue;
        }
        inLogCodeFence = false;
        section = "done";
        continue;
      }
      logLines.push(line);
      continue;
    }

    const logStart = /^Log excerpt(?:\s*\(([^)]+)\))?:\s*$/i.exec(trimmed);
    if (logStart) {
      logPath = logStart[1]?.trim();
      section = "log";
      continue;
    }

    if (/^Lifecycle summary:\s*$/i.test(trimmed)) {
      section = "summary";
      continue;
    }

    if (section === "summary") {
      summaryLines.push(line);
      continue;
    }

    const profileMatch = /^Profile:\s*(.+)$/i.exec(trimmed);
    if (profileMatch) {
      profile = profileMatch[1]!.trim();
      section = "header";
      continue;
    }

    const verMatch =
      /^Version transition:\s*([^\s]+)\s*->\s*([^\s(]+)(?:\s*\(([^)]*)\))?/i.exec(trimmed);
    if (verMatch) {
      fromVersion = verMatch[1]!.trim();
      toVersion = verMatch[2]!.trim();
      if (verMatch[3]) {
        const refMatch = /targetRef=([^,)\s]+)/i.exec(verMatch[3]);
        const srcMatch = /sourceKind=([^,)\s]+)/i.exec(verMatch[3]);
        if (refMatch?.[1]) targetRef = refMatch[1].trim();
        if (srcMatch?.[1]) sourceKind = srcMatch[1].trim();
      }
      section = "header";
      continue;
    }

    const rbMatch = /^Rollback status:\s*(.+)$/i.exec(trimmed);
    if (rbMatch) {
      rollbackStatus = rbMatch[1]!.trim();
      section = "header";
      continue;
    }

    const nodesHeader = /^Online nodes\s*\((\d+)\s*\/\s*(\d+)\):\s*$/i.exec(trimmed);
    if (nodesHeader) {
      onlineNodesCount = Number(nodesHeader[1]);
      totalNodesCount = Number(nodesHeader[2]);
      section = "nodes";
      continue;
    }

    if (section === "nodes") {
      if (!trimmed) {
        section = "header";
      } else {
        nodesLines.push(trimmed.replace(/^[-*]\s+/, ""));
      }
    }
  }

  const joinedSummary = summaryLines.join("\n").trim();
  if (joinedSummary) summaryMd = joinedSummary;
  const joinedLog = logLines.join("\n").trim();
  if (joinedLog) logExcerpt = joinedLog;

  return {
    kind: "lifecycle_report",
    operationId: attrs.operationId ?? "",
    action: attrs.action ?? "lifecycle",
    status: attrs.status ?? "unknown",
    ...(profile ? { profile } : {}),
    ...(fromVersion ? { fromVersion } : {}),
    ...(toVersion ? { toVersion } : {}),
    ...(targetRef ? { targetRef } : {}),
    ...(sourceKind ? { sourceKind } : {}),
    ...(rollbackStatus ? { rollbackStatus } : {}),
    ...(onlineNodesCount !== undefined ? { onlineNodesCount } : {}),
    ...(totalNodesCount !== undefined ? { totalNodesCount } : {}),
    nodesLines,
    ...(summaryMd ? { summaryMd } : {}),
    ...(logPath ? { logPath } : {}),
    ...(logExcerpt ? { logExcerpt } : {}),
    rawText,
  };
}

function parseScheduledWakeup(text: string, rawText: string): ScheduledWakeupEnvelope | null {
  const headerRe = /^\[SCHEDULED_WAKEUP\b([^\]]*)\]\s*(?:\n([\s\S]*))?$/i;
  const m = headerRe.exec(text);
  if (!m) return null;
  const attrs = parseHeaderAttrs(m[1] ?? "");
  const prompt = (m[2] ?? "").trim();
  return {
    kind: "scheduled_wakeup",
    id: attrs.id ?? "",
    title: attrs.title?.trim() || "定时唤醒任务",
    ...(attrs.scheduledAt ? { scheduledAt: attrs.scheduledAt } : {}),
    ...(attrs.firedAt ? { firedAt: attrs.firedAt } : {}),
    prompt,
    rawText,
  };
}

function parseDecisionAnswered(text: string, rawText: string): DecisionAnsweredEnvelope | null {
  const headerRe = /^\[DECISION_ANSWERED\b([^\]]*)\]\s*(?:\n([\s\S]*))?$/i;
  const m = headerRe.exec(text);
  if (!m) return null;
  const attrs = parseHeaderAttrs(m[1] ?? "");
  const lines = (m[2] ?? "").split("\n");

  let title = "";
  let question = "";
  const selectedOptions: DecisionAnsweredOption[] = [];
  const customAnswerLines: string[] = [];
  let answeredBy: string | undefined;
  let mode: "none" | "options" | "custom" = "none";

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (mode === "options") mode = "none";
      continue;
    }
    if (/^Continue execution using the owner'?s decision above\.?$/i.test(trimmed)) {
      mode = "none";
      continue;
    }
    const titleMatch = /^Title:\s*(.+)$/i.exec(trimmed);
    if (titleMatch) {
      title = titleMatch[1]!.trim();
      mode = "none";
      continue;
    }
    const questionMatch = /^Question:\s*(.+)$/i.exec(trimmed);
    if (questionMatch) {
      question = questionMatch[1]!.trim();
      mode = "none";
      continue;
    }
    if (/^Selected option\(s\):\s*$/i.test(trimmed)) {
      mode = "options";
      continue;
    }
    const customMatch = /^Custom answer:\s*(.*)$/i.exec(trimmed);
    if (customMatch) {
      if (customMatch[1]!.trim()) customAnswerLines.push(customMatch[1]!.trim());
      mode = "custom";
      continue;
    }
    const answeredByMatch = /^Answered by:\s*(.+)$/i.exec(trimmed);
    if (answeredByMatch) {
      answeredBy = answeredByMatch[1]!.trim();
      mode = "none";
      continue;
    }
    if (mode === "options" && /^[-*]\s+/.test(trimmed)) {
      const itemText = trimmed.replace(/^[-*]\s+/, "").trim();
      const optWithId = /^(.+?)\s*\(([^()]+)\)$/.exec(itemText);
      if (optWithId) {
        selectedOptions.push({ label: optWithId[1]!.trim(), id: optWithId[2]!.trim() });
      } else {
        selectedOptions.push({ label: itemText });
      }
      continue;
    }
    if (mode === "custom") {
      customAnswerLines.push(trimmed);
    }
  }

  return {
    kind: "decision_answered",
    decisionId: attrs.decisionId ?? "",
    title: title || "决策已确认",
    question,
    selectedOptions,
    ...(customAnswerLines.length > 0 ? { customAnswer: customAnswerLines.join("\n") } : {}),
    ...(answeredBy ? { answeredBy } : {}),
    rawText,
  };
}

function parseBrowserTakeover(text: string, rawText: string): BrowserTakeoverEnvelope | null {
  const headerRe = /^\[BROWSER_TAKEOVER_(COMPLETED|CANCELLED)\b([^\]]*)\]\s*(?:\n([\s\S]*))?$/i;
  const m = headerRe.exec(text);
  if (!m) return null;
  const outcome = m[1]!.toUpperCase() === "COMPLETED" ? "completed" : "cancelled";
  const attrs = parseHeaderAttrs(m[2] ?? "");
  const lines = (m[3] ?? "").split("\n");

  let leaseId = attrs.leaseId && attrs.leaseId !== "none" ? attrs.leaseId : undefined;
  let reacquiredLease = false;
  let resolvedUrl: string | undefined;
  let ssoStatus: string | undefined;
  let resolutionNote: string | undefined;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const leaseMatch = /^-\s*Lease ID:\s*(.+)$/i.exec(trimmed);
    if (leaseMatch) {
      const val = leaseMatch[1]!.trim();
      if (/re-?acquired/i.test(val)) reacquiredLease = true;
      const firstTok = val.split(/\s+/)[0]?.trim();
      if (firstTok && firstTok.toLowerCase() !== "none" && !leaseId) {
        leaseId = firstTok;
      }
      continue;
    }
    const urlMatch = /^-\s*(?:Resolved|Last)\s+URL:\s*(.+)$/i.exec(trimmed);
    if (urlMatch) {
      resolvedUrl = urlMatch[1]!.trim();
      continue;
    }
    const ssoMatch = /^-\s*SSO Status:\s*(.+)$/i.exec(trimmed);
    if (ssoMatch) {
      ssoStatus = ssoMatch[1]!.trim();
      continue;
    }
    const noteMatch = /^-\s*Resolution Note:\s*(.+)$/i.exec(trimmed);
    if (noteMatch) {
      resolutionNote = noteMatch[1]!.trim();
    }
  }

  return {
    kind: "browser_takeover",
    outcome,
    takeoverId: attrs.takeoverId ?? "",
    nodeId: attrs.nodeId ?? "",
    profileId: attrs.profileId ?? "",
    ...(leaseId ? { leaseId } : {}),
    ...(reacquiredLease ? { reacquiredLease: true } : {}),
    ...(resolvedUrl ? { resolvedUrl } : {}),
    ...(ssoStatus ? { ssoStatus } : {}),
    ...(resolutionNote ? { resolutionNote } : {}),
    rawText,
  };
}

function parseGenericCronOrSystemEnvelope(
  text: string,
  rawText: string,
): GenericSystemEventEnvelope | null {
  const m = /^\[(CRON_[A-Z0-9_]+|SYSTEM_[A-Z0-9_]+)(?:\s+([^\]]*))?\]\s*(?:\n([\s\S]*))?$/.exec(
    text,
  );
  if (!m) return null;
  const tag = m[1]!;
  const attrs = parseHeaderAttrs(m[2] ?? "");
  const body = (m[3] ?? "").trim();
  return {
    kind: tag.startsWith("CRON_") ? "cron_event" : "system_event",
    tag,
    attributes: attrs,
    body,
    rawText,
  };
}

/**
 * Detects and parses all built-in Hub-injected synthetic `user_msg` envelopes so the UI
 * renders calm structured SystemEventCards instead of raw right-aligned human bubbles.
 */
export function parseSystemTurnEnvelope(rawText: string): ParsedSystemTurnEnvelope | null {
  if (!rawText || typeof rawText !== "string") return null;
  const cleaned = stripLeadingControlTags(rawText);
  if (!cleaned.startsWith("[")) return null;

  if (/^\[LIFECYCLE_REPORT\b/i.test(cleaned)) {
    return parseLifecycleReport(cleaned, rawText);
  }
  if (/^\[SCHEDULED_WAKEUP\b/i.test(cleaned)) {
    return parseScheduledWakeup(cleaned, rawText);
  }
  if (/^\[DECISION_ANSWERED\b/i.test(cleaned)) {
    return parseDecisionAnswered(cleaned, rawText);
  }
  if (/^\[BROWSER_TAKEOVER_(?:COMPLETED|CANCELLED)\b/i.test(cleaned)) {
    return parseBrowserTakeover(cleaned, rawText);
  }
  if (/^\[EXTERNAL_DELEGATION_UPDATE\]/i.test(cleaned)) {
    const parsed = parseExternalDelegationUpdate(cleaned);
    if (parsed) {
      return {
        kind: "external_delegation_update",
        parsed,
        rawText,
      };
    }
  }
  return parseGenericCronOrSystemEnvelope(cleaned, rawText);
}

export function isSyntheticSystemTurn(rawText: string): boolean {
  return parseSystemTurnEnvelope(rawText) !== null;
}

export function formatIsoToLocalDisplay(iso?: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  try {
    const d = new Date(ms);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    const hh = String(d.getHours()).padStart(2, "0");
    const mi = String(d.getMinutes()).padStart(2, "0");
    const ss = String(d.getSeconds()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`;
  } catch {
    return iso;
  }
}
