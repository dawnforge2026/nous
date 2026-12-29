import {
  ChannelBindingRebindRequestSchema,
  ChannelConfigPatchSchema,
  ChannelTestPingRequestSchema,
} from "@nous/protocol";
import { printOut, type CliContext } from "../cli-helpers.js";

export function registerChannelsCommands(ctx: CliContext): void {
  const { program, hubApi } = ctx;

  const channelsCmd = program
    .command("channels")
    .description(
      "Inspect IM channel bridge adapters, manage conversation bindings, send owner test pings, and live-update routing config",
    );

  channelsCmd
    .command("list")
    .description("List registered IM channel adapters with sanitized health status, binding counts, and config")
    .action(async () => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(await hubApi("/api/v1/channels"), g.json);
    });

  channelsCmd
    .command("bindings <channelId>")
    .description("List sanitized external conversation -> Nous session bindings for a channel")
    .action(async (channelId: string) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/channels/${encodeURIComponent(channelId)}/bindings`),
        g.json,
      );
    });

  channelsCmd
    .command("rebind <channelId>")
    .description("Rebind an external conversation key to an existing Nous session")
    .requiredOption("--key <conversationKey>", "External conversation key to rebind")
    .requiredOption("--session <sessionId>", "Target Nous session ID")
    .action(async (channelId: string, opts: { key: string; session: string }) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const parsed = ChannelBindingRebindRequestSchema.safeParse({
        conversationKey: String(opts.key).trim(),
        sessionId: String(opts.session).trim(),
      });
      if (!parsed.success) {
        throw new Error(
          `Invalid rebind options: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
        );
      }
      printOut(
        await hubApi(`/api/v1/channels/${encodeURIComponent(channelId)}/bindings`, {
          method: "PUT",
          body: JSON.stringify(parsed.data),
        }),
        g.json,
      );
    });

  channelsCmd
    .command("unbind <channelId>")
    .description("Unbind an external conversation key so the next inbound message starts a fresh session")
    .requiredOption("--key <conversationKey>", "External conversation key to unbind")
    .action(async (channelId: string, opts: { key: string }) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const key = String(opts.key).trim();
      if (!key) {
        throw new Error("--key must be a non-empty conversationKey");
      }
      printOut(
        await hubApi(
          `/api/v1/channels/${encodeURIComponent(channelId)}/bindings/${encodeURIComponent(key)}`,
          { method: "DELETE" },
        ),
        g.json,
      );
    });

  channelsCmd
    .command("test <channelId>")
    .description("Send an owner-only connectivity test ping through a registered channel adapter")
    .option("--chat <targetChatId>", "Optional target external chat/conversation ID")
    .option("--text <msg>", "Optional ping message text")
    .action(async (channelId: string, opts: { chat?: string; text?: string }) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const raw: Record<string, unknown> = {};
      if (opts.chat !== undefined) raw.targetChatId = String(opts.chat).trim();
      if (opts.text !== undefined) raw.text = String(opts.text).trim();
      const parsed = ChannelTestPingRequestSchema.safeParse(raw);
      if (!parsed.success) {
        throw new Error(
          `Invalid test ping options: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
        );
      }
      printOut(
        await hubApi(`/api/v1/channels/${encodeURIComponent(channelId)}/test`, {
          method: "POST",
          body: JSON.stringify(parsed.data),
        }),
        g.json,
      );
    });

  channelsCmd
    .command("config")
    .description("Inspect or live-update IM channel non-owner security mode and default routing Bot")
    .option("--non-owner-mode <mode>", "Non-owner inbound policy: read_only_l0|ignore")
    .option("--default-bot <botId>", "Default routing Bot ID/name (pass 'clear' or 'null' to reset)")
    .action(async (opts: { nonOwnerMode?: string; defaultBot?: string }) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      if (opts.nonOwnerMode === undefined && opts.defaultBot === undefined) {
        const res = (await hubApi("/api/v1/channels")) as { config?: unknown };
        printOut({ config: res.config ?? null }, g.json);
        return;
      }

      const patchRaw: Record<string, unknown> = {};
      if (opts.nonOwnerMode !== undefined) {
        patchRaw.nonOwnerMode = String(opts.nonOwnerMode).trim();
      }
      if (opts.defaultBot !== undefined) {
        const trimmed = String(opts.defaultBot).trim();
        patchRaw.defaultBotId =
          trimmed === "" || trimmed.toLowerCase() === "clear" || trimmed.toLowerCase() === "null"
            ? null
            : trimmed;
      }

      const parsed = ChannelConfigPatchSchema.safeParse(patchRaw);
      if (!parsed.success) {
        throw new Error(
          `Invalid channels config options: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
        );
      }

      printOut(
        await hubApi("/api/v1/channels/config", {
          method: "PATCH",
          body: JSON.stringify(parsed.data),
        }),
        g.json,
      );
    });
}
