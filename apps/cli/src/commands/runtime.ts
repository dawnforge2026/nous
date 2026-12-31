import { parseBoundedIntOption, type CliContext } from "../cli-helpers.js";
import { defaultProfilesBaseDir } from "../profile-lite.js";

export function registerRuntimeCommands(ctx: CliContext): void {
  const { program } = ctx;

  const hubCmd = program.command("hub").description("Manage the central Hub control plane");
  hubCmd
    .command("start")
    .option("--profile <name>", "Load isolated profile configuration (e.g. work, home)")
    .option("--profiles-root <dir>", "Base directory for isolated profiles", defaultProfilesBaseDir())
    .option("--host <host>", "Bind host")
    .option("--port <port>", "Bind port")
    .option("--public-base-url <url>", "Reachable public/LAN Hub base URL (e.g. http://192.168.1.10:8787)")
    .option(
      "--allow-public-insecure-cua-transport",
      "Explicitly allow Desktop/Mobile CUA RPC over non-loopback public cleartext ws:// links (use wss:// or Tailscale/WireGuard instead)",
    )
    .option(
      "--allow-insecure-desktop-cua-transport",
      "Legacy alias for --allow-public-insecure-cua-transport",
    )
    .option("--db <path>", "SQLite WAL database path")
    .option("--web-dist <dir>", "Optional built Web PWA dist directory to serve statically")
    .action(async (opts) => {
      const g = program.opts<{ token?: string; profile?: string }>();
      const resolvedProfile = opts.profile ?? g.profile;
      const port =
        opts.port !== undefined ? parseBoundedIntOption(opts.port, "--port", 0, 65535) : undefined;
      const { startHubRuntime } = await import("../runtime.js");
      const started = await startHubRuntime({
        profile: resolvedProfile,
        profilesRoot: opts.profilesRoot,
        host: opts.host,
        port,
        publicBaseUrl: opts.publicBaseUrl,
        allowPublicInsecureCuaTransport:
          opts.allowPublicInsecureCuaTransport || opts.allowInsecureDesktopCuaTransport
            ? true
            : undefined,
        allowInsecureDesktopCuaTransport: opts.allowInsecureDesktopCuaTransport ? true : undefined,
        dbPath: opts.db,
        webDistDir: opts.webDist,
        apiToken: g.token,
      });
      console.log(
        JSON.stringify({
          status: "hub_started",
          profile: started.profile,
          ...started.info,
          authEnabled: true,
          channels: started.channelsRegistered,
        }),
      );
      const shutdown = () => {
        void started.hub.stop().finally(() => process.exit(0));
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
  const nodeCmd = program.command("node").description("Manage a local execution Node Agent");
  nodeCmd
    .command("start")
    .option("--profile <name>", "Load isolated profile configuration (e.g. work, home)")
    .option("--profiles-root <dir>", "Base directory for isolated profiles", defaultProfilesBaseDir())
    .option("--hub-ws <url>", "Hub WebSocket URL (ws://.../ws/node)")
    .option("--node-id <id>", "Execution node ID")
    .option("--enroll-token <token>", "Enrollment token for first-time pairing to a non-loopback Hub")
    .option(
      "--handover-takeover",
      "Take over as primary generation while preserving an existing draining NodeAgent connection (also honors NOUS_HANDOVER_TAKEOVER=1)",
      false,
    )
    .action(async (opts) => {
      const g = program.opts<{ profile?: string }>();
      const resolvedProfile = opts.profile ?? g.profile;
      const { startNodeRuntime } = await import("../runtime.js");
      const started = await startNodeRuntime({
        profile: resolvedProfile,
        profilesRoot: opts.profilesRoot,
        hubWsUrl: opts.hubWs,
        nodeId: opts.nodeId,
        enrollToken: opts.enrollToken,
        handoverTakeover: opts.handoverTakeover ? true : undefined,
        onHandoverDrainComplete: () => {
          process.exit(0);
        },
      });
      console.log(
        JSON.stringify({
          status: "node_started",
          profile: started.profile,
          nodeId: started.nodeId,
          providers: started.providers,
        }),
      );
      const shutdown = () => {
        void started.agent.stop().finally(() => process.exit(0));
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
      if (process.platform !== "win32") {
        process.once("SIGUSR2", () => {
          started.agent.enterDrainHandover({ reason: "sigusr2" });
        });
      }
    });
  program
    .command("all-in-one")
    .description("Start Hub + local Node Agent together (single-machine mode)")
    .option("--profile <name>", "Load isolated profile configuration (e.g. work, home)")
    .option("--profiles-root <dir>", "Base directory for isolated profiles", defaultProfilesBaseDir())
    .option("--host <host>", "Bind host")
    .option("--port <port>", "Bind port")
    .option("--public-base-url <url>", "Reachable public/LAN Hub base URL (e.g. http://192.168.1.10:8787)")
    .option(
      "--allow-public-insecure-cua-transport",
      "Explicitly allow Desktop/Mobile CUA RPC over non-loopback public cleartext ws:// links (use wss:// or Tailscale/WireGuard instead)",
    )
    .option(
      "--allow-insecure-desktop-cua-transport",
      "Legacy alias for --allow-public-insecure-cua-transport",
    )
    .option("--node-id <id>", "Local node id")
    .option("--db <path>", "SQLite WAL database path")
    .option("--web-dist <dir>", "Optional built Web PWA dist directory to serve statically")
    .action(async (opts) => {
      const g = program.opts<{ token?: string; profile?: string }>();
      const resolvedProfile = opts.profile ?? g.profile;
      const port =
        opts.port !== undefined ? parseBoundedIntOption(opts.port, "--port", 0, 65535) : undefined;
      const { startAllInOneRuntime } = await import("../runtime.js");
      const started = await startAllInOneRuntime({
        profile: resolvedProfile,
        profilesRoot: opts.profilesRoot,
        host: opts.host,
        port,
        publicBaseUrl: opts.publicBaseUrl,
        allowPublicInsecureCuaTransport:
          opts.allowPublicInsecureCuaTransport || opts.allowInsecureDesktopCuaTransport
            ? true
            : undefined,
        allowInsecureDesktopCuaTransport: opts.allowInsecureDesktopCuaTransport ? true : undefined,
        nodeId: opts.nodeId,
        dbPath: opts.db,
        webDistDir: opts.webDist,
        apiToken: g.token,
      });
      console.log(
        JSON.stringify({
          status: "all_in_one_started",
          profile: started.profile,
          ...started.info,
          authEnabled: true,
          nodeId: started.nodeId,
          providers: started.providers,
          channels: started.channelsRegistered,
        }),
      );
      const shutdown = () => {
        void started.stop().finally(() => process.exit(0));
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
}
