import type { ChannelCapabilities, OutboundAction, OutboundResponse } from "@nous/protocol";
import { splitMarkdownLossless } from "./markdown-splitter.js";

function formatDegradedActionsText(actions: OutboundAction[]): string {
  const lines = actions.map((a) => {
    if (typeof a.url === "string" && a.url.trim().length > 0) {
      return `- ${a.label}: ${a.url.trim()}`;
    }
    const p = a.payload;
    if (
      p.kind === "browser_takeover" &&
      typeof p.takeoverId === "string" &&
      (p.decision === "complete" || p.decision === "cancel")
    ) {
      return `- ${a.label}: reply \`/takeover ${p.decision} ${p.takeoverId}\``;
    }
    if (p.kind === "decision" && typeof p.decisionId === "string") {
      if (p.action === "dismiss") {
        return `- ${a.label}: reply \`/decision dismiss ${p.decisionId}\``;
      }
      const optIds = Array.isArray(p.selectedOptionIds)
        ? p.selectedOptionIds.filter(
            (x): x is string => typeof x === "string" && x.trim().length > 0,
          )
        : [];
      const optSuffix = optIds.length > 0 ? ` ${optIds.join(",")}` : "";
      return `- ${a.label}: reply \`/decision answer ${p.decisionId}${optSuffix}\``;
    }
    if (typeof p.approvalId === "string" && typeof p.decision === "string") {
      const cmd = p.decision === "reject" ? `/reject ${p.approvalId}` : `/approve ${p.approvalId} ${p.decision}`;
      return `- ${a.label}: reply \`${cmd}\``;
    }
    if (typeof p.draftId === "string" && typeof p.action === "string") {
      return `- ${a.label}: reply \`/draft ${p.action} ${p.draftId}\``;
    }
    return `- ${a.label}: action \`${a.id}\``;
  });
  return `\n\n---\n**Actions (text fallback):**\n${lines.join("\n")}`;
}

/**
 * Negotiates outbound messages against declared `ChannelCapabilities`:
 * - Degrades interactive buttons into explicit text commands when `!interactiveButtons`
 * - Splits oversized Markdown losslessly across code-block boundaries respecting UTF-8 byte limits
 * - Attaches actions & artifacts to the final chunk so buttons always render at the bottom
 */
export function adaptOutboundForCapabilities(
  response: OutboundResponse,
  capabilities: ChannelCapabilities,
): OutboundResponse[] {
  let markdown = response.markdown;
  let actions = response.actions;

  if (actions && actions.length > 0 && !capabilities.interactiveButtons) {
    markdown = `${markdown}${formatDegradedActionsText(actions)}`;
    actions = undefined;
  }

  const editMessageId = capabilities.streamingEdit ? response.editMessageId : undefined;
  const threadKey = capabilities.threads ? response.threadKey : undefined;
  const artifactIds = capabilities.attachments ? response.artifactIds : undefined;

  const chunks = splitMarkdownLossless(markdown, capabilities.maxMessageBytes);

  return chunks.map((chunk, idx) => {
    const isLast = idx === chunks.length - 1;
    const isTerminalFirstEdit = idx === 0 && Boolean(editMessageId);
    return {
      conversationKey: response.conversationKey,
      threadKey,
      markdown: chunk,
      editMessageId: idx === 0 ? editMessageId : undefined,
      ...(response.isFinal !== undefined && (isLast || isTerminalFirstEdit)
        ? { isFinal: response.isFinal }
        : {}),
      artifactIds: isLast ? artifactIds : undefined,
      actions: isLast ? actions : undefined,
      ...(response.channelMeta ? { channelMeta: response.channelMeta } : {}),
    };
  });
}
