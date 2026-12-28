import { memo } from "react";
import { Check, FileText, Layers, Sparkles } from "lucide-react";
import {
  WORKSTREAM_PHASE_LABELS,
  parseWorkstreamTags,
  type WorkstreamBlueprint,
  type WorkstreamPhase,
} from "../../lib/api.js";

export interface WorkstreamDraftFormState {
  selectedBlueprintId: string | null;
  phase: WorkstreamPhase;
  briefMd: string;
  tagsText: string;
  /** Tracks the last auto-filled brief template so switching blueprints does not clobber manual user edits. */
  autoFilledBriefMd: string | null;
  /** Tracks the last auto-filled tags text so switching blueprints does not clobber manual user edits. */
  autoFilledTagsText: string | null;
}

/**
 * Pure state transition when selecting a Workstream blueprint (or resetting to blank).
 * Pre-fills `briefMd`, `phase`, and `tagsText` cleanly without overwriting user-customized brief/tags.
 */
export function applyWorkstreamBlueprintSelection(
  current: WorkstreamDraftFormState,
  nextBlueprint: WorkstreamBlueprint | null,
  defaultBlankPhase: WorkstreamPhase = "in_progress",
): WorkstreamDraftFormState {
  const canReplaceBrief =
    current.briefMd.trim().length === 0 ||
    (current.autoFilledBriefMd !== null && current.briefMd === current.autoFilledBriefMd);
  const canReplaceTags =
    current.tagsText.trim().length === 0 ||
    (current.autoFilledTagsText !== null && current.tagsText === current.autoFilledTagsText);

  if (!nextBlueprint) {
    return {
      selectedBlueprintId: null,
      phase: defaultBlankPhase,
      briefMd: canReplaceBrief ? "" : current.briefMd,
      tagsText: canReplaceTags ? "" : current.tagsText,
      autoFilledBriefMd: null,
      autoFilledTagsText: null,
    };
  }

  const nextTagsText = nextBlueprint.tags.join(", ");
  return {
    selectedBlueprintId: nextBlueprint.id,
    phase: nextBlueprint.defaultPhase,
    briefMd: canReplaceBrief ? nextBlueprint.briefTemplate : current.briefMd,
    tagsText: canReplaceTags ? nextTagsText : current.tagsText,
    autoFilledBriefMd: canReplaceBrief ? nextBlueprint.briefTemplate : current.autoFilledBriefMd,
    autoFilledTagsText: canReplaceTags ? nextTagsText : current.autoFilledTagsText,
  };
}

export interface CreateWorkstreamSubmissionInput {
  title: string;
  phase: WorkstreamPhase;
  coordinatorBotId: string;
  briefMd: string;
  tagsText: string;
  blueprintId: string | null;
}

