export interface HandoffTurnSummary {
  turnIndex: number;
  role: "user" | "assistant";
  text: string;
}

export interface CoreHandoffOptions {
  continuityBrief?: string | null;
  recentTurns: HandoffTurnSummary[];
  gitDiffSummary?: string;
  nextUserPrompt: string;
}

/**
 * Silent sentinel filter: returns true when an assistant reply is purely the `NO_REPLY`
 * control sentinel (trimmed, optionally backtick-wrapped).
 * Filtered consistently on BOTH child->parent async wakeup and outbound IM channel delivery.
 */
export function isSilentNoReply(text: string): boolean {
  const cleaned = text.trim().replace(/^`+/, "").replace(/`+$/, "").trim();
  return cleaned === "NO_REPLY";
}

/**
 * Deterministically extracts a bounded (<= 1,500 chars by default) Continuity Brief from
 * a session's prior brief and recent durable events during automatic hard rollover.
 */
export function buildDeterministicContinuityBrief(params: {
  existingBrief?: string | null;
  events: Array<{ turnIndex: number; kind: string; payload: unknown }>;
  maxChars?: number;
}): string {
  const maxChars = params.maxChars ?? 1500;
  const sections: string[] = [];

  if (params.existingBrief?.trim()) {
    sections.push(`Prior Brief:\n${params.existingBrief.trim().slice(0, 450)}`);
  }

  const turns: string[] = [];
  const toolNotes: string[] = [];

  for (const evt of params.events.slice(-24)) {
    const p = (evt.payload && typeof evt.payload === "object"
      ? evt.payload
      : {}) as Record<string, unknown>;
    if (evt.kind === "user_msg" && typeof p.text === "string") {
      turns.push(`T${evt.turnIndex} [USER]: ${p.text.replace(/\s+/g, " ").trim().slice(0, 180)}`);
    } else if (evt.kind === "assistant_final" && typeof p.finalText === "string") {
      const txt = p.finalText.replace(/\s+/g, " ").trim();
      if (txt && !isSilentNoReply(txt)) {
        turns.push(`T${evt.turnIndex} [ASSISTANT]: ${txt.slice(0, 220)}`);
      }
    } else if ((evt.kind === "tool_call" || evt.kind === "tool_start") && typeof p.name === "string") {
      toolNotes.push(`T${evt.turnIndex} tool=${p.name}`);
    }
  }

  if (turns.length > 0) {
    sections.push(`Recent Progress:\n${turns.slice(-6).join("\n")}`);
  }
  if (toolNotes.length > 0) {
    sections.push(`Recent Tools: ${toolNotes.slice(-6).join(", ")}`);
  }

  const combined = sections.join("\n\n").trim() || "Session rolled over cleanly from prior context.";
  if (combined.length <= maxChars) return combined;
  return `${combined.slice(0, maxChars - 3)}...`;
}

/**
 * Formats a compact, provider-neutral handoff prompt whenever a session continues without
 * a native provider session reference (e.g. after cross-provider model switch or non-native rollback).
 */
export function buildCoreHandoffPrompt(opts: CoreHandoffOptions): string {
  const parts: string[] = [];
  parts.push(
    "[Nous Cross-Provider Handoff Context — continue seamlessly without repeating already completed work]",
  );

  if (opts.continuityBrief?.trim()) {
    parts.push(`### Continuity Brief\n${opts.continuityBrief.trim()}`);
  }

  if (opts.recentTurns.length > 0) {
    const lines = opts.recentTurns.slice(-8).map((t) => {
      const clipped = t.text.length > 500 ? `${t.text.slice(0, 500)}...` : t.text;
      return `- [T${t.turnIndex} ${t.role.toUpperCase()}]: ${clipped}`;
    });
    parts.push(`### Recent Canonical Turns\n${lines.join("\n")}`);
  }

  if (opts.gitDiffSummary?.trim()) {
    parts.push(`### Active Workspace Diff Summary\n\`\`\`diff\n${opts.gitDiffSummary.slice(0, 2000)}\n\`\`\``);
  }

  parts.push(`### Current User Request\n${opts.nextUserPrompt}`);
  return parts.join("\n\n");
}
