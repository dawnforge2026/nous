import type { Hono } from "hono";
import { computePublicKeyFingerprint } from "@nous/cloud-relay";
import { GuardrailError } from "@nous/core-engine";
import {
  CLOUD_PORT_FORBIDDEN_BY_BOUNDARY,
  PairRelayPeerInputSchema,
  UpdateRelayPeerInputSchema,
} from "@nous/protocol";
import type { HubContext } from "../context.js";

/**
 * Layer 3 Hard Isolation REST API for optional self-hosted E2EE Blind Relay (`CloudPort`):
 * - `GET /api/v1/relay/status`: returns `{ allowed: false, enabled: false, reason: "CLOUD_PORT_FORBIDDEN_BY_BOUNDARY", portKind: "null" }`
 *   whenever `profile === "work"` or `networkBoundary === "intranet_only"`.
 * - Every other `/api/v1/relay/*` endpoint (`GET/POST /peers`, `PATCH /peers/:peerId`, `POST /peers/:peerId/revoke`)
 *   returns `HTTP 403 { error: "CLOUD_PORT_FORBIDDEN_BY_BOUNDARY" }` when disallowed.
 */
export function registerRelayRoutes(app: Hono, ctx: HubContext): void {
  const forbiddenBody = () => ({
    error: CLOUD_PORT_FORBIDDEN_BY_BOUNDARY,
    message: `E2EE CloudPort relay is strictly forbidden on profile "${ctx.profileName}" (networkBoundary="${ctx.networkBoundary}")`,
  });

  app.get("/api/v1/relay/status", (c) => {
    if (!ctx.cloudPortAllowed) {
      return c.json({
        allowed: false,
        enabled: false,
        reason: CLOUD_PORT_FORBIDDEN_BY_BOUNDARY,
        portKind: "null" as const,
        state: "disabled" as const,
        profile: ctx.profileName,
        networkBoundary: ctx.networkBoundary,
        relayUrl: null,
        hubFingerprint: null,
        hubPublicKeyPem: null,
        connectedPeerIds: [],
        activePeerCount: 0,
        totalPeerCount: 0,
        lastError: null,
      });
    }
    const status = ctx.cloudPort.getStatus();
    const peers = ctx.orchestrator.listRelayPeers();
    const activePeerCount = peers.filter((p) => p.status === "active").length;
    return c.json({
      ...status,
      profile: ctx.profileName,
      networkBoundary: ctx.networkBoundary,
      activePeerCount,
      totalPeerCount: peers.length,
    });
  });

  app.get("/api/v1/relay/peers", (c) => {
    if (!ctx.cloudPortAllowed) {
      return c.json(forbiddenBody(), 403);
    }
    const statusParam = c.req.query("status")?.trim();
    const status =
      statusParam === "active" || statusParam === "revoked" || statusParam === "all"
        ? statusParam
        : "all";
    return c.json({
      peers: ctx.orchestrator.listRelayPeers({ status }),
    });
  });

  app.post("/api/v1/relay/peers", async (c) => {
    if (!ctx.cloudPortAllowed) {
      return c.json(forbiddenBody(), 403);
    }
    try {
      const raw = (await c.req.json()) as Record<string, unknown>;
      const input = PairRelayPeerInputSchema.parse(raw);
      let fingerprint: string;
      try {
        fingerprint = computePublicKeyFingerprint(input.publicKeyPem);
      } catch (keyErr) {
        return c.json(
          {
            error: "INVALID_PUBLIC_KEY",
            message: keyErr instanceof Error ? keyErr.message : "Invalid Ed25519 public key PEM",
          },
          400,
        );
      }
      const peer = ctx.orchestrator.pairRelayPeer({
        peerId: input.peerId,
        label: input.label,
        publicKeyPem: input.publicKeyPem,
        fingerprint,
        scopes: input.scopes,
      });
      return c.json({ peer, fingerprint: peer.fingerprint }, 201);
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status =
          err.code === "RELAY_PEER_EXISTS" || err.code === "RELAY_PEER_DUPLICATE_FINGERPRINT"
            ? 409
            : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.patch("/api/v1/relay/peers/:peerId", async (c) => {
    if (!ctx.cloudPortAllowed) {
      return c.json(forbiddenBody(), 403);
    }
    const peerId = c.req.param("peerId");
    try {
      const raw = await c.req.json();
      const input = UpdateRelayPeerInputSchema.parse(raw);
      const updated = ctx.orchestrator.updateRelayPeer(peerId, input);
      if (!updated) {
        return c.json(
          { error: "RELAY_PEER_NOT_FOUND", message: `Unknown relay peer: ${peerId}` },
          404,
        );
      }
      return c.json({ ok: true, peer: updated });
    } catch (err) {
      if (err instanceof GuardrailError) {
        const status = err.code === "RELAY_PEER_NOT_FOUND" ? 404 : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/relay/peers/:peerId/revoke", (c) => {
    if (!ctx.cloudPortAllowed) {
      return c.json(forbiddenBody(), 403);
    }
    const peerId = c.req.param("peerId");
    const revoked = ctx.orchestrator.revokeRelayPeer(peerId);
    if (!revoked) {
      return c.json({ error: "RELAY_PEER_NOT_FOUND", message: `Unknown relay peer: ${peerId}` }, 404);
    }
    ctx.cloudPort.disconnectPeer(peerId, "PEER_REVOKED");
    ctx.services.relayTunnel.disconnectPeerChannels(peerId, "PEER_REVOKED");
    return c.json({ ok: true, peer: revoked });
  });
}
