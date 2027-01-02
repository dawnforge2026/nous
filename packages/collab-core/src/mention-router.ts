import {
  COLLAB_DEFAULT_CHANNEL,
  COLLAB_HANDLE_REGEX,
  type CollabBoardPost,
  type CollabMemberRecord,
  type CollabRoomRecord,
} from "@nous/protocol";

function isAsciiEmailLocalChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  // 0-9, A-Z, a-z, '.', '_', '%', '+', '-'
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 46 ||
    code === 95 ||
    code === 37 ||
    code === 43 ||
    code === 45
  );
}

function isHandleStartChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  );
}

function isHandleBodyChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isHandleStartChar(ch) || code === 95 || code === 45;
}

/**
 * Strips fenced code blocks (triple+ backticks or tildes) and inline code spans
 * (`...`, ``...``, etc.) while preserving surrounding plain text with single-pass O(n) scanning.
 */
function stripMarkdownCode(content: string): string {
  const lines = content.split(/\r?\n/);
  const outsideFenceLines: string[] = [];
  let activeFenceChar: "`" | "~" | null = null;
  let activeFenceLen = 0;

  for (const line of lines) {
    const trimmedStart = line.replace(/^ {0,3}/, "");
    if (activeFenceChar === null) {
      const fenceMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmedStart);
      if (fenceMatch) {
        const marker = fenceMatch[1]!;
        const info = fenceMatch[2] ?? "";
        const markerChar = marker[0] as "`" | "~";
        // CommonMark rule: backtick code fence info strings cannot contain backticks.
        if (markerChar === "~" || !info.includes("`")) {
          activeFenceChar = markerChar;
          activeFenceLen = marker.length;
          outsideFenceLines.push("");
          continue;
        }
      }
      outsideFenceLines.push(line);
    } else {
      const closeRe =
        activeFenceChar === "`" ? /^`{3,}[ \t]*$/ : /^~{3,}[ \t]*$/;
      if (closeRe.test(trimmedStart) && trimmedStart.trim().length >= activeFenceLen) {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
      outsideFenceLines.push("");
    }
  }

  const withoutFences = outsideFenceLines.join("\n");
  const out: string[] = [];
  const len = withoutFences.length;
  let i = 0;

  while (i < len) {
    if (withoutFences[i] === "`") {
      let tickLen = 1;
      while (i + tickLen < len && withoutFences[i + tickLen] === "`") {
        tickLen++;
      }
      // Search for a matching closing run of exact length `tickLen`
      let searchIdx = i + tickLen;
      let closingIdx = -1;
      while (searchIdx < len) {
        if (withoutFences[searchIdx] === "`") {
          let runLen = 1;
          while (
            searchIdx + runLen < len &&
            withoutFences[searchIdx + runLen] === "`"
          ) {
            runLen++;
          }
          if (runLen === tickLen) {
            closingIdx = searchIdx;
            break;
          }
          searchIdx += runLen;
        } else {
          searchIdx++;
        }
      }
      if (closingIdx !== -1) {
        out.push(" ");
        i = closingIdx + tickLen;
        continue;
      }
      // Unclosed backtick run is literal text per CommonMark
      out.push(withoutFences.slice(i, i + tickLen));
      i += tickLen;
      continue;
    }

    out.push(withoutFences[i]!);
    i++;
  }

  return out.join("");
}

/**
 * Extracts `@handle` mentions strictly outside fenced code blocks and inline code spans.
 * Returns lowercased, deduplicated handles preserving first-seen order.
 */
export function extractMentions(content: string): string[] {
  if (!content || !content.includes("@")) {
    return [];
  }

  const plain = stripMarkdownCode(content);
  const seen = new Set<string>();
  const result: string[] = [];
  const len = plain.length;

  let i = 0;
  while (i < len) {
    if (plain[i] !== "@") {
      i++;
      continue;
    }

    // Reject email-like prefixes (e.g. `user@example.com`, `foo_@bar`)
    if (i > 0 && isAsciiEmailLocalChar(plain[i - 1]!)) {
      i++;
      continue;
    }

    const start = i + 1;
    if (start >= len || !isHandleStartChar(plain[start]!)) {
      i++;
      continue;
    }

    let end = start + 1;
    while (end < len && isHandleBodyChar(plain[end]!)) {
      end++;
    }

    const rawHandle = plain.slice(start, end);
    const normalized = rawHandle.toLowerCase();
    if (COLLAB_HANDLE_REGEX.test(normalized) && !seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }

    i = end;
  }

  return result;
}

/**
 * Returns true if the member represents the human owner.
 */
export function isOwnerMember(member: Pick<CollabMemberRecord, "role" | "runtimeKind">): boolean {
  return member.role === "owner" || member.runtimeKind === "owner";
}

/**
 * Members always see `"main"` plus any channel explicitly listed in `member.channels`.
 */
export function canMemberSeeChannel(
  member: Pick<CollabMemberRecord, "channels">,
  channel: string,
): boolean {
  return channel === COLLAB_DEFAULT_CHANNEL || member.channels.includes(channel);
}

