import * as acp from "@agentclientprotocol/sdk";
import { resolve } from "node:path";
import type { SandboxSpec } from "@nous/node-runtimes";
import type {
  AcpPermissionPolicy,
  McpServerConfig,
  PermissionLevel,
  SessionForkStrategy,
} from "@nous/protocol";

export interface AcpForkSessionOptions {
  cwd: string;
  targetCwd?: string;
  nativeSessionRef?: string;
  atTurn?: number;
  currentTurn?: number;
  systemPrompt?: string;
  permissionLevel?: PermissionLevel;
  acpPermissionPolicy?: AcpPermissionPolicy;
  /** When true, suppresses CLI-level permission bypass flags even when `acpPermissionPolicy === "bypass"`. */
  suppressCliBypass?: boolean;
  additionalReadDirs?: string[];
  sandbox?: SandboxSpec | null;
  mcpServers?: McpServerConfig[];
  signal?: AbortSignal;
}

export interface AcpForkSessionResult {
  strategy: SessionForkStrategy;
  nativeSessionRef: string | null;
  reason?: string;
  configOptions?: acp.SessionConfigOption[];
}

export interface NativeAcpForkEligibility {
  allowed: boolean;
  reason?: string;
}

/**
 * Determines whether native ACP `session/fork` is eligible for a fork request.
 * Native `session/fork` is ONLY used when:
 * 1. The source session holds a live `nativeSessionRef`,
 * 2. The fork is taken at the latest turn (NOT a historical turn `atTurn < currentTurn`, which
 *    must use deterministic continuity brief synthesized strictly from turns `1..atTurn`), and
 * 3. The connected ACP provider advertises native `sessionCapabilities.fork`.
 */
export function canUseNativeAcpFork(opts: {
  supportsNativeFork: boolean;
  nativeSessionRef?: string | null;
  atTurn?: number;
  currentTurn?: number;
}): NativeAcpForkEligibility {
  const ref = opts.nativeSessionRef?.trim();
  if (!ref) {
    return { allowed: false, reason: "no_native_session_ref" };
  }
  if (
    opts.atTurn !== undefined &&
    opts.currentTurn !== undefined &&
    opts.atTurn < opts.currentTurn
  ) {
    return { allowed: false, reason: "historical_turn_fork" };
  }
  if (!opts.supportsNativeFork) {
    return { allowed: false, reason: "provider_unsupported" };
  }
  return { allowed: true };
}

/**
 * Invokes ACP `session/fork` on an initialized `acp.ClientConnection` and gracefully degrades
 * to `{ strategy: "continuity_brief", nativeSessionRef: null }` if the provider rejects the
 * request or returns an empty session identifier.
 */
export async function executeAcpNativeFork(params: {
  conn: acp.ClientConnection;
  nativeSessionRef: string;
  targetCwd: string;
  mcpServers?: acp.McpServer[];
  systemPrompt?: string;
  supportsNativeSystemPrompt?: boolean;
  supportsAgyMetaSystemPrompt?: boolean;
  signal?: AbortSignal;
}): Promise<AcpForkSessionResult> {
  if (params.signal?.aborted) {
    return {
      strategy: "continuity_brief",
      nativeSessionRef: null,
      reason: "aborted",
    };
  }

  const trimmedSystemPrompt = params.systemPrompt?.trim() || "";
  const nativeSystemPrompt =
    params.supportsNativeSystemPrompt && trimmedSystemPrompt
      ? {
          mode: "append" as const,
          content: [{ type: "text" as const, text: trimmedSystemPrompt }],
        }
      : undefined;
  const agySystemPromptMeta =
    !nativeSystemPrompt && params.supportsAgyMetaSystemPrompt && trimmedSystemPrompt
      ? {
          antigravity: {
            systemPrompt: {
              append: trimmedSystemPrompt,
            },
          },
        }
      : undefined;

  const req: Record<string, unknown> = {
    sessionId: params.nativeSessionRef,
    cwd: resolve(params.targetCwd),
    ...(params.mcpServers && params.mcpServers.length > 0
      ? { mcpServers: params.mcpServers }
      : {}),
    ...(nativeSystemPrompt ? { systemPrompt: nativeSystemPrompt } : {}),
    ...(agySystemPromptMeta ? { _meta: agySystemPromptMeta } : {}),
  };

  try {
    const method =
      (acp.methods.agent.session as Record<string, unknown>).fork ?? "session/fork";
    const rpcPromise = (
      params.conn.agent.request as (method: string, params: unknown) => Promise<unknown>
    )(String(method), req);
    rpcPromise.catch(() => undefined);

    let onAbort: (() => void) | undefined;
    const resp = (await (params.signal
      ? new Promise<unknown>((resolvePromise, rejectPromise) => {
          if (params.signal!.aborted) {
            rejectPromise(new Error("aborted"));
            return;
          }
          onAbort = () => rejectPromise(new Error("aborted"));
          params.signal!.addEventListener("abort", onAbort, { once: true });
          rpcPromise.then(resolvePromise, rejectPromise);
        }).finally(() => {
          if (onAbort) params.signal?.removeEventListener("abort", onAbort);
        })
      : rpcPromise)) as
      | { sessionId?: string; configOptions?: acp.SessionConfigOption[] }
      | undefined;

    const forkedId =
      resp && typeof resp.sessionId === "string" ? resp.sessionId.trim() : "";
    if (!forkedId) {
      return {
        strategy: "continuity_brief",
        nativeSessionRef: null,
        reason: "empty_fork_session_id",
      };
    }

    return {
      strategy: "native_acp",
      nativeSessionRef: forkedId,
      ...(Array.isArray(resp?.configOptions) ? { configOptions: resp.configOptions } : {}),
    };
  } catch (err) {
    if (params.signal?.aborted) {
      return {
        strategy: "continuity_brief",
        nativeSessionRef: null,
        reason: "aborted",
      };
    }
    return {
      strategy: "continuity_brief",
      nativeSessionRef: null,
      reason: err instanceof Error ? `native_fork_failed: ${err.message}` : "native_fork_failed",
    };
  }
}
