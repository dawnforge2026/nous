import { describe, expect, it } from "vitest";
import {
  createChallengeNonce,
  generateEd25519KeyPair,
  HubServer,
  signChallenge,
  verifyChallengeSignature,
} from "./index.js";

describe("@nous/hub", () => {
  it("generates Ed25519 keypairs, signs challenges, and rejects tampered signatures or wrong nodes", () => {
    const keys = generateEd25519KeyPair();
    const nonce = createChallengeNonce();
    const sig = signChallenge(nonce, "node-mac-1", keys.privateKeyPem);

    expect(verifyChallengeSignature(nonce, "node-mac-1", sig, keys.publicKeyPem)).toBe(true);
    expect(verifyChallengeSignature(nonce, "node-other", sig, keys.publicKeyPem)).toBe(false);
    expect(verifyChallengeSignature(`${nonce}x`, "node-mac-1", sig, keys.publicKeyPem)).toBe(false);

    const otherKeys = generateEd25519KeyPair();
    expect(verifyChallengeSignature(nonce, "node-mac-1", sig, otherKeys.publicKeyPem)).toBe(false);
  });

  it("starts and stops HubServer cleanly and serves /health", async () => {
    const hub = new HubServer({ dbPath: ":memory:" });
    const info = await hub.start();
    try {
      const res = await fetch(`${info.baseUrl}/health`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; connectedNodes: string[] };
      expect(body.ok).toBe(true);
      expect(body.connectedNodes).toEqual([]);
    } finally {
      await hub.stop();
    }
  });
});
