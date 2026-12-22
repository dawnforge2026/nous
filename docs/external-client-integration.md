# External Business Client Integration Guide

Nous separates **generic multi-machine AI orchestration** (Hub + Node Agents) from **domain-specific business workflows**. Heavy domain services (ticket triage bots, CI/CD orchestrators, internal enterprise assistants, custom mobile/web portals) do **not** need to be embedded inside Nous—they can integrate cleanly as external clients over the Hub HTTP REST API and `/ws/ui` WebSocket stream.

---

## 1. Authentication

All control-plane routes (`/api/v1/*`, `/ws/ui`, `/ws/browser/*`) require authentication:

- **Service-to-Service / CLI**: pass `Authorization: Bearer <NOUS_API_TOKEN>`.
  - Each isolated profile stores its `NOUS_API_TOKEN` inside `0600` `credentials.env` (never committed to Git).
- **WebSocket (`/ws/ui`)**:
  - In Node.js/backend clients, send `Authorization: Bearer <NOUS_API_TOKEN>` in the WS upgrade headers.
  - Browser clients authenticate once via `POST /api/v1/auth/session` to receive a `HttpOnly; SameSite=Strict` session cookie.

---

## 2. Core Integration Lifecycle

1. **Create (or reuse) an entity-scoped session**: `POST /api/v1/sessions`
   - Pass `entityKey` (e.g. `"ticket:INC-2026-001"` or `"pr:org/repo#42"`) to bind business entities to isolated sessions and enable cycle detection across multi-Bot delegations.
   - Optionally pass `worktreeId` when binding to an explicitly managed Git worktree (automatic per-turn checkpoints only run on managed worktree sessions).
2. **Subscribe to live events**: `WS /ws/ui`
   - Attach the `message` listener **before** awaiting `open` to avoid missing initial frames.
   - Filter incoming frames by `frame.event.sessionId === sessionId`:
     - `frame.scope === "ephemeral"`: real-time hot stream (`text_delta`, `thinking_delta`). Never persisted to SQLite.
     - `frame.scope === "durable"`: persisted state transitions (`tool_call`, `tool_result`, `approval_req`, `approval_res`, `usage`, `assistant_final`, `job_state`, `error`).
3. **Submit idempotent turns**: `POST /api/v1/sessions/:id/turns`
   - Always send an `Idempotency-Key` header (and optional `X-Caller-Id`) so retries never execute duplicate turns.
   - Note: if the session triggers automatic `hard_rollover`, the `202` receipt returns the successor `sessionId` and `rolledOverFrom`. Follow the returned `sessionId` for subsequent events and turns.
4. **Resolve L2 approvals synchronously**: `POST /api/v1/approvals/:approvalId/resolve`
   - When an `approval_req` durable event arrives, display the approval prompt in your own UI/IM workflow and resolve it with `allow_once`, `allow_session`, or `reject`.
5. **Mid-turn steering & atomic cascade cancel**:
   - Live steer an in-flight turn: `POST /api/v1/sessions/:id/steer` (`{ "text": "..." }`).
   - Atomically abort a session and its entire multi-node child delegation tree: `POST /api/v1/sessions/:id/cancel`.

---

## 3. Complete TypeScript Reference Client

