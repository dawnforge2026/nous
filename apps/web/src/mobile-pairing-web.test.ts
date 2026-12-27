import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import { encodeQrMatrix, QrCodeSvg } from "./components/QrCodeSvg.js";
import { encodePairingUri, type PairingQrPayload } from "./lib/api.js";
import { SettingsView, type SettingsViewProps } from "./views/SettingsView.js";

function buildBaseSettingsProps(
  overrides: Partial<SettingsViewProps> = {},
): SettingsViewProps {
  return {
    hubUrl: "http://127.0.0.1:8787",
    activeProfile: "home",
    themePreference: "system",
    resolvedTheme: "light",
    isDesktop: false,
    localProfiles: [],
    savedHubs: [],
    onChangeThemePreference: () => {},
    onConnectLocalProfile: async () => {},
    onConnectSavedHub: async () => {},
    onSaveHubBookmark: () => {},
    onRemoveHubBookmark: () => {},
    onDisconnect: async () => {},
    onCheckUpdates: () => {},
    ...overrides,
  };
}

describe("@nous/web Mobile Client Foundation: QR Encoder & Settings Mobile Pairing UI", () => {
  it("encodes short and large (~650B) pairing URIs into valid ISO/IEC 18004 QR matrices with finder patterns", () => {
    const samplePayload: PairingQrPayload = {
      v: 1,
      hubName: "Home Workstation Hub",
      profile: "home",
      networkBoundary: "lan_with_relay",
      directUrls: ["http://192.168.1.42:8788", "http://127.0.0.1:8788"],
      relay: {
        url: "wss://relay.example.org/ws",
        roomId: "a".repeat(64),
        hubFingerprint: "a".repeat(64),
        hubPublicKeyPem:
          "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\n-----END PUBLIC KEY-----\n",
      },
      ticket: "b".repeat(64),
      exp: 1_800_000_000_000,
    };

    const uri = encodePairingUri(samplePayload);
    expect(uri.startsWith("nous://pair?v=1&data=")).toBe(true);
    expect(uri.length).toBeGreaterThan(500);

    const qr = encodeQrMatrix(uri);
    expect(qr.version).toBeGreaterThanOrEqual(10);
    expect(qr.size).toBe(qr.version * 4 + 17);
    expect(qr.modules.length).toBe(qr.size * qr.size);

    // Verify top-left, top-right, and bottom-left 7x7 finder corners & center 3x3 dark square
    const at = (r: number, c: number) => qr.modules[r * qr.size + c];
    for (const [top, left] of [
      [0, 0],
      [0, qr.size - 7],
      [qr.size - 7, 0],
    ] as const) {
      expect(at(top, left)).toBe(1);
      expect(at(top, left + 6)).toBe(1);
      expect(at(top + 6, left)).toBe(1);
      expect(at(top + 3, left + 3)).toBe(1);
      expect(at(top + 1, left + 1)).toBe(0);
    }

    const svgHtml = renderToStaticMarkup(createElement(QrCodeSvg, { value: uri, sizePx: 200 }));
    expect(svgHtml).toContain("mobile-pairing-qr-svg");
    expect(svgHtml).toContain("<path d=\"M");
  });

  it("renders Mobile Devices & Pairing card with paired device list and Revoke action", () => {
    const html = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(
          SettingsView,
          buildBaseSettingsProps({
            initialClientDevices: [
              {
                deviceId: "dev_a1b2c3d4e5f6",
                label: "Personal iPhone",
                platform: "ios",
                publicKeyPem: "-----BEGIN PUBLIC KEY-----\nTEST\n-----END PUBLIC KEY-----",
                fingerprint: "c".repeat(64),
                scopes: ["full"],
                status: "active",
                pairedAt: 1_700_000_000_000,
                lastSeenAt: 1_700_000_060_000,
                revokedAt: null,
              },
            ],
          }),
        ),
      ),
    );

    expect(html).toContain("mobile-devices-panel");
    expect(html).toContain("Mobile Devices &amp; Pairing");
    expect(html).toContain("Pair Mobile Device");
    expect(html).toContain("Personal iPhone");
    expect(html).toContain("dev_a1b2c3d4e5f6");
    expect(html).toContain("ios");
    expect(html).toContain("Revoke");
  });
});
