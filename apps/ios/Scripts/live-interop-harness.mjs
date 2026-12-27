#!/usr/bin/env node
/**
 * Real Node Hub + Blind Relay E2EE Interop Harness for Swift `NousCore` integration tests.
 * Boots compiled `createBlindRelayServer` + `HubServer`, seeds a Node/Bot/Session,
 * mints a 60s QR pairing ticket, emits a single-line JSON readiness payload on stdout,
 * and processes line-delimited JSON commands on stdin (`create_decision`, `emit_events`, `revoke_device`, `shutdown`).
 */
import { createInterface } from "node:readline";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "../../..");

const cloudRelayMod = await import(
  pathToFileURL(resolve(repoRoot, "packages/cloud-relay/dist/index.js")).href
);
const hubMod = await import(
  pathToFileURL(resolve(repoRoot, "apps/hub/dist/hub-server.js")).href
);

const { createBlindRelayServer } = cloudRelayMod;
const { HubServer } = hubMod;

const observedRelayFrames = [];
const relay = createBlindRelayServer({
  host: "127.0.0.1",
  port: 0,
  onOpaqueFrame: (frame) => {
    observedRelayFrames.push(frame.rawPayload);
  },
});
const relayInfo = await relay.start();

const adminToken = "swift-interop-admin-token";
const hub = new HubServer({
  host: "127.0.0.1",
  port: 0,
  dbPath: ":memory:",
  apiToken: adminToken,
  profileName: "home",
  networkBoundary: "lan_with_relay",
  relay: {
    enabled: true,
    relayUrl: relayInfo.url,
    allowLocalInsecureWs: true,
  },
  artifactPruneIntervalMs: 0,
  browserLeaseSweepIntervalMs: 0,
  lifecycleResumeDelayMs: 0,
});
const hubInfo = await hub.start();

const node = hub.orchestrator.upsertNode({
  id: "node_swift_interop",
  name: "Swift Interop Node",
  platform: "darwin",
  arch: "arm64",
  publicKey: "pub_swift_interop",
  capabilities: {
    acpProviders: ["codex-acp"],
    herdrCore: false,
    agentBrowser: false,
    osSandbox: "none",
    cow: "none",
  },
  status: "online",
});

const bot = hub.orchestrator.createBot({
  name: "InteropBot",
  defaultNodeId: node.id,
  defaultProvider: "codex-acp",
  defaultModel: "gpt-5.4",
  homeDir: "/tmp/nous-swift-interop-bot",
});

const sessionA = hub.orchestrator.createSession({
  botId: bot.id,
  title: "Swift E2EE Interop Session",
});

const sessionB = hub.orchestrator.createSession({
  botId: bot.id,
  title: "Background Session Beta",
});

const ticketRes = await fetch(`${hubInfo.baseUrl}/api/v1/devices/pairing-tickets`, {
  method: "POST",
  headers: {
    authorization: `Bearer ${adminToken}`,
    "content-type": "application/json",
  },
  body: JSON.stringify({ ttlSec: 120, hubName: "Interop Hub" }),
});
const ticketJson = await ticketRes.json();

function sendLine(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

sendLine({
  ready: true,
  hubUrl: hubInfo.baseUrl,
  relayUrl: relayInfo.url,
  adminToken,
  sessionId: sessionA.id,
  backgroundSessionId: sessionB.id,
  botId: bot.id,
  qrPayload: ticketJson.qrPayload,
});

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let cmd;
  try {
    cmd = JSON.parse(trimmed);
  } catch {
    return;
  }

  try {
    if (cmd.op === "create_decision") {
      const dec = hub.orchestrator.createDecisionRequest({
        sessionId: sessionA.id,
        title: "Interop Decision Card",
        question: "Approve Swift interop delta sync?",
        options: [
          { id: "yes", label: "Yes", recommended: true },
          { id: "no", label: "No" },
        ],
      });
      sendLine({ ok: true, op: "create_decision", decisionId: dec.id });
    } else if (cmd.op === "emit_events") {
      // Ephemeral delta on background session (MUST be filtered out by active_only)
      hub.eventBus.emitDelta({
        sessionId: sessionB.id,
        runId: "run_bg",
        generation: 1,
        delta: { type: "text_delta", text: "FILTERED_BG_DELTA" },
        timestamp: Date.now(),
      });
      // Ephemeral delta on active session (MUST arrive)
      hub.eventBus.emitDelta({
        sessionId: sessionA.id,
        runId: "run_active",
        generation: 1,
        delta: { type: "text_delta", text: "SWIFT_LIVE_EPHEMERAL_DELTA" },
        timestamp: Date.now(),
      });
      // Durable event on active session (MUST arrive)
      hub.eventBus.emitDurable({
        seq: 101,
        eventId: "evt_swift_durable_1",
        sessionId: sessionA.id,
        turnIndex: 1,
        generation: 1,
        kind: "assistant_final",
        payload: { finalText: "SWIFT_LIVE_DURABLE_FINAL" },
        createdAt: Date.now(),
      });
      sendLine({ ok: true, op: "emit_events" });
    } else if (cmd.op === "verify_opaque_relay") {
      const leaked = observedRelayFrames.some(
        (f) =>
          f.includes(adminToken) ||
          f.includes("SWIFT_LIVE_EPHEMERAL_DELTA") ||
          f.includes("Interop Decision Card"),
      );
      sendLine({
        ok: !leaked,
        op: "verify_opaque_relay",
        frameCount: observedRelayFrames.length,
        leaked,
      });
    } else if (cmd.op === "revoke_device") {
      const res = await fetch(
        `${hubInfo.baseUrl}/api/v1/devices/${encodeURIComponent(cmd.deviceId)}/revoke`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${adminToken}` },
        },
      );
      const json = await res.json();
      sendLine({ ok: res.ok, op: "revoke_device", status: res.status, result: json });
    } else if (cmd.op === "shutdown") {
      await hub.stop();
      await relay.stop();
      sendLine({ ok: true, op: "shutdown" });
      process.exit(0);
    }
  } catch (err) {
    sendLine({ ok: false, op: cmd.op, error: err instanceof Error ? err.message : String(err) });
  }
});

rl.on("close", async () => {
  try {
    await hub.stop();
    await relay.stop();
  } catch {
    // ignore
  }
  process.exit(0);
});