```ts
import WebSocket from "ws";

const HUB_HTTP = process.env.NOUS_HUB_URL ?? "http://127.0.0.1:8787";
const HUB_WS = HUB_HTTP.replace(/^http/, "ws") + "/ws/ui";
const TOKEN = process.env.NOUS_API_TOKEN!;

const authHeaders = {
  "content-type": "application/json",
  authorization: `Bearer ${TOKEN}`,
};

async function runExternalWorkflow(botId: string, cwd: string) {
  // 1. Create an isolated session keyed by your business entity
  const sessRes = await fetch(`${HUB_HTTP}/api/v1/sessions`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      botId,
      entityKey: "ticket:INC-2026-001",
    }),
  });
  const { session } = (await sessRes.json()) as { session: { id: string } };
  let activeSessionId = session.id;

  // 2. Connect to /ws/ui (ALWAYS attach `message` listener before awaiting `open`)
  const ws = new WebSocket(HUB_WS, {
    headers: { authorization: `Bearer ${TOKEN}` },
  });

  ws.on("message", async (raw) => {
    const frame = JSON.parse(raw.toString("utf-8")) as {
      scope: "system" | "ephemeral" | "durable";
      event: Record<string, unknown>;
    };
    if (frame.scope === "system") return;
    if (frame.event.sessionId !== activeSessionId) return;

    if (frame.scope === "ephemeral") {
      const delta = frame.event.delta as { type: string; text?: string };
      if (delta.type === "text_delta" && delta.text) {
        process.stdout.write(delta.text);
      }
      return;
    }

    const kind = String(frame.event.kind ?? "");
    const payload = (frame.event.payload ?? {}) as Record<string, unknown>;

    if (kind === "approval_req") {
      // Surface to your business UI/owner and resolve via REST:
      const approvalId = String(payload.approvalId);
      await fetch(`${HUB_HTTP}/api/v1/approvals/${encodeURIComponent(approvalId)}/resolve`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          sessionId: activeSessionId,
          decision: "allow_once",
          resolvedBy: "external-service-owner",
        }),
      });
    } else if (kind === "assistant_final") {
      console.log("\n[DONE]", payload.finalText);
    }
  });

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  // 3. Submit an idempotent turn
  const turnRes = await fetch(`${HUB_HTTP}/api/v1/sessions/${activeSessionId}/turns`, {
    method: "POST",
    headers: {
      ...authHeaders,
      "x-caller-id": "ticket-orchestrator",
      "idempotency-key": "ticket-INC-2026-001-turn-1",
    },
    body: JSON.stringify({
      userPrompt: "Inspect recent error logs and summarize the root cause.",
      cwd,
    }),
  });
  const receipt = (await turnRes.json()) as { sessionId: string; runId: string };
  activeSessionId = receipt.sessionId; // Follow rollover successor automatically

  // 4. Optional: atomic cascade cancel across all nodes & child sessions
  // await fetch(`${HUB_HTTP}/api/v1/sessions/${activeSessionId}/cancel`, {
  //   method: "POST",
  //   headers: authHeaders,
  //   body: JSON.stringify({ reason: "operator_aborted" }),
  // });
}
```

---

## 4. Multi-Channel Routing Configuration (`profile.json`)

If you also mount multiple built-in IM channel instances (for example, two separate Feishu apps or Telegram + Webhook simultaneously), declare them in `profile.json` under `channels.instances` and map deterministic routing rules in `channels.routes` (never place plaintext secrets in `profile.json`—reference env keys in `0600` `credentials.env`):

```json
{
  "channels": {
    "enabled": ["feishu", "webhook", "web"],
    "nonOwnerMode": "read_only_l0",
    "instances": [
      {
        "id": "feishu-dev",
        "kind": "feishu",
        "appIdEnv": "FEISHU_DEV_APP_ID",
        "appSecretEnv": "FEISHU_DEV_APP_SECRET",
        "ownerIdsEnv": "FEISHU_OWNER_OPEN_IDS",
        "defaultBotId": "dev-bot"
      },
      {
        "id": "feishu-ops",
        "kind": "feishu",
        "appIdEnv": "FEISHU_OPS_APP_ID",
        "appSecretEnv": "FEISHU_OPS_APP_SECRET",
        "ownerIdsEnv": "FEISHU_OWNER_OPEN_IDS",
        "defaultBotId": "ops-bot"
      }
    ],
    "routes": [
      { "channelId": "feishu-dev", "mentionPattern": "@sec\\b", "botId": "sec-bot" },
      { "channelId": "feishu-dev", "conversationKey": "oc_release_room", "botId": "release-bot" }
    ]
  }
}
```

Route precedence (highest specificity first):
1. `mentionPattern` (+4) + `conversationKey` (+2) + `channelId` (+1)
2. Per-instance `defaultBotId`
3. Hub default Bot fallback
