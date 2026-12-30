import { createDecipheriv, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createBlindRelayServer,
  E2eeRelayPeerClient,
  generateIdentityKeyPair,
  signDevicePairing,
} from "@nous/cloud-relay";
import { encryptBarkPayloadAes256Cbc, HubServer } from "./hub-server.js";
import { UiSocketHub } from "./ws/ui-socket.js";

const cleanupCallbacks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanupCallbacks.splice(0).reverse()) {
    await fn();
  }
});

function decryptBarkAes256Cbc(
  ciphertextB64: string,
  ivAscii16: string,
  keyBuf: Buffer,
): Record<string, unknown> {
  const decipher = createDecipheriv("aes-256-cbc", keyBuf, Buffer.from(ivAscii16, "utf8"));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(ciphertextB64, "base64")),
    decipher.final(),
  ]);
  return JSON.parse(plain.toString("utf8")) as Record<string, unknown>;
}

function seedBasicHub(hub: HubServer) {
  const node = hub.orchestrator.upsertNode({
    id: "node_ios_rt_1",
    name: "Test Node",
    platform: "linux",
    arch: "x64",
    publicKey: "pub_ios_rt_test",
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
    name: "Builder",
    defaultNodeId: node.id,
    defaultProvider: "codex-acp",
    defaultModel: "gpt-5.4",
    homeDir: join(tmpdir(), "nous-ios-rt-bot"),
  });
  const session = hub.orchestrator.createSession({
    botId: bot.id,
    title: "Tool-Heavy Session",
  });
  return { node, bot, session };
}

