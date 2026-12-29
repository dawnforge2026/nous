import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  timingSafeEqual,
  verify,
} from "node:crypto";

export const SESSION_COOKIE_NAME = "nous_session";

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

export function generateApiToken(): string {
  return `nous_${randomBytes(24).toString("hex")}`;
}

export function timingSafeTokenEqual(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = createHash("sha256").update(provided, "utf-8").digest();
  const b = createHash("sha256").update(expected, "utf-8").digest();
  return timingSafeEqual(a, b);
}

export function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (!authorizationHeader) return null;
  const trimmed = authorizationHeader.trim();
  if (!/^bearer\s+/i.test(trimmed)) return null;
  const token = trimmed.replace(/^bearer\s+/i, "").trim();
  return token.length > 0 ? token : null;
}

export function signSessionCookie(secret: string, expiresAtMs: number): string {
  const payload = `v1.${Math.trunc(expiresAtMs)}`;
  const sig = createHmac("sha256", secret).update(payload).digest("hex");
  return `${payload}.${sig}`;
}

export function verifySessionCookie(
  secret: string,
  cookieValue: string,
  nowMs = Date.now(),
): boolean {
  const parts = cookieValue.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return false;
  const expiresAtMs = Number(parts[1]);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) return false;
  const payload = `${parts[0]}.${parts[1]}`;
  const expectedSig = createHmac("sha256", secret).update(payload).digest("hex");
  return timingSafeTokenEqual(parts[2] ?? "", expectedSig);
}

export function parseCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}
