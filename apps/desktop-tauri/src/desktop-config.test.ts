import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const __dirname = dirname(fileURLToPath(import.meta.url));
const TAURI_DIR = join(__dirname, "..", "src-tauri");

describe("@nous/desktop-tauri Tauri v2 configuration & packaging invariants", () => {
  it("wraps apps/web/dist with zero rewrite, enables native drag-drop, and configures 3-OS icons", () => {
    const conf = JSON.parse(readFileSync(join(TAURI_DIR, "tauri.conf.json"), "utf-8")) as {
      productName: string;
      identifier: string;
      build: { frontendDist: string; devUrl: string };
      app: {
        windows: Array<{ dragDropEnabled?: boolean; label: string }>;
        security: { csp: string };
      };
      bundle: { active: boolean; targets: string; icon: string[] };
    };

    expect(conf.productName).toBe("Nous");
    expect(conf.identifier).toBe("dev.nous.cockpit");
    expect(conf.build.frontendDist).toBe("../../web/dist");
    expect(conf.app.windows[0]?.dragDropEnabled).toBe(true);
    expect(conf.bundle.active).toBe(true);
    expect(conf.bundle.targets).toBe("all");
    expect(conf.app.security.csp).toContain("default-src 'self'");

    // Verify all declared icons exist on disk for macOS, Windows, and Linux builds
    for (const relIcon of conf.bundle.icon) {
      expect(existsSync(resolve(TAURI_DIR, relIcon))).toBe(true);
    }

    // Verify least-privilege capability manifest exists
    const capPath = join(TAURI_DIR, "capabilities", "default.json");
    expect(existsSync(capPath)).toBe(true);
  });
});