/**
 * Determines whether `@all` broadcast is permitted under the room's floor policy and author role.
 */
export function isAllMentionPermitted(params: {
  room: Pick<CollabRoomRecord, "floorPolicy">;
  author?: Pick<CollabMemberRecord, "role" | "runtimeKind">;
  allowAll?: boolean;
}): boolean {
  if (params.allowAll === true) return true;
  if (params.allowAll === false) return false;

  if (params.room.floorPolicy === "council") {
    return false;
  }
  if (params.room.floorPolicy === "open") {
    return true;
  }
  // Directed policy: only owner and coordinator may fan out via @all
  if (!params.author) return false;
  return isOwnerMember(params.author) || params.author.role === "coordinator";
}

export type RoutePostTargetReason =
  | "direct_mentions"
  | "broadcast_all"
  | "max_auto_hops_exceeded"
  | "no_mentions"
  | "unrevealed_blind_post";

export interface RoutePostTargetsInput {
  room: CollabRoomRecord;
  members: readonly CollabMemberRecord[];
  post: Pick<
    CollabBoardPost,
    "channel" | "authorId" | "authorHandle" | "mentions" | "content" | "kind" | "revealed"
  >;
  allowAll?: boolean;
}

export interface RoutePostTargetsResult {
  targets: CollabMemberRecord[];
  targetHandles: string[];
  mentions: string[];
  hadAllMention: boolean;
  allMentionPermitted: boolean;
  blockedByMaxAutoHops: boolean;
  ignoredHandles: string[];
  reason: RoutePostTargetReason;
}

/**
 * Deterministic post routing respecting `#channel` visibility, explicit `@handle` overrides,
 * killed/author exclusions, policy-gated `@all`, and fail-closed `maxAutoHops` enforcement.
 */
export function routePostTargets(input: RoutePostTargetsInput): RoutePostTargetsResult {
  const { room, members, post, allowAll } = input;

  const rawMentions =
    post.mentions.length > 0 ? post.mentions : extractMentions(post.content);
  const mentions: string[] = [];
  const mentionSet = new Set<string>();
  for (const m of rawMentions) {
    const norm = m.trim().toLowerCase();
    if (norm && !mentionSet.has(norm)) {
      mentionSet.add(norm);
      mentions.push(norm);
    }
  }

  const hadAllMention = mentionSet.has("all");

  if (post.revealed === false) {
    return {
      targets: [],
      targetHandles: [],
      mentions,
      hadAllMention,
      allMentionPermitted: false,
      blockedByMaxAutoHops: false,
      ignoredHandles: [],
      reason: "unrevealed_blind_post",
    };
  }

  const author = members.find(
    (m) => m.memberId === post.authorId || m.handle === post.authorHandle,
  );
  const authorIsOwner = author ? isOwnerMember(author) : false;

  if (!authorIsOwner && room.autoHopsSinceOwner >= room.config.maxAutoHops) {
    return {
      targets: [],
      targetHandles: [],
      mentions,
      hadAllMention,
      allMentionPermitted: false,
      blockedByMaxAutoHops: true,
      ignoredHandles: mentions,
      reason: "max_auto_hops_exceeded",
    };
  }

  const allMentionPermitted =
    hadAllMention && isAllMentionPermitted({ room, author, allowAll });

  const byHandle = new Map<string, CollabMemberRecord>();
  for (const m of members) {
    byHandle.set(m.handle.toLowerCase(), m);
  }

  const targets: CollabMemberRecord[] = [];
  const targetMemberIds = new Set<string>();
  const ignoredHandles: string[] = [];

  const isSameAuthor = (m: CollabMemberRecord): boolean =>
    m.memberId === post.authorId || m.handle === post.authorHandle;

  const pushTarget = (m: CollabMemberRecord): void => {
    if (!targetMemberIds.has(m.memberId)) {
      targetMemberIds.add(m.memberId);
      targets.push(m);
    }
  };

  if (hadAllMention) {
    if (allMentionPermitted) {
      for (const m of members) {
        if (m.state === "killed") continue;
        if (isSameAuthor(m)) continue;
        if (isOwnerMember(m)) continue;
        if (!canMemberSeeChannel(m, post.channel)) continue;
        pushTarget(m);
      }
    } else {
      ignoredHandles.push("all");
    }
  }

  for (const handle of mentions) {
    if (handle === "all") continue;
    const target = byHandle.get(handle);
    if (!target || target.state === "killed" || isSameAuthor(target)) {
      ignoredHandles.push(handle);
      continue;
    }
    // Explicit @handle overrides #channel visibility filter for direct pings
    pushTarget(target);
  }

  let reason: RoutePostTargetReason;
  if (targets.length === 0) {
    reason = "no_mentions";
  } else if (hadAllMention && allMentionPermitted) {
    reason = "broadcast_all";
  } else {
    reason = "direct_mentions";
  }

  return {
    targets,
    targetHandles: targets.map((t) => t.handle),
    mentions,
    hadAllMention,
    allMentionPermitted,
    blockedByMaxAutoHops: false,
    ignoredHandles,
    reason,
  };
}
