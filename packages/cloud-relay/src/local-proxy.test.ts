import { describe, expect, it } from "vitest";
import {
  createLocalRelayProxyServer,
  generateIdentityKeyPair,
  isAllowedLocalProxyHost,
  isAllowedLocalProxyOrigin,
  isLoopbackBindHost,
} from "./index.js";

describe("@nous/cloud-relay local relay proxy security guards", () => {
  it("identifies loopback bind hosts accurately", () => {
    expect(isLoopbackBindHost("127.0.0.1")).toBe(true);
    expect(isLoopbackBindHost("localhost")).toBe(true);
    expect(isLoopbackBindHost("::1")).toBe(true);
    expect(isLoopbackBindHost("[::1]")).toBe(true);
    expect(isLoopbackBindHost("127.0.1.1")).toBe(true);

    expect(isLoopbackBindHost("0.0.0.0")).toBe(false);
    expect(isLoopbackBindHost("::")).toBe(false);
    expect(isLoopbackBindHost("192.0.2.10")).toBe(false);
    expect(isLoopbackBindHost("evil.example")).toBe(false);
  });

  it("enforces strict Host header validation to block DNS rebinding", () => {
    expect(isAllowedLocalProxyHost("127.0.0.1:18787", "127.0.0.1", 18787)).toBe(true);
    expect(isAllowedLocalProxyHost("localhost:18787", "127.0.0.1", 18787)).toBe(true);
    expect(isAllowedLocalProxyHost("[::1]:18787", "127.0.0.1", 18787)).toBe(true);

    // DNS rebinding / mismatched port / missing Host MUST fail
    expect(isAllowedLocalProxyHost(undefined, "127.0.0.1", 18787)).toBe(false);
    expect(isAllowedLocalProxyHost("", "127.0.0.1", 18787)).toBe(false);
    expect(isAllowedLocalProxyHost("evil.example:18787", "127.0.0.1", 18787)).toBe(false);
    expect(isAllowedLocalProxyHost("127.0.0.1:9999", "127.0.0.1", 18787)).toBe(false);
    expect(isAllowedLocalProxyHost("127.0.0.1", "127.0.0.1", 18787)).toBe(false);
    expect(isAllowedLocalProxyHost("192.0.2.10:18787", "127.0.0.1", 18787)).toBe(false);

    // Explicit non-loopback bind permits matching bind host as well as loopback
    expect(isAllowedLocalProxyHost("192.0.2.10:18787", "192.0.2.10", 18787)).toBe(true);
    expect(isAllowedLocalProxyHost("192.0.2.11:18787", "192.0.2.10", 18787)).toBe(false);
  });

  it("enforces strict Origin allowlist to block CSRF and CSWSH", () => {
    // Same-port loopback & Tauri/Nous desktop shell origins allowed
    expect(isAllowedLocalProxyOrigin("http://127.0.0.1:18787", "127.0.0.1", 18787)).toBe(true);
    expect(isAllowedLocalProxyOrigin("http://localhost:18787", "127.0.0.1", 18787)).toBe(true);
    expect(isAllowedLocalProxyOrigin("http://[::1]:18787", "127.0.0.1", 18787)).toBe(true);
    expect(isAllowedLocalProxyOrigin("tauri://localhost", "127.0.0.1", 18787)).toBe(true);
    expect(isAllowedLocalProxyOrigin("http://tauri.localhost", "127.0.0.1", 18787)).toBe(true);
    expect(isAllowedLocalProxyOrigin("https://tauri.localhost", "127.0.0.1", 18787)).toBe(true);
    expect(isAllowedLocalProxyOrigin("nous-app://localhost", "127.0.0.1", 18787)).toBe(true);

    // Untrusted web origins, null origins, and wrong-port loopback origins rejected
    expect(isAllowedLocalProxyOrigin("https://evil.example", "127.0.0.1", 18787)).toBe(false);
    expect(isAllowedLocalProxyOrigin("http://127.0.0.1:5173", "127.0.0.1", 18787)).toBe(false);
    expect(isAllowedLocalProxyOrigin("null", "127.0.0.1", 18787)).toBe(false);
    expect(isAllowedLocalProxyOrigin("", "127.0.0.1", 18787)).toBe(false);

    // Explicit extraAllowedOrigins opt-in works (case/trailing-slash normalized)
    expect(
      isAllowedLocalProxyOrigin("http://localhost:5173", "127.0.0.1", 18787, [
        "http://localhost:5173/",
      ]),
    ).toBe(true);
  });

  it("refuses binding to non-loopback host unless allowNonLoopback is explicitly true", () => {
    const peerIdentity = generateIdentityKeyPair();
    const hubIdentity = generateIdentityKeyPair();

    expect(() =>
      createLocalRelayProxyServer({
        relayUrl: "ws://127.0.0.1:9999",
        allowLocalInsecureWs: true,
        peerIdentity,
        hubPublicKeyPem: hubIdentity.publicKeyPem,
        host: "0.0.0.0",
        port: 0,
      }),
    ).toThrow(/REFUSED_NON_LOOPBACK_BIND/);

    // Explicit opt-in succeeds at construction time
    expect(() =>
      createLocalRelayProxyServer({
        relayUrl: "ws://127.0.0.1:9999",
        allowLocalInsecureWs: true,
        peerIdentity,
        hubPublicKeyPem: hubIdentity.publicKeyPem,
        host: "0.0.0.0",
        port: 0,
        allowNonLoopback: true,
      }),
    ).not.toThrow();
  });
});
