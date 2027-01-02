import type { DecisionCardMeta } from "@nous/channel-sdk";
import type { OutboundAction, OutboundResponse } from "@nous/protocol";

export interface FeishuCard20 {
  schema: "2.0";
  config: {
    wide_screen_mode: boolean;
    update_multi: boolean;
  };
  header?: {
    title: { tag: "plain_text"; content: string };
    template?: string;
  };
  body: {
    direction: "vertical";
    elements: Array<Record<string, unknown>>;
  };
}

function mapButtonType(style?: OutboundAction["style"]): "primary" | "danger" | "default" {
  if (style === "primary" || style === "danger") return style;
  return "default";
}

function buildButtonBehaviors(
  act: OutboundAction,
  threadKey?: string,
): Array<Record<string, unknown>> {
  if (typeof act.url === "string" && act.url.trim().length > 0) {
    return [
      {
        type: "open_url",
        default_url: act.url.trim(),
      },
    ];
  }
  return [
    {
      type: "callback",
      value: {
        actionId: act.id,
        ...act.payload,
        ...(threadKey && act.payload.threadKey === undefined ? { threadKey } : {}),
      },
    },
  ];
}

function parseDecisionCardMeta(channelMeta?: Record<string, unknown>): DecisionCardMeta | null {
  if (!channelMeta || typeof channelMeta.decisionCard !== "object" || channelMeta.decisionCard === null) {
    return null;
  }
  const raw = channelMeta.decisionCard as Record<string, unknown>;
  if (
    typeof raw.decisionId !== "string" ||
    !raw.decisionId.trim() ||
    typeof raw.title !== "string" ||
    typeof raw.question !== "string" ||
    !Array.isArray(raw.options)
  ) {
    return null;
  }
  const options = raw.options
    .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object"))
    .filter((o) => typeof o.id === "string" && typeof o.label === "string")
    .map((o) => ({
      id: String(o.id),
      label: String(o.label),
      ...(typeof o.description === "string" && o.description.trim()
        ? { description: o.description.trim() }
        : {}),
      ...(o.recommended === true ? { recommended: true } : {}),
    }));
  return {
    decisionId: raw.decisionId.trim(),
    title: raw.title,
    contextMd: typeof raw.contextMd === "string" ? raw.contextMd : null,
    question: raw.question,
    options,
    multiSelect: Boolean(raw.multiSelect),
    allowCustomText: Boolean(raw.allowCustomText),
  };
}

function parseCardHeaderMeta(
  channelMeta?: Record<string, unknown>,
): FeishuCard20["header"] | undefined {
  if (!channelMeta || typeof channelMeta.cardHeader !== "object" || channelMeta.cardHeader === null) {
    return undefined;
  }
  const raw = channelMeta.cardHeader as Record<string, unknown>;
  if (typeof raw.title !== "string" || !raw.title.trim()) {
    return undefined;
  }
  return {
    title: { tag: "plain_text", content: raw.title.trim().slice(0, 120) },
    ...(typeof raw.template === "string" && raw.template.trim()
      ? { template: raw.template.trim() }
      : {}),
  };
}

