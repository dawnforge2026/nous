import type { OutboundAction, OutboundResponse } from "@nous/protocol";

export interface FeishuCard20 {
  schema: "2.0";
  config: {
    wide_screen_mode: boolean;
    update_multi: boolean;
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

/**
 * Builds a Feishu Card 2.0 payload with Markdown body and adaptive multi-row action buttons
 * (chunks buttons into rows of 2 so mobile Feishu never truncates labels).
 */
export function buildFeishuCard20(res: OutboundResponse): FeishuCard20 {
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
    body: {
      direction: "vertical",
      elements,
    },
  };
}