export function buildCreateWorkstreamRequestBody(
  input: CreateWorkstreamSubmissionInput,
): Record<string, unknown> {
  const tags = parseWorkstreamTags(input.tagsText);
  return {
    title: input.title.trim(),
    phase: input.phase,
    coordinatorBotId: input.coordinatorBotId || null,
    ...(input.briefMd.trim() ? { briefMd: input.briefMd } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    ...(input.blueprintId ? { blueprintId: input.blueprintId } : {}),
  };
}

export interface WorkstreamBlueprintPickerProps {
  blueprints: WorkstreamBlueprint[];
  selectedBlueprintId: string | null;
  loading?: boolean;
  onSelect: (blueprint: WorkstreamBlueprint | null) => void;
}

export const WorkstreamBlueprintPicker = memo(function WorkstreamBlueprintPicker({
  blueprints,
  selectedBlueprintId,
  loading = false,
  onSelect,
}: WorkstreamBlueprintPickerProps) {
  const isBlankSelected = selectedBlueprintId === null;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <label
          style={{
            fontSize: 12,
            fontWeight: 600,
            display: "inline-flex",
            alignItems: "center",
            gap: 5,
            color: "var(--text-primary)",
          }}
        >
          <Sparkles size={13} color="var(--accent-primary)" />
          <span>蓝图模板（可选，自动预置背景与按需文档）</span>
        </label>
        {loading && (
          <span style={{ fontSize: 11, color: "var(--text-muted)" }}>加载模板中...</span>
        )}
      </div>

      <div
        data-testid="workstream-blueprint-picker"
        role="radiogroup"
        aria-label="选择需求蓝图模板"
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
          gap: 8,
        }}
      >
        {/* Blank Workstream Card */}
        <button
          type="button"
          role="radio"
          aria-checked={isBlankSelected}
          data-testid="workstream-blueprint-card-blank"
          data-selected={isBlankSelected ? "true" : "false"}
          onClick={() => onSelect(null)}
          style={{
            textAlign: "left",
            padding: "10px 11px",
            borderRadius: "var(--radius-sm, 8px)",
            border: `1px solid ${isBlankSelected ? "var(--accent-primary)" : "var(--border-hairline)"}`,
            background: isBlankSelected ? "var(--bg-active)" : "var(--bg-subtle)",
            cursor: "pointer",
            display: "flex",
            flexDirection: "column",
            gap: 5,
            transition: "border-color 120ms ease, background-color 120ms ease",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
            <span
              style={{
                fontSize: 12.5,
                fontWeight: 650,
                color: "var(--text-primary)",
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
              }}
            >
              <Layers size={13} color={isBlankSelected ? "var(--accent-primary)" : "var(--text-muted)"} />
              <span>空白需求</span>
            </span>
            {isBlankSelected && (
              <span className="ui-badge ui-badge-accent" style={{ padding: "1px 5px", fontSize: 10 }}>
                <Check size={10} /> 已选
              </span>
            )}
          </div>
          <div style={{ fontSize: 11.5, color: "var(--text-muted)", lineHeight: 1.45 }}>
            不预置文档模板，从零自由填写共享背景与阶段。
          </div>
        </button>

        {/* Built-in Blueprint Cards */}
        {blueprints.map((bp) => {
          const selected = selectedBlueprintId === bp.id;
          return (
            <button
              key={bp.id}
              type="button"
              role="radio"
              aria-checked={selected}
              data-testid={`workstream-blueprint-card-${bp.id}`}
              data-selected={selected ? "true" : "false"}
              onClick={() => onSelect(bp)}
              style={{
                textAlign: "left",
                padding: "10px 11px",
                borderRadius: "var(--radius-sm, 8px)",
                border: `1px solid ${selected ? "var(--accent-primary)" : "var(--border-hairline)"}`,
                background: selected ? "var(--bg-active)" : "var(--bg-subtle)",
                cursor: "pointer",
                display: "flex",
                flexDirection: "column",
                gap: 6,
                transition: "border-color 120ms ease, background-color 120ms ease",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                <span
                  style={{
                    fontSize: 12.5,
                    fontWeight: 650,
                    color: "var(--text-primary)",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {bp.name}
                </span>
                <span
                  className={`ui-badge ${selected ? "ui-badge-accent" : ""}`}
                  style={{ padding: "1px 5px", fontSize: 10, flexShrink: 0 }}
                >
                  {selected ? (
                    <>
                      <Check size={10} /> 已选
                    </>
                  ) : (
                    WORKSTREAM_PHASE_LABELS[bp.defaultPhase]
                  )}
                </span>
              </div>
              <div
                style={{
                  fontSize: 11.5,
                  color: "var(--text-muted)",
                  lineHeight: 1.4,
                  display: "-webkit-box",
                  WebkitLineClamp: 2,
                  WebkitBoxOrient: "vertical",
                  overflow: "hidden",
                }}
              >
                {bp.description}
              </div>
              {bp.starterDocs.length > 0 && (
                <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap", marginTop: "auto" }}>
                  {bp.starterDocs.map((doc) => (
                    <span
                      key={doc.slug}
                      className="ui-badge mono"
                      style={{ fontSize: 10, padding: "1px 5px", gap: 3 }}
                      title={doc.title}
                    >
                      <FileText size={9} />
                      <span>{doc.slug}</span>
                    </span>
                  ))}
                </div>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
});
