import {
  CliError,
  parseBoundedIntOption,
  printOut,
  type CliContext,
} from "../cli-helpers.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function registerSidechatCommands(ctx: CliContext): void {
  const { program, hubApi } = ctx;

  const sideCmd = program
    .command("sidechat")
    .alias("sidechats")
    .description("Manage non-intrusive contextual Side Chats attached to a parent session");

  sideCmd
    .command("list <parentSessionId>")
    .description("List all sidechats belonging to a parent session")
    .action(async (parentSessionId: string) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(parentSessionId)}/sidechats`),
        g.json,
      );
    });

  sideCmd
    .command("create <parentSessionId>")
    .description("Create a new sidechat bound to a parent session (defaults to inheriting parent permission mode)")
    .option("--title <title>", "Optional explicit title")
    .option("--provider <provider>", "Optional independent provider override")
    .option("--model <model>", "Optional independent model override")
    .option("--effort <effort>", "Optional effort override (low|medium|high|xhigh|max)")
    .option("--permission-mode <mode>", "Permission mode override (inherit|full_access|auto_edit|ask|read_only)")
    .option("--can-run", "Legacy compat: inherit parent permission mode")
    .option("--no-can-run", "Legacy compat: create sidechat in read_only mode")
    .action(async (parentSessionId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const body: Record<string, unknown> = {
        ...(opts.title ? { title: String(opts.title) } : {}),
        ...(opts.provider ? { provider: String(opts.provider) } : {}),
        ...(opts.model ? { model: String(opts.model) } : {}),
        ...(opts.effort ? { effort: String(opts.effort) } : {}),
      };
      if (opts.permissionMode !== undefined) {
        const rawMode = String(opts.permissionMode).trim().toLowerCase();
        body.permissionMode = rawMode === "inherit" || rawMode === "follow" ? null : rawMode;
      } else if (opts.canRun === false) {
        body.canRun = false;
      } else if (opts.canRun === true) {
        body.canRun = true;
      }
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(parentSessionId)}/sidechats`, {
          method: "POST",
          body: JSON.stringify(body),
        }),
        g.json,
      );
    });

  sideCmd
    .command("update <sidechatId>")
    .description("Update a sidechat's title, permission mode, or closed state")
    .option("--title <title>", "New title (empty string clears)")
    .option("--permission-mode <mode>", "Permission mode (inherit|full_access|auto_edit|ask|read_only)")
    .option("--can-run", "Legacy compat: reset to inherit parent permission mode")
    .option("--no-can-run", "Legacy compat: force read_only mode")
    .option("--read-only", "Force read_only mode")
    .option("--close", "Mark sidechat tab as closed")
    .option("--reopen", "Reopen a closed sidechat tab")
    .action(async (sidechatId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const patch: Record<string, unknown> = {};
      if (opts.title !== undefined) patch.title = opts.title === "" ? null : String(opts.title);
      if (opts.permissionMode !== undefined) {
        const rawMode = String(opts.permissionMode).trim().toLowerCase();
        patch.permissionMode = rawMode === "inherit" || rawMode === "follow" ? null : rawMode;
      } else if (opts.readOnly || opts.canRun === false) {
        patch.permissionMode = "read_only";
      } else if (opts.canRun === true) {
        patch.permissionMode = null;
      }
      if (opts.close) patch.closed = true;
      if (opts.reopen) patch.closed = false;
      printOut(
        await hubApi(`/api/v1/sessions/${encodeURIComponent(sidechatId)}/sidechat`, {
          method: "PATCH",
          body: JSON.stringify(patch),
        }),
        g.json,
      );
    });

  sideCmd
    .command("ask <parentSessionId> <question>")
    .description("Create (or reuse) a sidechat on a parent session and send a side question")
    .option("--sidechat <sidechatId>", "Existing sidechat ID to continue instead of creating a new one")
    .option("--title <title>", "Optional explicit title when creating a new sidechat")
    .option("--provider <provider>", "Optional independent provider override")
    .option("--model <model>", "Optional independent model override")
    .option("--effort <effort>", "Optional effort override (low|medium|high|xhigh|max)")
    .option("--permission-mode <mode>", "Permission mode override (inherit|full_access|auto_edit|ask|read_only)")
    .option("--can-run", "Legacy compat: inherit parent permission mode")
    .option("--no-can-run", "Legacy compat: create sidechat in read_only mode")
    .option("--wait", "Wait for the sidechat turn to finish and print the final reply", false)
    .option("--wait-timeout-ms <ms>", "Max wait time in milliseconds when --wait is set", "120000")
    .action(async (parentSessionId: string, question: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const cleanQuestion = question.trim();
      if (!cleanQuestion) {
        throw new Error("Question must be a non-empty string.");
      }

      let sidechatId = typeof opts.sidechat === "string" ? opts.sidechat.trim() : "";
      let createdSidechat: Record<string, unknown> | undefined;

      if (!sidechatId) {
        const createBody: Record<string, unknown> = {
          firstQuestion: cleanQuestion,
          ...(opts.title ? { title: String(opts.title) } : {}),
          ...(opts.provider ? { provider: String(opts.provider) } : {}),
          ...(opts.model ? { model: String(opts.model) } : {}),
          ...(opts.effort ? { effort: String(opts.effort) } : {}),
        };
        if (opts.permissionMode !== undefined) {
          const rawMode = String(opts.permissionMode).trim().toLowerCase();
          createBody.permissionMode = rawMode === "inherit" || rawMode === "follow" ? null : rawMode;
        } else if (opts.canRun === false) {
          createBody.canRun = false;
        } else if (opts.canRun === true) {
          createBody.canRun = true;
        }
        const created = (await hubApi(
          `/api/v1/sessions/${encodeURIComponent(parentSessionId)}/sidechats`,
          {
            method: "POST",
            body: JSON.stringify(createBody),
          },
        )) as { sidechat: Record<string, unknown> & { id: string } };
        sidechatId = created.sidechat.id;
        createdSidechat = created.sidechat;
      }

      const turnReceipt = (await hubApi(
        `/api/v1/sessions/${encodeURIComponent(sidechatId)}/turns`,
        {
          method: "POST",
          body: JSON.stringify({
            userPrompt: cleanQuestion,
          }),
        },
      )) as Record<string, unknown>;

      if (!opts.wait) {
        printOut(
          {
            sidechatId,
            parentSessionId,
            ...(createdSidechat ? { sidechat: createdSidechat } : {}),
            turn: turnReceipt,
          },
          g.json,
        );
        return;
      }

      const waitTimeoutMs = parseBoundedIntOption(
        opts.waitTimeoutMs,
        "--wait-timeout-ms",
        1_000,
        600_000,
      );
      const deadline = Date.now() + waitTimeoutMs;
      let finalText = "";
      let status = "running";
      let printedApprovalHint = false;
      let terminalKind: "assistant_final" | "error" | "cancelled" | "idle" | null = null;
      while (Date.now() < deadline) {
        await sleep(350);
        const detail = (await hubApi(
          `/api/v1/sessions/${encodeURIComponent(sidechatId)}/events?tail=30`,
        )) as {
          session?: { status?: string };
          events?: Array<{ kind?: string; turnIndex?: number; payload?: Record<string, unknown> }>;
        };
        status = detail.session?.status ?? status;
        if (status === "awaiting_approval" && !printedApprovalHint) {
          printedApprovalHint = true;
          process.stderr.write(
            `[nous sidechat] SideChat "${sidechatId}" is awaiting Owner approval. Resolve via \`nous approvals list --session ${sidechatId}\` / \`nous approvals resolve <approvalId> --session ${sidechatId} --decision allow_once\` or the Web/iOS NeedsYou inbox.\n`,
          );
        }
        const events = detail.events ?? [];
        const targetTurn = Number(turnReceipt.turnIndex ?? 1);
        const finalEv = [...events]
          .reverse()
          .find((e) => {
            if (Number(e.turnIndex ?? 0) < targetTurn) return false;
            if (e.kind === "assistant_final" || e.kind === "error" || e.kind === "cancelled") {
              return true;
            }
            if (e.kind === "job_state" && e.payload?.state === "cancelled") {
              return true;
            }
            return false;
          });
        if (finalEv) {
          terminalKind =
            finalEv.kind === "assistant_final"
              ? "assistant_final"
              : finalEv.kind === "error"
                ? "error"
                : "cancelled";
          finalText =
            typeof finalEv.payload?.finalText === "string"
              ? finalEv.payload.finalText
              : typeof finalEv.payload?.message === "string"
                ? finalEv.payload.message
                : typeof finalEv.payload?.error === "string"
                  ? finalEv.payload.error
                  : typeof finalEv.payload?.reason === "string"
                    ? finalEv.payload.reason
                    : "";
          break;
        }
        if (status === "idle" || status === "closed") {
          terminalKind = "idle";
          break;
        }
      }

      if (terminalKind === null) {
        throw new CliError(
          `Timed out waiting for sidechat "${sidechatId}" turn completion after ${waitTimeoutMs}ms`,
          { code: "SIDECHAT_WAIT_TIMEOUT", exitCode: 1 },
        );
      }

      printOut(
        {
          sidechatId,
          parentSessionId,
          status,
          ...(terminalKind !== "assistant_final" && terminalKind !== "idle"
            ? { terminalKind }
            : {}),
          turn: turnReceipt,
          finalText,
        },
        g.json,
      );
      if (terminalKind === "error" || terminalKind === "cancelled") {
        process.exitCode = 1;
      }
    });
}
