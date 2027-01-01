import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { generateIdentityKeyPair, signDevicePairing } from "@nous/cloud-relay";
import { HubServer } from "./hub-server.js";

const cleanupCallbacks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanupCallbacks.splice(0).reverse()) {
    await fn();
  }
});

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

function findChromiumExecutable(): string | undefined {
  const candidates = [
    process.env.NOUS_CHROME_PATH,
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter((p): p is string => Boolean(p));
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return undefined;
}

describe("@nous/hub + @nous/web: Cross-Origin CORS & Chromium Playwright Mobile QR Pairing E2E", () => {
  it("preserves strict cross-origin CORS headers for nous-app://localhost and http://tauri.localhost across all mobile device endpoints", async () => {
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: "cors-mobile-token",
      profileName: "home",
      networkBoundary: "local_only",
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    const info = await hub.start();
    cleanupCallbacks.push(() => hub.stop());

    for (const allowedOrigin of ["nous-app://localhost", "http://tauri.localhost"]) {
      // Preflight OPTIONS
      const preflight = await fetch(`${info.baseUrl}/api/v1/devices/pairing-tickets`, {
        method: "OPTIONS",
        headers: {
          origin: allowedOrigin,
          "access-control-request-method": "POST",
          "access-control-request-headers": "authorization,content-type",
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe(allowedOrigin);
      expect(preflight.headers.get("access-control-allow-credentials")).toBe("true");

      // POST /api/v1/devices/pairing-tickets
      const ticketRes = await fetch(`${info.baseUrl}/api/v1/devices/pairing-tickets`, {
        method: "POST",
        headers: {
          origin: allowedOrigin,
          authorization: "Bearer cors-mobile-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ ttlSec: 60 }),
      });
      expect(ticketRes.status).toBe(201);
      expect(ticketRes.headers.get("access-control-allow-origin")).toBe(allowedOrigin);
      expect(ticketRes.headers.get("access-control-allow-credentials")).toBe("true");

      // GET /api/v1/devices
      const listRes = await fetch(`${info.baseUrl}/api/v1/devices`, {
        headers: {
          origin: allowedOrigin,
          authorization: "Bearer cors-mobile-token",
        },
      });
      expect(listRes.status).toBe(200);
      expect(listRes.headers.get("access-control-allow-origin")).toBe(allowedOrigin);

      // GET /api/v1/sync/delta
      const deltaRes = await fetch(`${info.baseUrl}/api/v1/sync/delta?afterSyncSeq=0`, {
        headers: {
          origin: allowedOrigin,
          authorization: "Bearer cors-mobile-token",
        },
      });
      expect(deltaRes.status).toBe(200);
      expect(deltaRes.headers.get("access-control-allow-origin")).toBe(allowedOrigin);
    }

    // Untrusted origin MUST be rejected on preflight
    const denied = await fetch(`${info.baseUrl}/api/v1/devices/pairing-tickets`, {
      method: "OPTIONS",
      headers: {
        origin: "https://untrusted.example.invalid",
        "access-control-request-method": "POST",
      },
    });
    expect(denied.status).toBe(403);
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("verifies Settings Mobile Devices & Pairing QR modal, countdown, device list, and Revoke flow in headless Chromium over cross-origin CORS", async (ctx) => {
    const here = dirname(fileURLToPath(import.meta.url));
    const webDistDir = resolve(here, "..", "..", "web", "dist");
    if (!existsSync(join(webDistDir, "index.html"))) {
      throw new Error(`Built web bundle missing at ${webDistDir}; run pnpm --filter @nous/web build first`);
    }

    const { chromium } = await import("playwright-core");
    const executablePath = findChromiumExecutable();
    let browser;
    try {
      browser = await chromium.launch({
        headless: true,
        ...(executablePath ? { executablePath } : {}),
        args: ["--no-sandbox", "--disable-setuid-sandbox"],
      });
    } catch (err) {
      // Only skip if running in an environment without any Chromium binary installed
      console.warn("[playwright test] Chromium unavailable, skipping browser UI check:", err);
    }
    if (!browser) {
      ctx.skip();
      return;
    }
    cleanupCallbacks.push(() => browser.close());

    // Serve built apps/web/dist on a distinct cross-origin port (`http://localhost:<webPort>`)
    const webServer = createServer((req, res) => {
      const reqPath = (req.url ?? "/").split("?")[0] || "/";
      const rel = reqPath === "/" ? "/index.html" : reqPath;
      const safeRel = normalize(rel).replace(/^(\.\.(\/|\\|$))+/, "");
      let filePath = resolve(webDistDir, `.${safeRel.startsWith("/") ? safeRel : `/${safeRel}`}`);
      if (
        (filePath !== webDistDir && !filePath.startsWith(`${webDistDir}${sep}`)) ||
        !existsSync(filePath) ||
        !statSync(filePath).isFile()
      ) {
        filePath = join(webDistDir, "index.html");
      }
      const bytes = readFileSync(filePath);
      const mime = MIME_BY_EXT[extname(filePath).toLowerCase()] ?? "application/octet-stream";
      res.writeHead(200, { "content-type": mime, "content-length": bytes.byteLength });
      res.end(bytes);
    });
    await new Promise<void>((resolveListen) => webServer.listen(0, "127.0.0.1", () => resolveListen()));
    cleanupCallbacks.push(
      () =>
        new Promise<void>((r) => {
          webServer.close(() => r());
          webServer.closeAllConnections?.();
        }),
    );
    const webPort = (webServer.address() as AddressInfo).port;
    const crossOriginWebUrl = `http://localhost:${webPort}`;

    // Start Hub on `http://127.0.0.1:<hubPort>` allowing cross-origin `http://localhost:<webPort>` (and nous-app://localhost)
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: "playwright-mobile-token",
      profileName: "home",
      networkBoundary: "local_only",
      allowedOrigins: [crossOriginWebUrl],
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    const hubInfo = await hub.start();
    cleanupCallbacks.push(() => hub.stop());

    const context = await browser.newContext();
    cleanupCallbacks.push(() => context.close());
    const page = await context.newPage();

    // Seed cross-origin Hub URL & Bearer token BEFORE loading the SPA
    await page.addInitScript(
      ({ hubUrl, token }) => {
        const g = globalThis as unknown as {
          localStorage: { setItem: (k: string, v: string) => void };
          sessionStorage: { setItem: (k: string, v: string) => void };
        };
        g.localStorage.setItem("nous_hub_base_url", hubUrl);
        g.sessionStorage.setItem("nous_hub_api_token", token);
      },
      { hubUrl: hubInfo.baseUrl, token: "playwright-mobile-token" },
    );

    const consoleErrors: string[] = [];
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    await page.goto(`${crossOriginWebUrl}/#/settings`, { waitUntil: "domcontentloaded" });

    // Switch to "Hub & Connections" section in UI v2 2-column Settings
    const hubNav = page.getByTestId("settings-nav-hub");
    await hubNav.waitFor({ state: "visible", timeout: 15_000 });
    await hubNav.click();

    // Wait for Mobile Devices & Pairing panel to appear
    const panel = page.getByTestId("mobile-devices-panel");
    await panel.waitFor({ state: "visible", timeout: 15_000 });

    // Click "Pair Mobile Device" -> verify QR modal, SVG QR code, countdown, mode badge, and URI!
    await page.getByTestId("pair-mobile-device-btn").click();
    const modal = page.getByTestId("mobile-pairing-modal");
    await modal.waitFor({ state: "visible", timeout: 10_000 });

    const qrSvg = page.getByTestId("mobile-pairing-qr-svg");
    await qrSvg.waitFor({ state: "visible" });
    const pathD = await qrSvg.locator("path").getAttribute("d");
    expect(pathD).toBeTruthy();
    expect(pathD!.length).toBeGreaterThan(50);

    const countdownText = await page.getByTestId("mobile-pairing-countdown").textContent();
    expect(countdownText).toMatch(/(?:有效期剩余\s*\d+s|剩余\s*\d+\s*秒|\d+s|Expires in \d+s)/);

    const modeBadge = page.getByTestId("mobile-pairing-mode-badge");
    const modeBadgeText = await modeBadge.textContent();
    expect(modeBadgeText?.trim()).toMatch(/^(?:仅局域网直连|Direct Only)$/);
    expect(await modeBadge.getAttribute("data-mode")).toBe("direct");

    const pairingUri = await page.getByTestId("mobile-pairing-uri-input").inputValue();
    expect(pairingUri.startsWith("nous://pair?v=1&data=")).toBe(true);

    // Decode QR URI just like a native iOS client would and complete real pairing against Hub!
    const encodedData = new URL(pairingUri).searchParams.get("data") ?? "";
    const decodedJson = JSON.parse(
      Buffer.from(encodedData, "base64url").toString("utf8"),
    ) as { ticket: string; directUrls: string[]; relay: null };
    expect(decodedJson.relay).toBeNull();

    const mobileKeys = generateIdentityKeyPair();
    const pairRes = await fetch(`${hubInfo.baseUrl}/api/v1/devices/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ticket: decodedJson.ticket,
        label: "Playwright iPhone",
        platform: "ios",
        publicKeyPem: mobileKeys.publicKeyPem,
        signatureB64: signDevicePairing({
          identity: mobileKeys,
          ticket: decodedJson.ticket,
          label: "Playwright iPhone",
          platform: "ios",
        }),
      }),
    });
    expect(pairRes.status).toBe(201);
    const { device } = (await pairRes.json()) as { device: { deviceId: string } };

    // Verify 2s QR pairing poll auto-closes the QR modal and surfaces the newly paired device row!
    await modal.waitFor({ state: "hidden", timeout: 8_000 });
    const row = page.getByTestId(`mobile-device-row-${device.deviceId}`);
    await row.waitFor({ state: "visible", timeout: 10_000 });

    // Also verify manual Refresh button works cleanly via stable data-testid
    await page.getByTestId("refresh-mobile-devices-btn").click();
    await row.waitFor({ state: "visible", timeout: 10_000 });
    expect(await row.textContent()).toContain("Playwright iPhone");

    const statusBadge = page.getByTestId(`mobile-device-status-${device.deviceId}`);
    expect(await statusBadge.getAttribute("data-status")).toBe("active");
    expect((await statusBadge.textContent())?.trim()).toMatch(/^(?:活跃|active)$/);

    // Click Revoke -> confirm dialog -> verify device status transitions to "revoked"
    await page.getByTestId(`revoke-device-btn-${device.deviceId}`).click();
    await page.getByTestId("confirm-dialog-confirm-btn").click();
    await row.locator('[data-status="revoked"]').waitFor({ state: "visible", timeout: 10_000 });
    expect((await statusBadge.textContent())?.trim()).toMatch(/^(?:已吊销|revoked)$/);

    expect(hub.orchestrator.getClientDevice(device.deviceId)?.status).toBe("revoked");
    expect(consoleErrors).toEqual([]);
  }, 30_000);
});