describe("@nous/hub iOS Core Runtime Track 1: turnsLimit, Bark 32-char E2EE & Clear Key, Friendly Hub Metadata & Relay Keepalive", () => {
  it("supports turn-aligned history pagination (`turnsLimit`) on tool-heavy sessions in both tail and beforeSeq modes", async () => {
    const hub = new HubServer({
      dbPath: ":memory:",
      profileName: "home",
      networkBoundary: "lan",
      apiToken: "tok_turns_test",
    });
    const info = await hub.start();
    cleanupCallbacks.push(() => hub.stop());

    const { session } = seedBasicHub(hub);
    const insertEvent = hub.coreDb.db.prepare(
      `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, superseded, created_at)
       VALUES (?, ?, ?, 1, ?, ?, 0, ?)`,
    );

    // Insert 6 turns, each with 1 user_msg + 80 tool_call/tool_result events + 1 assistant_final = 82 events/turn (492 total)
    let ts = 1_700_000_000_000;
    for (let turn = 1; turn <= 6; turn += 1) {
      insertEvent.run(
        `ev_t${turn}_u`,
        session.id,
        turn,
        "user_msg",
        JSON.stringify({ text: `Prompt ${turn}` }),
        ts++,
      );
      for (let t = 1; t <= 40; t += 1) {
        insertEvent.run(
          `ev_t${turn}_tc_${t}`,
          session.id,
          turn,
          "tool_call",
          JSON.stringify({ name: "run_command", toolCallId: `tc_${turn}_${t}` }),
          ts++,
        );
        insertEvent.run(
          `ev_t${turn}_tr_${t}`,
          session.id,
          turn,
          "tool_result",
          JSON.stringify({ name: "run_command", toolCallId: `tc_${turn}_${t}`, ok: true }),
          ts++,
        );
      }
      insertEvent.run(
        `ev_t${turn}_a`,
        session.id,
        turn,
        "assistant_final",
        JSON.stringify({ finalText: `Answer ${turn}` }),
        ts++,
      );
    }

    const headers = { Authorization: "Bearer tok_turns_test" };

    // 1. Tail mode with turnsLimit=2 -> returns complete turns 5 & 6 (164 events), hasMore=true
    const res1 = await fetch(
      `${info.baseUrl}/api/v1/sessions/${session.id}/events?turnsLimit=2&tail=60`,
      { headers },
    );
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as {
      events: Array<{ seq: number; turnIndex: number; kind: string }>;
      hasMore: boolean;
    };
    expect(body1.events).toHaveLength(164);
    expect(body1.hasMore).toBe(true);
    expect(new Set(body1.events.map((e) => e.turnIndex))).toEqual(new Set([5, 6]));
    expect(body1.events[0]!.kind).toBe("user_msg");
    expect(body1.events[body1.events.length - 1]!.kind).toBe("assistant_final");

    // 2. beforeSeq pagination with turnsLimit=2 -> returns complete turns 3 & 4 (164 events), hasMore=true
    const earliest1 = body1.events[0]!.seq;
    const res2 = await fetch(
      `${info.baseUrl}/api/v1/sessions/${session.id}/events?beforeSeq=${earliest1}&turnsLimit=2&limit=60`,
      { headers },
    );
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as {
      events: Array<{ seq: number; turnIndex: number; kind: string }>;
      hasMore: boolean;
    };
    expect(body2.events).toHaveLength(164);
    expect(body2.hasMore).toBe(true);
    expect(new Set(body2.events.map((e) => e.turnIndex))).toEqual(new Set([3, 4]));
    expect(body2.events[0]!.kind).toBe("user_msg");

    // 3. Final page with turnsLimit=5 -> returns remaining turns 1 & 2 (164 events), hasMore=false
    const earliest2 = body2.events[0]!.seq;
    const res3 = await fetch(
      `${info.baseUrl}/api/v1/sessions/${session.id}/events?beforeSeq=${earliest2}&turnsLimit=5`,
      { headers },
    );
    expect(res3.status).toBe(200);
    const body3 = (await res3.json()) as {
      events: Array<{ seq: number; turnIndex: number; kind: string }>;
      hasMore: boolean;
    };
    expect(body3.events).toHaveLength(164);
    expect(body3.hasMore).toBe(false);
    expect(new Set(body3.events.map((e) => e.turnIndex))).toEqual(new Set([1, 2]));

    // 4. maxEvents cap drops partially clipped oldest turn cleanly without splitting tool chain
    const resCapped = await fetch(
      `${info.baseUrl}/api/v1/sessions/${session.id}/events?turnsLimit=5&maxEvents=200`,
      { headers },
    );
    expect(resCapped.status).toBe(200);
    const bodyCapped = (await resCapped.json()) as {
      events: Array<{ seq: number; turnIndex: number; kind: string }>;
      hasMore: boolean;
    };
    // 2 turns = 164 <= 200; 3rd turn would overflow 200 so turn 4 is dropped cleanly -> complete turns 5 & 6
    expect(bodyCapped.events).toHaveLength(164);
    expect(new Set(bodyCapped.events.map((e) => e.turnIndex))).toEqual(new Set([5, 6]));
    expect(bodyCapped.hasMore).toBe(true);

    // 5. Backward compatibility when turnsLimit is omitted
    const resLegacy = await fetch(
      `${info.baseUrl}/api/v1/sessions/${session.id}/events?tail=50`,
      { headers },
    );
    expect(resLegacy.status).toBe(200);
    const bodyLegacy = (await resLegacy.json()) as {
      events: Array<{ seq: number }>;
      hasMore: boolean;
    };
    expect(bodyLegacy.events).toHaveLength(50);
    expect(bodyLegacy.hasMore).toBe(true);
  });

  it("supports turn-aligned pagination (`turnsLimit`, `maxEvents`, `beforeSeq`, `hasMore`) on edge_kind='sidechat' sessions including oversized single turns", async () => {
    const hub = new HubServer({
      dbPath: ":memory:",
      profileName: "home",
      networkBoundary: "lan",
      apiToken: "tok_sidechat_turns_test",
    });
    const info = await hub.start();
    cleanupCallbacks.push(() => hub.stop());

    const { session: parentSession } = seedBasicHub(hub);
    const headers = {
      Authorization: "Bearer tok_sidechat_turns_test",
      "Content-Type": "application/json",
    };

    // Create a real edge_kind='sidechat' session via Hub API
    const createRes = await fetch(
      `${info.baseUrl}/api/v1/sessions/${parentSession.id}/sidechats`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ firstQuestion: "Inspect multi-turn sidechat pagination" }),
      },
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { sidechat: { id: string } };
    const sidechatId = created.sidechat.id;

    const insertEvent = hub.coreDb.db.prepare(
      `INSERT INTO session_events (event_id, session_id, turn_index, generation, kind, payload_json, superseded, created_at)
       VALUES (?, ?, ?, 1, ?, ?, 0, ?)`,
    );

    // Seed 5 tool-heavy turns (each 1 user_msg + 40 tool events + 1 assistant_final = 42 events/turn -> 210 total > 120)
    let ts = 1_710_000_000_000;
    for (let turn = 1; turn <= 5; turn += 1) {
      insertEvent.run(
        `sc_t${turn}_u`,
        sidechatId,
        turn,
        "user_msg",
        JSON.stringify({ text: `Sidechat Prompt ${turn}` }),
        ts++,
      );
      for (let t = 1; t <= 20; t += 1) {
        insertEvent.run(
          `sc_t${turn}_tc_${t}`,
          sidechatId,
          turn,
          "tool_call",
          JSON.stringify({ name: "read_file", toolCallId: `sc_tc_${turn}_${t}` }),
          ts++,
        );
        insertEvent.run(
          `sc_t${turn}_tr_${t}`,
          sidechatId,
          turn,
          "tool_result",
          JSON.stringify({ name: "read_file", toolCallId: `sc_tc_${turn}_${t}`, ok: true }),
          ts++,
        );
      }
      insertEvent.run(
        `sc_t${turn}_a`,
        sidechatId,
        turn,
        "assistant_final",
        JSON.stringify({ finalText: `Sidechat Answer ${turn}` }),
        ts++,
      );
    }

    // Page 1: turnsLimit=2&maxEvents=600 -> complete turns 4 & 5 (84 events), hasMore=true
    const p1 = (await (
      await fetch(
        `${info.baseUrl}/api/v1/sessions/${sidechatId}/events?turnsLimit=2&maxEvents=600`,
        { headers },
      )
    ).json()) as {
      events: Array<{ seq: number; turnIndex: number; kind: string }>;
      hasMore: boolean;
    };
    expect(p1.events).toHaveLength(84);
    expect(p1.hasMore).toBe(true);
    expect(new Set(p1.events.map((e) => e.turnIndex))).toEqual(new Set([4, 5]));
    expect(p1.events[0]!.kind).toBe("user_msg");

    // Page 2: beforeSeq -> complete turns 2 & 3 (84 events), hasMore=true
    const p2 = (await (
      await fetch(
        `${info.baseUrl}/api/v1/sessions/${sidechatId}/events?beforeSeq=${p1.events[0]!.seq}&turnsLimit=2&maxEvents=600`,
        { headers },
      )
    ).json()) as {
      events: Array<{ seq: number; turnIndex: number; kind: string }>;
      hasMore: boolean;
    };
    expect(p2.events).toHaveLength(84);
    expect(p2.hasMore).toBe(true);
    expect(new Set(p2.events.map((e) => e.turnIndex))).toEqual(new Set([2, 3]));
    expect(p2.events[0]!.kind).toBe("user_msg");

    // Page 3: beforeSeq -> remaining turn 1 (42 events), hasMore=false
    const p3 = (await (
      await fetch(
        `${info.baseUrl}/api/v1/sessions/${sidechatId}/events?beforeSeq=${p2.events[0]!.seq}&turnsLimit=2&maxEvents=600`,
        { headers },
      )
    ).json()) as {
      events: Array<{ seq: number; turnIndex: number; kind: string }>;
      hasMore: boolean;
    };
    expect(p3.events).toHaveLength(42);
    expect(p3.hasMore).toBe(false);
    expect(new Set(p3.events.map((e) => e.turnIndex))).toEqual(new Set([1]));
    expect(p3.events[0]!.kind).toBe("user_msg");

    // Oversized single turn exceeding maxEvents (e.g. Turn 5 has 42 events, cap maxEvents=20)
    const oversizedP1 = (await (
      await fetch(
        `${info.baseUrl}/api/v1/sessions/${sidechatId}/events?turnsLimit=2&maxEvents=20`,
        { headers },
      )
    ).json()) as {
      events: Array<{ seq: number; turnIndex: number; kind: string }>;
      hasMore: boolean;
    };
    expect(oversizedP1.events).toHaveLength(20);
    expect(oversizedP1.hasMore).toBe(true);
    expect(new Set(oversizedP1.events.map((e) => e.turnIndex))).toEqual(new Set([5]));

    const oversizedP2 = (await (
      await fetch(
        `${info.baseUrl}/api/v1/sessions/${sidechatId}/events?beforeSeq=${oversizedP1.events[0]!.seq}&turnsLimit=1&maxEvents=25`,
        { headers },
      )
    ).json()) as {
      events: Array<{ seq: number; turnIndex: number; kind: string }>;
      hasMore: boolean;
    };
    // Remaining 22 events of turn 5 fit in maxEvents=25 with user_msg at index 0, still hasMore=true for turns 1..4
    expect(oversizedP2.events).toHaveLength(22);
    expect(oversizedP2.events[0]!.kind).toBe("user_msg");
    expect(oversizedP2.hasMore).toBe(true);
  });

  it("supports Bark 32-char UTF-8 ASCII keys, 44-char Base64 keys, and clearing encryptionKey via PUT /push", async () => {
    // 1. Direct unit check of encryptBarkPayloadAes256Cbc with BOTH formats
    const asciiKey32 = "AbCdEfGhIjKlMnOpQrStUvWxYz012345";
    expect(Buffer.from(asciiKey32, "utf8").byteLength).toBe(32);
    const encAscii = encryptBarkPayloadAes256Cbc(
      { title: "Nous", body: "32-char ASCII interop" },
      asciiKey32,
      "1234567890abcdef",
    );
    const decAscii = decryptBarkAes256Cbc(
      encAscii.ciphertext,
      encAscii.iv,
      Buffer.from(asciiKey32, "utf8"),
    );
    expect(decAscii).toEqual({ title: "Nous", body: "32-char ASCII interop" });

    const raw32 = randomBytes(32);
    const b64Key44 = raw32.toString("base64");
    expect(b64Key44.length).toBe(44);
    const encB64 = encryptBarkPayloadAes256Cbc(
      { title: "Nous", body: "44-char Base64 interop" },
      b64Key44,
      "abcdef1234567890",
    );
    const decB64 = decryptBarkAes256Cbc(encB64.ciphertext, encB64.iv, raw32);
    expect(decB64).toEqual({ title: "Nous", body: "44-char Base64 interop" });

    // 2. REST lifecycle: save 32-char key -> clear via encryptionKeyB64: "" -> save 44-char key -> clear via clearEncryptionKey: true
    const hub = new HubServer({
      dbPath: ":memory:",
      profileName: "home",
      networkBoundary: "lan",
      apiToken: "tok_bark_test",
    });
    const info = await hub.start();
    cleanupCallbacks.push(() => hub.stop());

    const peerId = generateIdentityKeyPair();
    const device = hub.orchestrator.registerClientDevice({
      label: "iPhone Bark Test",
      platform: "ios",
      publicKeyPem: peerId.publicKeyPem,
      fingerprint: peerId.fingerprint,
      tokenHash: "a".repeat(64),
      scopes: ["full"],
    });

    const headers = {
      Authorization: "Bearer tok_bark_test",
      "Content-Type": "application/json",
    };

    const put1 = await fetch(`${info.baseUrl}/api/v1/devices/${device.deviceId}/push`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        provider: "bark",
        endpointUrl: "https://push.example.org",
        deviceKeyOrToken: "BARKKEY1234567890",
        encryptionKeyB64: asciiKey32,
        enabled: true,
      }),
    });
    expect(put1.status).toBe(200);
    const body1 = (await put1.json()) as { channel: { hasEncryptionKey: boolean } };
    expect(body1.channel.hasEncryptionKey).toBe(true);
    expect(hub.orchestrator.getDevicePushChannelInternal(device.deviceId)?.encryptionKeyB64).toBe(
      asciiKey32,
    );

    // Clear with empty string
    const put2 = await fetch(`${info.baseUrl}/api/v1/devices/${device.deviceId}/push`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        provider: "bark",
        encryptionKeyB64: "",
      }),
    });
    expect(put2.status).toBe(200);
    const body2 = (await put2.json()) as { channel: { hasEncryptionKey: boolean } };
    expect(body2.channel.hasEncryptionKey).toBe(false);
    expect(
      hub.orchestrator.getDevicePushChannelInternal(device.deviceId)?.encryptionKeyB64,
    ).toBeNull();

    // Set 44-char base64 key, then clear with clearEncryptionKey: true
    const put3 = await fetch(`${info.baseUrl}/api/v1/devices/${device.deviceId}/push`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        provider: "bark",
        encryptionKeyB64: b64Key44,
      }),
    });
    expect(put3.status).toBe(200);
    expect(
      hub.orchestrator.getDevicePushChannelInternal(device.deviceId)?.encryptionKeyB64,
    ).toBe(b64Key44);

    const put4 = await fetch(`${info.baseUrl}/api/v1/devices/${device.deviceId}/push`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        provider: "bark",
        clearEncryptionKey: true,
      }),
    });
    expect(put4.status).toBe(200);
    const body4 = (await put4.json()) as { channel: { hasEncryptionKey: boolean } };
    expect(body4.channel.hasEncryptionKey).toBe(false);
    expect(
      hub.orchestrator.getDevicePushChannelInternal(device.deviceId)?.encryptionKeyB64,
    ).toBeNull();
  });

  it("plumbs friendly hubDisplayName, ignores raw IP:port hubName, persists stable hubInstanceId, and includes approval expiresAt", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "nous-hub-meta-"));
    cleanupCallbacks.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const dbPath = join(tmpDir, "hub.sqlite");

    const hub1 = new HubServer({
      dbPath,
      profileName: "home",
      hubDisplayName: "Home Studio Mac",
      networkBoundary: "lan",
      approvalTimeoutMs: 180_000,
      apiToken: "tok_meta_test",
    });
    const info1 = await hub1.start();
    const { session } = seedBasicHub(hub1);

    const approvalCreatedAt = Date.now();
    hub1.orchestrator.recordApprovalRequest({
      approvalId: "appr_exp_1",
      sessionId: session.id,
      runId: "run_exp_1",
      generation: 1,
      source: "acp_permission_request",
      level: "L2",
      toolName: "run_command",
      summary: "Run deployment script",
      createdAt: approvalCreatedAt,
    });

    const headers = {
      Authorization: "Bearer tok_meta_test",
      "Content-Type": "application/json",
    };

    // 1. Pairing ticket ignores raw IP:port and falls back to friendly hubDisplayName
    const ticketRes = await fetch(`${info1.baseUrl}/api/v1/devices/pairing-tickets`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        ttlSec: 60,
        hubName: "192.168.1.42:8787",
      }),
    });
    expect(ticketRes.status).toBe(201);
    const ticketBody = (await ticketRes.json()) as {
      ticket: string;
      qrPayload: { hubName: string; profile: string };
    };
    expect(ticketBody.qrPayload.hubName).toBe("Home Studio Mac");
    expect(ticketBody.qrPayload.profile).toBe("home");

    // 2. Pair response includes friendly hubName, profileName, hubInstanceId
    const phoneIdentity = generateIdentityKeyPair();
    const sig = signDevicePairing({
      identity: phoneIdentity,
      ticket: ticketBody.ticket,
      label: "iPhone 17 Pro",
      platform: "ios",
    });
    const pairRes = await fetch(`${info1.baseUrl}/api/v1/devices/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticket: ticketBody.ticket,
        label: "iPhone 17 Pro",
        platform: "ios",
        publicKeyPem: phoneIdentity.publicKeyPem,
        signatureB64: sig,
      }),
    });
    expect(pairRes.status).toBe(201);
    const pairBody = (await pairRes.json()) as {
      hubName: string;
      profileName: string;
      hubInstanceId: string;
      hubFingerprint: string | null;
    };
    expect(pairBody.hubName).toBe("Home Studio Mac");
    expect(pairBody.profileName).toBe("home");
    expect(pairBody.hubInstanceId).toMatch(/^hub_[a-f0-9]{16}$/);
    expect(pairBody.hubFingerprint).toBeNull();

    // 3. Bootstrap returns hubName, profileName, hubInstanceId, hubFingerprint & approval expiresAt
    const bootRes = await fetch(`${info1.baseUrl}/api/v1/bootstrap?view=mobile`, { headers });
    expect(bootRes.status).toBe(200);
    const bootBody = (await bootRes.json()) as {
      hubName: string;
      profileName: string;
      hubInstanceId: string;
      hubFingerprint: string | null;
      inbox: { pendingApprovals: Array<{ approvalId: string; createdAt: number; expiresAt?: number }> };
    };
    expect(bootBody.hubName).toBe("Home Studio Mac");
    expect(bootBody.profileName).toBe("home");
    expect(bootBody.hubInstanceId).toBe(pairBody.hubInstanceId);
    expect(bootBody.hubFingerprint).toBeNull();
    const firstApproval = bootBody.inbox.pendingApprovals[0];
    expect(firstApproval?.approvalId).toBe("appr_exp_1");
    expect(firstApproval?.expiresAt).toBe((firstApproval?.createdAt ?? 0) + 180_000);

    await hub1.stop();

    // 4. Restarting Hub on same DB preserves stable hubInstanceId
    const hub2 = new HubServer({
      dbPath,
      profileName: "home",
      hubDisplayName: "Home Studio Mac",
      networkBoundary: "lan",
      apiToken: "tok_meta_test",
    });
    const info2 = await hub2.start();
    cleanupCallbacks.push(() => hub2.stop());

    const bootRes2 = await fetch(`${info2.baseUrl}/api/v1/bootstrap?view=mobile`, { headers });
    const bootBody2 = (await bootRes2.json()) as { hubInstanceId: string };
    expect(bootBody2.hubInstanceId).toBe(pairBody.hubInstanceId);
  });

  it("refreshes virtual /ws/ui lastSeenAt on tunnel keepalive so cellular E2EE relay stays connected past IDLE_TIMEOUT", async () => {
    // 1. Direct UiSocketHub unit check for touchPeerVirtualClients
    const socketHub = new UiSocketHub({
      uiPingIntervalMs: 30,
      virtualClientIdleTimeoutMs: 120,
    });
    let closedPeerA: { code?: number; reason?: string } | null = null;
    let closedPeerB: { code?: number; reason?: string } | null = null;
    let openA = true;
    let openB = true;

    socketHub.attachVirtualClient(
      {
        id: "peerA:vws1",
        peerId: "peerA",
        isOpen: () => openA,
        bufferedAmount: () => 0,
        send: () => undefined,
        close: (code, reason) => {
          openA = false;
          closedPeerA = { code, reason };
        },
      },
      [],
    );
    socketHub.attachVirtualClient(
      {
        id: "peerB:vws1",
        peerId: "peerB",
        isOpen: () => openB,
        bufferedAmount: () => 0,
        send: () => undefined,
        close: (code, reason) => {
          openB = false;
          closedPeerB = { code, reason };
        },
      },
      [],
    );

    socketHub.startHeartbeat();
    cleanupCallbacks.push(() => socketHub.closeAll());

    // Periodically touch peerA (simulating tunnel_ping keepalive) while peerB stays silent
    for (let i = 0; i < 6; i += 1) {
      await new Promise((r) => setTimeout(r, 35));
      expect(socketHub.touchPeerVirtualClients("peerA")).toBe(1);
    }

    expect(closedPeerA).toBeNull();
    expect(closedPeerB).toEqual({ code: 1001, reason: "IDLE_TIMEOUT" });

    // 2. End-to-end E2EE Relay check: tunnel_ping over RelayTunnelService refreshes virtual /ws/ui
    const relay = createBlindRelayServer({ host: "127.0.0.1", port: 0 });
    const relayInfo = await relay.start();
    cleanupCallbacks.push(() => relay.stop());

    const hub = new HubServer({
      dbPath: ":memory:",
      profileName: "home",
      networkBoundary: "lan_with_relay",
      apiToken: "tok_relay_keepalive",
      relay: {
        enabled: true,
        relayUrl: relayInfo.url,
        allowLocalInsecureWs: true,
      },
    });
    const hubInfo = await hub.start();
    cleanupCallbacks.push(() => hub.stop());

    const peerId = generateIdentityKeyPair();
    const ticketRes = await fetch(`${hubInfo.baseUrl}/api/v1/devices/pairing-tickets`, {
      method: "POST",
      headers: {
        Authorization: "Bearer tok_relay_keepalive",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ttlSec: 60 }),
    });
    const ticketBody = (await ticketRes.json()) as {
      ticket: string;
      qrPayload: {
        relay: { url: string; roomId: string; hubFingerprint: string; hubPublicKeyPem: string };
      };
    };
    const sig = signDevicePairing({
      identity: peerId,
      ticket: ticketBody.ticket,
      label: "Relay Keepalive Phone",
      platform: "ios",
    });
    const pairRes = await fetch(`${hubInfo.baseUrl}/api/v1/devices/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticket: ticketBody.ticket,
        label: "Relay Keepalive Phone",
        platform: "ios",
        publicKeyPem: peerId.publicKeyPem,
        signatureB64: sig,
      }),
    });
    expect(pairRes.status).toBe(201);

    const peer = new E2eeRelayPeerClient({
      relayUrl: ticketBody.qrPayload.relay.url,
      roomId: ticketBody.qrPayload.relay.roomId,
      hubPublicKeyPem: ticketBody.qrPayload.relay.hubPublicKeyPem,
      peerIdentity: peerId,
      allowLocalInsecureWs: true,
    });
    await peer.connect();
    cleanupCallbacks.push(() => peer.close());

    const pong = await peer.pingTunnel();
    expect(pong.serverTimestamp).toBeGreaterThan(0);

    const receivedTypes: string[] = [];
    const vws = await peer.openVirtualWs("/ws/ui", {
      onMessage: (raw) => {
        try {
          const parsed = JSON.parse(raw) as { scope?: string; event?: { type?: string } };
          if (parsed.event?.type) receivedTypes.push(parsed.event.type);
        } catch {
          // ignore
        }
      },
    });
    cleanupCallbacks.push(() => vws.close());

    const pong2 = await peer.pingTunnel();
    expect(pong2.serverTimestamp).toBeGreaterThanOrEqual(pong.serverTimestamp);

    const deadline = Date.now() + 3_000;
    while (!receivedTypes.includes("hello") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(receivedTypes).toContain("hello");
  });
});
