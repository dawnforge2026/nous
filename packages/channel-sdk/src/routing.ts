import type { ChannelRouteRule } from "@nous/protocol";

export interface ChannelRouteInput {
  rules: ChannelRouteRule[];
  channelDefaultBots?: Record<string, string>;
  hubDefaultBotId?: string;
  channelId: string;
  conversationKey: string;
  text: string;
}

export interface ChannelRouteResolution {
  botRef: string;
  matchedBy: "rule" | "channel_default" | "hub_default";
  matchedMention: boolean;
  rule?: ChannelRouteRule;
}

function matchesMentionPattern(pattern: string, text: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed) return false;
  try {
    return new RegExp(trimmed, "i").test(text);
  } catch {
    return text.toLowerCase().includes(trimmed.toLowerCase());
  }
}

/**
 * Deterministically resolves which Bot owns an inbound channel message:
 * 1. Explicit route rules ranked by specificity:
 *    - `mentionPattern` (+4)
 *    - `conversationKey` (+2)
 *    - `channelId` (+1)
 *    Ties preserve declaration order. Every specified field on a rule must match.
 * 2. Per-channel-instance `defaultBotId`
 * 3. Hub-wide `defaultBotId`
 */
export function resolveChannelRoute(input: ChannelRouteInput): ChannelRouteResolution | null {
  let bestRule: ChannelRouteRule | null = null;
  let bestScore = -1;

  for (const rule of input.rules) {
    if (rule.channelId && rule.channelId !== input.channelId) continue;
    if (rule.conversationKey && rule.conversationKey !== input.conversationKey) continue;
    if (rule.mentionPattern && !matchesMentionPattern(rule.mentionPattern, input.text)) continue;

    // Require at least one predicate or treat empty rule as catch-all (score 0)
    const score =
      (rule.channelId ? 1 : 0) +
      (rule.conversationKey ? 2 : 0) +
      (rule.mentionPattern ? 4 : 0);

    if (score > bestScore) {
      bestScore = score;
      bestRule = rule;
    }
  }

  if (bestRule) {
    return {
      botRef: bestRule.botId,
      matchedBy: "rule",
      matchedMention: Boolean(bestRule.mentionPattern),
      rule: bestRule,
    };
  }

  const channelDefault = input.channelDefaultBots?.[input.channelId];
  if (channelDefault) {
    return {
      botRef: channelDefault,
      matchedBy: "channel_default",
      matchedMention: false,
    };
  }

  if (input.hubDefaultBotId) {
    return {
      botRef: input.hubDefaultBotId,
      matchedBy: "hub_default",
      matchedMention: false,
    };
  }

  return null;
}
