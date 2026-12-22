export interface TranscriptTurnSummary {
  turnIndex: number;
  role: "user" | "assistant" | "tool";
  text: string;
}

/**
 * Builds a compact, deterministic handoff context prompt used when:
 * 1) Hot-switching providers mid-session (e.g. agy -> codex / claude)
 * 2) Rebuilding a fresh underlying session after non-native "Edit from here" rollback
 */
export function buildCrossProviderHandoffPrompt(params: {
  continuityBrief?: string | null;
  recentTurns: TranscriptTurnSummary[];
  gitDiffSummary?: string;
  nextUserPrompt: string;
  maxChars?: number;
}): string {
  const maxChars = params.maxChars ?? 12_000;
  const sections: string[] = [];

  sections.push("[SESSION HANDOFF CONTEXT — CONTINUING EXISTING TASK]");
  if (params.continuityBrief) {
    sections.push(`## Continuity Brief\n${params.continuityBrief.trim()}`);
  }

  if (params.recentTurns.length > 0) {
    const lines = params.recentTurns.map(
      (t) => `- [Turn ${t.turnIndex} · ${t.role}] ${t.text.replace(/\s+/g, " ").slice(0, 600)}`,
    );
    sections.push(`## Recent Canonical Transcript\n${lines.join("\n")}`);
  }

  if (params.gitDiffSummary && params.gitDiffSummary.trim().length > 0) {
    sections.push(`## Current Workspace Diff Summary\n\`\`\`diff\n${params.gitDiffSummary.slice(0, 2500)}\n\`\`\``);
  }

  const header = sections.join("\n\n").slice(0, maxChars);
  return `${header}\n\n## Current User Request\n${params.nextUserPrompt}`;
}
