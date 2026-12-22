import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface NodeIdentity {
  nodeId: string;
  publicKeyPem: string;
  privateKeyPem: string;
}

export function loadOrCreateNodeIdentity(nodeId: string, keyDir?: string): NodeIdentity {
  if (keyDir) {
    mkdirSync(keyDir, { recursive: true });
    const privPath = join(keyDir, `${nodeId}.ed25519.key`);
    const pubPath = join(keyDir, `${nodeId}.ed25519.pub`);
    if (existsSync(privPath) && existsSync(pubPath)) {
      return {
        nodeId,
        privateKeyPem: readFileSync(privPath, "utf-8"),
        publicKeyPem: readFileSync(pubPath, "utf-8"),
      };
    }
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    writeFileSync(privPath, privateKeyPem, { mode: 0o600 });
    writeFileSync(pubPath, publicKeyPem, { mode: 0o644 });
    return { nodeId, publicKeyPem, privateKeyPem };
  }

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    nodeId,
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

export function signNodeChallenge(nonce: string, identity: NodeIdentity): string {
  const payload = Buffer.from(`${identity.nodeId}:${nonce}`, "utf-8");
  return sign(null, payload, createPrivateKey(identity.privateKeyPem)).toString("base64");
}
