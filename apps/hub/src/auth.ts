import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
} from "node:crypto";

export interface Ed25519KeyPairPem {
  publicKeyPem: string;
  privateKeyPem: string;
}

export function generateEd25519KeyPair(): Ed25519KeyPairPem {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

export function createChallengeNonce(): string {
  return randomBytes(32).toString("hex");
}

export function signChallenge(nonce: string, nodeId: string, privateKeyPem: string): string {
  const payload = Buffer.from(`${nodeId}:${nonce}`, "utf-8");
  const key = createPrivateKey(privateKeyPem);
  return sign(null, payload, key).toString("base64");
}

export function verifyChallengeSignature(
  nonce: string,
  nodeId: string,
  signatureBase64: string,
  publicKeyPem: string,
): boolean {
  try {
    const payload = Buffer.from(`${nodeId}:${nonce}`, "utf-8");
    const key = createPublicKey(publicKeyPem);
    const sig = Buffer.from(signatureBase64, "base64");
    return verify(null, payload, key, sig);
  } catch {
    return false;
  }
}