function buildDecisionFeishuCard20(
  decision: DecisionCardMeta,
  threadKey?: string,
): FeishuCard20 {
  const elements: Array<Record<string, unknown>> = [];

  if (decision.contextMd?.trim()) {
    elements.push({
      tag: "markdown",
      content: decision.contextMd.trim().slice(0, 4_000),
    });
  }

  const questionLines: string[] = [`**${decision.question}**`];
  if (decision.options.length > 0) {
    for (let idx = 0; idx < decision.options.length; idx += 1) {
      const opt = decision.options[idx]!;
      const rec = opt.recommended ? " *(Recommended)*" : "";
      const desc = opt.description ? ` — ${opt.description}` : "";
      questionLines.push(`${idx + 1}. **${opt.label}**${rec}${desc}`);
    }
  }
  elements.push({
    tag: "markdown",
    content: questionLines.join("\n"),
  });

  const threadPatch = threadKey ? { threadKey } : {};

  // Single-select: render direct 1-click option buttons (adaptive 2-per-row column_set)
  if (!decision.multiSelect && decision.options.length > 0) {
    for (let i = 0; i < decision.options.length; i += 2) {
      const rowOptions = decision.options.slice(i, i + 2);
      elements.push({
        tag: "column_set",
        flex_mode: "none",
        horizontal_spacing: "small",
        columns: rowOptions.map((opt) => ({
          tag: "column",
          width: "weighted",
          weight: 1,
          elements: [
            {
              tag: "button",
              text: {
                tag: "plain_text",
                content: opt.recommended ? `${opt.label} (Recommended)` : opt.label,
              },
              type: opt.recommended ? "primary" : "default",
              width: "fill",
              behaviors: [
                {
                  type: "callback",
                  value: {
                    actionId: `decision_select:${decision.decisionId}:${opt.id}`,
                    kind: "decision",
                    action: "answer",
                    decisionId: decision.decisionId,
                    selectedOptionIds: [opt.id],
                    ...threadPatch,
                  },
                },
              ],
            },
          ],
        })),
      });
    }
  }

  // Multi-select and/or allowCustomText: render native Card 2.0 form
  if (decision.multiSelect || decision.allowCustomText) {
    const formElements: Array<Record<string, unknown>> = [];
    if (decision.multiSelect && decision.options.length > 0) {
      formElements.push({
        tag: "multi_select_static",
        name: "selected_options",
        placeholder: {
          tag: "plain_text",
          content: "Select one or more options...",
        },
        width: "fill",
        options: decision.options.map((opt) => ({
          text: {
            tag: "plain_text",
            content: opt.recommended ? `${opt.label} (Recommended)` : opt.label,
          },
          value: opt.id,
        })),
      });
    }
    if (decision.allowCustomText) {
      formElements.push({
        tag: "input",
        name: "custom_text",
        placeholder: {
          tag: "plain_text",
          content: decision.multiSelect
            ? "Optional custom note or response..."
            : "Or enter a custom response...",
        },
        width: "fill",
      });
    }
    formElements.push({
      tag: "button",
      name: "submit_decision",
      text: {
        tag: "plain_text",
        content: decision.multiSelect ? "Submit Selection" : "Submit Custom Reply",
      },
      type: "primary",
      form_action_type: "submit",
      width: "fill",
      behaviors: [
        {
          type: "callback",
          value: {
            actionId: `decision_submit:${decision.decisionId}`,
            kind: "decision",
            action: "answer",
            decisionId: decision.decisionId,
            ...threadPatch,
          },
        },
      ],
    });
    elements.push({
      tag: "form",
      name: `decision_form_${decision.decisionId.replace(/[^a-zA-Z0-9_]/g, "_")}`,
      elements: formElements,
    });
  }

  // Always include a Dismiss button at the bottom
  elements.push({
    tag: "column_set",
    flex_mode: "none",
    horizontal_spacing: "small",
    columns: [
      {
        tag: "column",
        width: "weighted",
        weight: 1,
        elements: [
          {
            tag: "button",
            text: { tag: "plain_text", content: "Dismiss" },
            type: "danger",
            width: "fill",
            behaviors: [
              {
                type: "callback",
                value: {
                  actionId: `decision_dismiss:${decision.decisionId}`,
                  kind: "decision",
                  action: "dismiss",
                  decisionId: decision.decisionId,
                  ...threadPatch,
                },
              },
            ],
          },
        ],
      },
    ],
  });

  return {
    schema: "2.0",
    config: {
      wide_screen_mode: true,
      update_multi: true,
    },
    header: {
      title: {
        tag: "plain_text",
        content: `Decision Required · ${decision.title}`.slice(0, 120),
      },
      template: "blue",
    },
    body: {
      direction: "vertical",
      elements,
    },
  };
}

/**
 * Builds a Feishu Card 2.0 payload with Markdown body and adaptive multi-row action buttons
 * (chunks buttons into rows of 2 so mobile Feishu never truncates labels).
 * Renders native Card 2.0 forms (`multi_select_static` / `input`) when `channelMeta.decisionCard` is present.
 */
export function buildFeishuCard20(res: OutboundResponse): FeishuCard20 {
  const decisionCard = parseDecisionCardMeta(res.channelMeta);
  if (decisionCard) {
    return buildDecisionFeishuCard20(decisionCard, res.threadKey);
  }

  const header = parseCardHeaderMeta(res.channelMeta);
  const elements: Array<Record<string, unknown>> = [
    {
      tag: "markdown",
      content: res.markdown,
    },
  ];

  if (res.actions && res.actions.length > 0) {
    // Adaptive multi-row layout (max 2 buttons per row to avoid horizontal clipping on mobile)
    for (let i = 0; i < res.actions.length; i += 2) {
      const rowActions = res.actions.slice(i, i + 2);
      elements.push({
        tag: "column_set",
        flex_mode: "none",
        horizontal_spacing: "small",
        columns: rowActions.map((act) => ({
          tag: "column",
          width: "weighted",
          weight: 1,
          elements: [
            {
              tag: "button",
              text: { tag: "plain_text", content: act.label },
              type: mapButtonType(act.style),
              width: "fill",
              behaviors: buildButtonBehaviors(act, res.threadKey),
            },
          ],
        })),
      });
    }
  }

  return {
    schema: "2.0",
    config: {
      wide_screen_mode: true,
      update_multi: true,
    },
    ...(header ? { header } : {}),
    body: {
      direction: "vertical",
      elements,
    },
  };
}
