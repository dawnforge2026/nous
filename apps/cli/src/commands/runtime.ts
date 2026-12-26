import type { CliContext } from "../cli-helpers.js";
import { defaultProfilesBaseDir } from "../profiles.js";
import { startAllInOneRuntime, startHubRuntime, startNodeRuntime } from "../runtime.js";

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
      "--allow-insecure-desktop-cua-transport",
      "Explicitly allow Desktop CUA (computer.*) RPC over non-loopback cleartext ws:// links (trusted private LAN only)",
    )
    .option("--db <path>", "SQLite WAL database path")
    .option("--web-dist <dir>", "Optional built Web PWA dist directory to serve statically")
    .action(async (opts) => {
      const g = program.opts<{ token?: string }>();
      const started = await startHubRuntime({
        profile: opts.profile,
        profilesRoot: opts.profilesRoot,
        host: opts.host,
        port: opts.port ? Number(opts.port) : undefined,
        publicBaseUrl: opts.publicBaseUrl,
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
    .action(async (opts) => {
      const started = await startNodeRuntime({
        profile: opts.profile,
        profilesRoot: opts.profilesRoot,
        hubWsUrl: opts.hubWs,
        nodeId: opts.nodeId,
        enrollToken: opts.enrollToken,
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
      "--allow-insecure-desktop-cua-transport",
      "Explicitly allow Desktop CUA (computer.*) RPC over non-loopback cleartext ws:// links (trusted private LAN only)",
    )
    .option("--node-id <id>", "Local node id")
    .option("--db <path>", "SQLite WAL database path")
    .option("--web-dist <dir>", "Optional built Web PWA dist directory to serve statically")
    .action(async (opts) => {
      const g = program.opts<{ token?: string }>();
      const started = await startAllInOneRuntime({
        profile: opts.profile,
        profilesRoot: opts.profilesRoot,
        host: opts.host,
        port: opts.port ? Number(opts.port) : undefined,
        publicBaseUrl: opts.publicBaseUrl,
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
