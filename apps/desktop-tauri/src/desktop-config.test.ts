import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const __dirname = dirname(fileURLToPath(import.meta.url));
const TAURI_DIR = join(__dirname, "..", "src-tauri");
const REPO_ROOT = join(__dirname, "..", "..", "..");

describe("@nous/desktop-tauri Tauri v2 configuration & packaging invariants", () => {
  it("wraps apps/web/dist with zero rewrite, enables native drag-drop, and configures 3-OS icons", () => {
    const conf = JSON.parse(readFileSync(join(TAURI_DIR, "tauri.conf.json"), "utf-8")) as {
      productName: string;
      mainBinaryName?: string;
      identifier: string;
      build: { frontendDist: string; devUrl: string };
      app: {
        windows: Array<{
          dragDropEnabled?: boolean;
          label: string;
          create?: boolean;
          titleBarStyle?: string;
          hiddenTitle?: boolean;
          zoomHotkeysEnabled?: boolean;
          preventOverflow?: boolean;
        }>;
        security: { csp: string };
      };
      bundle: {
        active: boolean;
        targets: string;
        createUpdaterArtifacts?: boolean;
        publisher?: string;
        copyright?: string;
        icon: string[];
        windows?: {
          nsis?: {
            languages?: string[];
            installMode?: string;
            displayLanguageSelector?: boolean;
          };
        };
      };
      plugins?: {
        updater?: {
          pubkey?: string;
          endpoints?: string[];
        };
      };
    };

    expect(conf.productName).toBe("Nous");
    expect(conf.mainBinaryName).toBe("Nous");
    expect(conf.identifier).toBe("dev.nous.cockpit");
    expect(conf.build.frontendDist).toBe("../../web/dist");
    expect(conf.app.windows[0]?.dragDropEnabled).toBe(true);
    expect(conf.app.windows[0]?.create).toBe(false);
    expect(conf.app.windows[0]?.titleBarStyle).toBe("Overlay");
    expect(conf.app.windows[0]?.hiddenTitle).toBe(true);
    expect(conf.app.windows[0]?.zoomHotkeysEnabled).toBe(true);
    expect(conf.app.windows[0]?.preventOverflow).toBe(true);
    expect(conf.bundle.active).toBe(true);
    expect(conf.bundle.targets).toBe("all");
    expect(conf.bundle.createUpdaterArtifacts).toBe(true);
    expect(conf.bundle.publisher).toBe("Nous");
    expect(conf.bundle.copyright).toContain("Nous");
    expect(conf.bundle.windows?.nsis?.languages).toEqual(["SimpChinese", "English"]);
    expect(conf.bundle.windows?.nsis?.installMode).toBe("currentUser");
    expect(conf.bundle.windows?.nsis?.displayLanguageSelector).toBe(false);
    expect(conf.app.security.csp).toContain("default-src 'self'");
    expect(conf.app.security.csp).toContain("connect-src 'self' http: https: ws: wss:");
    expect(conf.app.security.csp).toContain("img-src 'self' http: https: data: blob:");
    expect(conf.app.security.csp).toContain("script-src 'self';");
    expect(conf.plugins?.updater?.pubkey?.length ?? 0).toBeGreaterThan(40);
    expect(conf.plugins?.updater?.endpoints).toContain(
      "https://github.com/dawnforge2026/nous/releases/latest/download/latest.json",
    );

    // Verify all declared icons exist on disk for macOS, Windows, and Linux builds
    for (const relIcon of conf.bundle.icon) {
      expect(existsSync(resolve(TAURI_DIR, relIcon))).toBe(true);
    }

    // Verify least-privilege capability manifest exists and grants updater, process restart,
    // http/https-only opener, overlay drag, zoom, notification, autostart, and text clipboard
    const capPath = join(TAURI_DIR, "capabilities", "default.json");
    expect(existsSync(capPath)).toBe(true);
    const caps = JSON.parse(readFileSync(capPath, "utf-8")) as {
      permissions: Array<string | { identifier: string; allow?: Array<{ url?: string }> }>;
    };
    expect(caps.permissions).toContain("updater:default");
    expect(caps.permissions).toContain("process:allow-restart");
    expect(caps.permissions).toContain("core:window:allow-start-dragging");
    expect(caps.permissions).toContain("core:webview:allow-set-webview-zoom");
    expect(caps.permissions).toContain("notification:default");
    expect(caps.permissions).toContain("autostart:default");
    expect(caps.permissions).toContain("clipboard-manager:allow-read-text");
    expect(caps.permissions).toContain("clipboard-manager:allow-write-text");

    const openerPerm = caps.permissions.find(
      (p): p is { identifier: string; allow?: Array<{ url?: string }> } =>
        typeof p === "object" && p !== null && p.identifier === "opener:allow-open-url",
    );
    expect(openerPerm).toBeDefined();
    const allowedUrls = (openerPerm?.allow ?? []).map((entry) => entry.url);
    expect(allowedUrls).toEqual(["http://*", "https://*"]);
    expect(caps.permissions).not.toContain("opener:default");
  });

  it("generates a valid Tauri v2 latest.json updater manifest across all 4 desktop platforms", () => {
    const dir = join(tmpdir(), `nous-updater-manifest-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    try {
      const fixtures = [
        ["Nous_macos-arm64.app.tar.gz", "sig-mac-arm64"],
        ["Nous_macos-x64.app.tar.gz", "sig-mac-x64"],
        ["Nous_0.5.1_x64-setup.exe", "sig-win-x64"],
        ["Nous_0.5.1_amd64.AppImage", "sig-linux-x64"],
      ];
      for (const [file, sig] of fixtures) {
        writeFileSync(join(dir, file), "binary-payload", "utf-8");
        writeFileSync(join(dir, `${file}.sig`), `${sig}\n`, "utf-8");
      }

      const outPath = join(dir, "latest.json");
      execFileSync(
        process.execPath,
        [
          join(REPO_ROOT, "scripts", "generate-updater-manifest.mjs"),
          "--dir",
          dir,
          "--tag",
          "v0.5.1",
          "--repo",
          "dawnforge2026/nous",
          "--out",
          outPath,
          "--require-all",
        ],
        { stdio: "pipe" },
      );

      const manifest = JSON.parse(readFileSync(outPath, "utf-8")) as {
        version: string;
        pub_date: string;
        notes: string;
        platforms: Record<string, { signature: string; url: string }>;
      };

      expect(manifest.version).toBe("0.5.1");
      expect(manifest.pub_date).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(manifest.platforms["darwin-aarch64"]).toEqual({
        signature: "sig-mac-arm64",
        url: "https://github.com/dawnforge2026/nous/releases/download/v0.5.1/Nous_macos-arm64.app.tar.gz",
      });
      expect(manifest.platforms["darwin-x86_64"]).toEqual({
        signature: "sig-mac-x64",
        url: "https://github.com/dawnforge2026/nous/releases/download/v0.5.1/Nous_macos-x64.app.tar.gz",
      });
      expect(manifest.platforms["windows-x86_64"]).toEqual({
        signature: "sig-win-x64",
        url: "https://github.com/dawnforge2026/nous/releases/download/v0.5.1/Nous_0.5.1_x64-setup.exe",
      });
      expect(manifest.platforms["linux-x86_64"]).toEqual({
        signature: "sig-linux-x64",
        url: "https://github.com/dawnforge2026/nous/releases/download/v0.5.1/Nous_0.5.1_amd64.AppImage",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
