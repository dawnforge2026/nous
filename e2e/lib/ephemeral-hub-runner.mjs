#!/usr/bin/env node
/**
 * Isolated child process entrypoint spawned by `e2e/lib/test-harness.mjs` (`startEphemeralHub`).
 *
 * Reads JSON configuration from stdin (avoiding token exposure in CLI argv or ambient env),
 * boots the compiled `@nous/hub` `HubServer`, emits a single-line `{ status: "hub_started", ... }`
 * JSON readiness marker on stdout, and exits cleanly on SIGTERM/SIGINT.
 */
import { pathToFileURL } from "node:url";

async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    throw new Error("ephemeral-hub-runner requires JSON configuration on stdin");
  }
  return JSON.parse(raw);
}

async function main() {
  const cfg = await readStdinJson();
  const { HubServer } = await import(pathToFileURL(cfg.hubDistEntry).href);

  const hub = new HubServer({
    host: cfg.host ?? "127.0.0.1",
    port: typeof cfg.port === "number" ? cfg.port : 0,
    dbPath: cfg.dbPath,
    artifactDir: cfg.artifactDir,
    knowledgeDir: cfg.knowledgeDir,
    ...(cfg.webDistDir ? { webDistDir: cfg.webDistDir } : {}),
    apiToken: cfg.token,
    allowedOrigins: Array.isArray(cfg.allowedOrigins)
      ? cfg.allowedOrigins
      : ["nous-app://localhost", "http://tauri.localhost"],
    allowAutoEnroll: cfg.allowAutoEnroll ?? true,
    requireNodeEnrollToken: cfg.requireNodeEnrollToken ?? false,
    outboxPollMs: cfg.outboxPollMs ?? 50,
    cronTickMs: cfg.cronTickMs ?? 60_000,
    nodePingIntervalMs: 0,
    uiPingIntervalMs: 0,
    artifactPruneIntervalMs: 0,
    browserLeaseSweepIntervalMs: 0,
    lifecycleResumeDelayMs: 0,
  });

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    void hub
      .stop()
      .catch(() => undefined)
      .finally(() => {
        process.exit(0);
      });
  };

  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);

  const info = await hub.start();
  process.stdout.write(
    `${JSON.stringify({
      status: "hub_started",
      host: info.host,
      port: info.port,
      wsNodeUrl: info.wsNodeUrl,
      wsUiUrl: info.wsUiUrl,
    })}\n`,
  );
}

main().catch((err) => {
  process.stderr.write(
    `[ephemeral-hub-runner] FATAL: ${err instanceof Error ? err.stack || err.message : String(err)}\n`,
  );
  process.exit(1);
});
