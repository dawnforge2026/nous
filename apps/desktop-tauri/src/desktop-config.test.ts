import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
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
        macOS?: {
          minimumSystemVersion?: string;
        };
        windows?: {
          nsis?: {
            languages?: string[];
            installMode?: string;
            displayLanguageSelector?: boolean;
            installerHooks?: string;
          };
        };
      };
      plugins?: {
        updater?: {
          dangerousInsecureTransportProtocol?: boolean;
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
    expect(conf.app.windows[0]?.zoomHotkeysEnabled).toBe(false);
    expect(conf.app.windows[0]?.preventOverflow).toBe(true);
    expect(conf.bundle.active).toBe(true);
    expect(conf.bundle.targets).toBe("all");
    expect(conf.bundle.createUpdaterArtifacts).toBe(true);
    expect(conf.bundle.publisher).toBe("Nous");
    expect(conf.bundle.copyright).toContain("Nous");
    expect(conf.bundle.macOS?.minimumSystemVersion).toBe("13.3");
    expect(conf.bundle.windows?.nsis?.languages).toEqual(["SimpChinese", "English"]);
    expect(conf.bundle.windows?.nsis?.installMode).toBe("currentUser");
    expect(conf.bundle.windows?.nsis?.displayLanguageSelector).toBe(false);
    expect(conf.bundle.windows?.nsis?.installerHooks).toBe("./nsis/hooks.nsh");

    // Verify Windows NSIS preinstall hook exists and terminates/removes legacy nous-desktop.exe
    const hooksPath = resolve(TAURI_DIR, conf.bundle.windows?.nsis?.installerHooks ?? "");
    expect(existsSync(hooksPath)).toBe(true);
    const hooksNsh = readFileSync(hooksPath, "utf-8");
    expect(hooksNsh).toContain("!macro NSIS_HOOK_PREINSTALL");
    expect(hooksNsh).toContain("nous-desktop.exe");
    expect(hooksNsh).toContain('"$SYSDIR\\taskkill.exe"');
    expect(hooksNsh).toContain("Sleep 300");
    expect(hooksNsh).toContain('Delete "$INSTDIR\\nous-desktop.exe"');
    expect(hooksNsh.indexOf("Sleep 300")).toBeGreaterThan(
      hooksNsh.indexOf('"$SYSDIR\\taskkill.exe"'),
    );
    expect(hooksNsh.indexOf('Delete "$INSTDIR\\nous-desktop.exe"')).toBeGreaterThan(
      hooksNsh.indexOf("Sleep 300"),
    );

    expect(conf.app.security.csp).toContain("default-src 'self'");
    expect(conf.app.security.csp).toContain("connect-src 'self' http: https: ws: wss:");
    expect(conf.app.security.csp).toContain("img-src 'self' http: https: data: blob:");
    expect(conf.app.security.csp).toContain("media-src 'self' http: https: blob: data:;");
    // Parent window MUST keep strict script-src 'self' (never unsafe-inline)
    expect(conf.app.security.csp).toContain("script-src 'self';");
    expect(conf.app.security.csp).toContain(
      "frame-src 'self' data: about: blob: http: https: nous-visual: http://nous-visual.localhost https://nous-visual.localhost nous-plugin: http://nous-plugin.localhost https://nous-plugin.localhost;",
    );
    expect(conf.app.security.csp).toContain("object-src 'self' blob:;");
    expect(conf.plugins?.updater?.pubkey?.length ?? 0).toBeGreaterThan(40);
    expect(conf.plugins?.updater?.endpoints).toContain(
      "https://github.com/dawnforge2026/nous/releases/latest/download/latest.json",
    );

    // Verify all declared icons exist on disk for macOS, Windows, and Linux builds
    for (const relIcon of conf.bundle.icon) {
      expect(existsSync(resolve(TAURI_DIR, relIcon))).toBe(true);
    }

    // Verify Windows icon.ico is a valid multi-size ICO matching the brand 256x256 PNG
    const icoBuf = readFileSync(join(TAURI_DIR, "icons", "icon.ico"));
    expect(icoBuf.readUInt16LE(0)).toBe(0); // reserved
    expect(icoBuf.readUInt16LE(2)).toBe(1); // type = ICO
    const icoCount = icoBuf.readUInt16LE(4);
    expect(icoCount).toBeGreaterThanOrEqual(6);
    const icoSizes: number[] = [];
    let frame256: Buffer | null = null;
    for (let i = 0; i < icoCount; i += 1) {
      const off = 6 + i * 16;
      const w = icoBuf.readUInt8(off) || 256;
      const h = icoBuf.readUInt8(off + 1) || 256;
      const bpp = icoBuf.readUInt16LE(off + 6);
      const size = icoBuf.readUInt32LE(off + 8);
      const imgOff = icoBuf.readUInt32LE(off + 12);
      expect(w).toBe(h);
      expect(bpp).toBe(32);
      expect(imgOff + size).toBeLessThanOrEqual(icoBuf.length);
      const frame = icoBuf.subarray(imgOff, imgOff + size);
      // PNG-in-ICO magic header (\x89PNG\r\n\x1a\n)
      expect(frame.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(
        true,
      );
      icoSizes.push(w);
      if (w === 256) {
        frame256 = frame;
      }
    }
    for (const requiredSize of [16, 32, 48, 64, 128, 256]) {
      expect(icoSizes).toContain(requiredSize);
    }
    const brand256 = readFileSync(join(TAURI_DIR, "icons", "128x128@2x.png"));
    expect(frame256?.equals(brand256)).toBe(true);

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
      const fixtures: ReadonlyArray<readonly [string, string]> = [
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

  it("enforces CI and Release workflow signing, notarization, pwsh quoting, and pnpm version invariants", () => {
    const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf-8")) as {
      packageManager?: string;
    };
    expect(rootPkg.packageManager).toMatch(/^pnpm@\d+\.\d+\.\d+/);

    const ciYml = readFileSync(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf-8");
    const releaseYml = readFileSync(join(REPO_ROOT, ".github", "workflows", "release.yml"), "utf-8");

    // pnpm/action-setup must read the single source of truth from root packageManager without redundant version:
    expect(ciYml).toContain("uses: pnpm/action-setup@v6");
    expect(ciYml).not.toMatch(/pnpm\/action-setup@v6\s*\n\s*with:\s*\n\s*version:/);
    expect(releaseYml).toContain("uses: pnpm/action-setup@v6");
    expect(releaseYml).not.toMatch(/pnpm\/action-setup@v6\s*\n\s*with:\s*\n\s*version:/);

    // Tauri updater signing key password must be forwarded from secrets (never hardcoded empty string)
    expect(releaseYml).not.toContain('TAURI_SIGNING_PRIVATE_KEY_PASSWORD: ""');
    const passwordMatches = releaseYml.match(
      /TAURI_SIGNING_PRIVATE_KEY_PASSWORD:\s*\$\{\{\s*secrets\.TAURI_SIGNING_PRIVATE_KEY_PASSWORD\s*\}\}/g,
    );
    expect(passwordMatches?.length).toBe(2);

    // macOS build-time notarization guard must NOT require APPLE_SIGNING_IDENTITY (Tauri auto-discovers from .p12)
    expect(releaseYml).not.toContain('[ -z "${APPLE_SIGNING_IDENTITY:-}" ]');
    expect(releaseYml).toContain('if [ -z "${APPLE_CERTIFICATE:-}" ]');

    // Windows pwsh build must quote --bundles so PowerShell does not split comma-separated values into an array
    expect(releaseYml).not.toMatch(/--bundles \$\{\{\s*matrix\.bundles\s*\}\}/);
    const quotedBundlesMatches = releaseYml.match(/--bundles "\$\{\{\s*matrix\.bundles\s*\}\}"/g);
    expect(quotedBundlesMatches?.length).toBe(3);

    // Windows unsigned fallback must emit a GitHub Actions ::warning annotation
    expect(releaseYml).toContain('Write-Host "::warning title=Windows Signing Skipped::');

    // Parse both workflow YAML documents to enforce strict syntax & structural invariants
    const requireFromKnowledge = createRequire(join(REPO_ROOT, "packages", "knowledge", "package.json"));
    const yaml = requireFromKnowledge("yaml") as { parse: (src: string) => Record<string, unknown> };
    const ciDoc = yaml.parse(ciYml) as {
      on?: {
        pull_request?: { types?: string[] };
        schedule?: Array<{ cron?: string }>;
        workflow_dispatch?: {
          inputs?: Record<string, { default?: unknown; type?: string }>;
        };
      };
      jobs?: Record<
        string,
        {
          if?: string;
          steps?: Array<{ name?: string; run?: string; env?: Record<string, string> }>;
        }
      >;
    };
    const releaseDoc = yaml.parse(releaseYml) as {
      on?: {
        workflow_dispatch?: {
          inputs?: {
            targets?: { default?: string; type?: string; options?: string[] };
          };
        };
      };
      jobs?: Record<
        string,
        {
          if?: string;
          steps?: Array<{ name?: string; run?: string; env?: Record<string, string> }>;
        }
      >;
    };

    // CI workflow: incremental Linux-only default on routine PRs (no auto macOS Swift queue wait),
    // full 3-shard Ubuntu on push to main, daily Nightly 3-OS + Rust schedule, and opt-in cross-OS via workflow_dispatch or `run-cross-os-ci` label
    expect(ciYml).toContain("types: [opened, synchronize, reopened, ready_for_review, labeled]");
    expect(ciDoc.on?.schedule).toEqual([{ cron: "0 20 * * *" }]);
    expect(ciYml).toContain('if [ "${EVENT_NAME}" = "schedule" ]; then');
    expect(ciYml).toContain("Scheduled Nightly run: enforcing full 3-OS + Rust verification.");
    expect(ciYml).toContain("Scheduled Nightly CI must enforce full 3-OS verification");
    expect(ciYml).not.toContain('plan_run_macos_swift');
    expect(ciYml).not.toMatch(/apps\/ios\/\*\)\s*\n\s*run_macos_swift=true/);
    expect(ciYml).toContain("PR_DRAFT: ${{ github.event.pull_request.draft }}");
    expect(ciYml).toContain("PR_LABELS_JSON: ${{ toJson(github.event.pull_request.labels.*.name) }}");
    expect(ciYml).toContain('index("run-cross-os-ci") != null');
    expect(ciDoc.on?.workflow_dispatch?.inputs?.run_macos?.default).toBe(false);
    expect(ciDoc.on?.workflow_dispatch?.inputs?.run_windows?.default).toBe(false);
    expect(ciDoc.on?.workflow_dispatch?.inputs?.run_rust?.default).toBe(false);

    // Bounded test concurrency across CI runners (deduplicated build-ubuntu + 3-way Ubuntu shards + single-shard macOS/Windows)
    const buildSteps = ciDoc.jobs?.["build-ubuntu"]?.steps ?? [];
    expect(buildSteps.some((s) => s.run?.includes("ubuntu-dist.tar.gz"))).toBe(true);
    for (const jobId of ["verify-ubuntu-packages", "verify-ubuntu-apps", "verify-ubuntu-node-agent"]) {
      const steps = ciDoc.jobs?.[jobId]?.steps ?? [];
      expect(
        steps.some(
          (s) =>
            s.run?.includes("pnpm -r ") &&
            s.run?.includes("--if-present test --maxWorkers=2"),
        ),
      ).toBe(true);
      expect(
        steps.some((s) => s.run?.includes("pnpm -r ") && s.run?.includes("--if-present typecheck")),
      ).toBe(true);
      expect(steps.some((s) => s.run?.includes("pnpm build"))).toBe(false);
    }
    for (const jobId of ["verify-macos", "verify-windows"]) {
      const steps = ciDoc.jobs?.[jobId]?.steps ?? [];
      expect(
        steps.some((s) =>
          s.run?.includes("node scripts/run-workspace-tests-collect-all.mjs --max-workers 2"),
        ),
      ).toBe(true);
      const hasTypecheck = steps.some((s) => s.run?.includes("pnpm typecheck"));
      expect(hasTypecheck).toBe(false);
    }

    // CI Gate depends on build-ubuntu, all 3 Ubuntu shards, and optional macOS/Windows jobs,
    // running always() with fail-closed validation across expected vs actual job results
    const ciGateJob = ciDoc.jobs?.["ci-gate"] as
      | { if?: string; needs?: string[]; steps?: Array<{ run?: string }> }
      | undefined;
    expect(ciGateJob?.if).toBe("always()");
    expect(ciGateJob?.needs).toEqual([
      "changes",
      "build-ubuntu",
      "verify-ubuntu-packages",
      "verify-ubuntu-apps",
      "verify-ubuntu-node-agent",
      "verify-macos",
      "verify-macos-swift",
      "verify-windows",
    ]);
    expect(ciYml).toContain('check_job "build-ubuntu" "${RUN_BUILD}" "${BUILD_UBUNTU_RESULT}"');
    expect(ciYml).toContain('check_job "verify-ubuntu-packages" "${RUN_UBUNTU_PACKAGES}" "${UBUNTU_PACKAGES_RESULT}"');
    expect(ciYml).toContain('check_job "verify-ubuntu-apps" "${RUN_UBUNTU_APPS}" "${UBUNTU_APPS_RESULT}"');
    expect(ciYml).toContain('check_job "verify-ubuntu-node-agent" "${RUN_UBUNTU_NODE_AGENT}" "${UBUNTU_NODE_AGENT_RESULT}"');
    expect(ciYml).toContain('check_job "verify-macos" "${RUN_MACOS}" "${MACOS_RESULT}"');
    expect(ciYml).toContain('check_job "verify-macos-swift" "${RUN_MACOS_SWIFT}" "${MACOS_SWIFT_RESULT}"');
    expect(ciYml).toContain('check_job "verify-windows" "${RUN_WINDOWS}" "${WINDOWS_RESULT}"');

    // Release workflow: no retired macos-15-intel, cross-compile arm64+x64 on macos-15, deduplicated web build,
    // Windows CARGO_INCREMENTAL=0, selective targets dispatch, and slash-safe artifact tags
    expect(releaseYml).not.toContain("macos-15-intel");
    expect(releaseYml).toContain("aarch64-apple-darwin x86_64-apple-darwin");
    expect(releaseYml).toContain('MAC_LABEL="macos-arm64"');
    expect(releaseYml).toContain('MAC_LABEL="macos-x64"');
    expect(releaseDoc.on?.workflow_dispatch?.inputs?.targets?.default).toBe("all");
    expect(releaseDoc.on?.workflow_dispatch?.inputs?.targets?.options).toEqual([
      "all",
      "desktop-macos",
      "desktop-windows",
      "desktop-linux",
      "runtime",
      "cua-helpers",
    ]);
    expect(releaseDoc.jobs?.["publish-release"]?.if).toBe("needs.plan.outputs.run_publish == 'true'");

    const desktopSteps = releaseDoc.jobs?.["build-desktop"]?.steps ?? [];
    const unixDesktopBuild = desktopSteps.find(
      (s) => s.name === "Build Tauri v2 desktop installers (Unix)",
    );
    const winDesktopBuild = desktopSteps.find(
      (s) => s.name === "Build Tauri v2 desktop installers (Windows)",
    );
    expect(unixDesktopBuild?.run).toContain("beforeBuildCommand");
    expect(unixDesktopBuild?.run).toContain("RUNNER_TEMP");
    expect(winDesktopBuild?.run).toContain("beforeBuildCommand");
    expect(winDesktopBuild?.run).toContain("RUNNER_TEMP");
    expect(winDesktopBuild?.env?.CARGO_INCREMENTAL).toBe("0");
    expect(releaseYml).toContain("artifact_tag");
  });

  it("routes macOS Cmd+Q through custom app:quit and registers QuitGuardState + confirm_quit_ack", () => {
    const libRs = readFileSync(join(TAURI_DIR, "src", "lib.rs"), "utf-8");
    expect(libRs).not.toContain("PredefinedMenuItem::quit");
    expect(libRs).toContain('MenuItem::with_id(app, "app:quit", "退出 Nous", true, Some("CmdOrCtrl+Q"))');
    expect(libRs).toContain('"app:quit" => request_app_quit(app)');
    expect(libRs).toContain("fn confirm_quit_ack(");
    expect(libRs).toContain(".manage(QuitGuardState::new())");
  });

  it("registers nous-app custom protocol, safe-mode reset menus, and all 7 Web-Bundle IPC commands", () => {
    const libRs = readFileSync(join(TAURI_DIR, "src", "lib.rs"), "utf-8");
    expect(libRs).toContain(".register_uri_scheme_protocol(NOUS_APP_SCHEME,");
    expect(libRs).toContain('"tray:reset_web_bundle"');
    expect(libRs).toContain('"app:reset_web_bundle"');
    expect(libRs).toContain("恢复内置前端（安全模式）");
    for (const cmd of [
      "get_web_bundle_status",
      "sync_hub_web_bundle",
      "set_web_bundle_follow_hub",
      "reset_web_bundle_to_builtin",
      "confirm_web_bundle_boot",
      "save_web_prefs_bridge",
      "take_web_prefs_bridge",
    ]) {
      expect(libRs).toContain(cmd);
    }
  });

  it("exits macOS native fullscreen safely via hide_seq before hiding in both CloseRequested and toggle_main_window_internal", () => {
    const libRs = readFileSync(join(TAURI_DIR, "src", "lib.rs"), "utf-8");
    expect(libRs).toContain("hide_seq: AtomicU64");
    expect(libRs).toContain("fn hide_main_window_safely(app: &AppHandle, win: &Window)");
    expect(libRs).toContain("fn cancel_pending_main_window_hide(app: &AppHandle)");
    expect(libRs).toContain("let _ = win.set_fullscreen(false);");
    expect(libRs).toContain("app_handle.run_on_main_thread");
    const safeHideCalls = libRs.match(/hide_main_window_safely\(/g) ?? [];
    // Declaration + toggle_main_window_internal + WindowEvent::CloseRequested = at least 3 occurrences
    expect(safeHideCalls.length).toBeGreaterThanOrEqual(3);
  });

  it("enables Tauri unstable child webview feature and registers native web-preview + local/remote file-open commands", () => {
    const cargoToml = readFileSync(join(TAURI_DIR, "Cargo.toml"), "utf-8");
    expect(cargoToml).toMatch(/tauri\s*=\s*\{[^}]*"unstable"/);

    const libRs = readFileSync(join(TAURI_DIR, "src", "lib.rs"), "utf-8");
    for (const cmd of [
      "web_preview_open",
      "web_preview_set_bounds",
      "web_preview_navigate",
      "web_preview_close",
      "open_local_file_in_app",
      "save_and_open_remote_preview_file",
    ]) {
      expect(libRs).toContain(cmd);
    }
    expect(libRs).toContain("nous://web-preview-nav");
  });

  it("registers check_local_binary_update IPC and hardens relaunch_desktop_app for replaced macOS .app bundles", () => {
    const libRs = readFileSync(join(TAURI_DIR, "src", "lib.rs"), "utf-8");
    expect(libRs).toContain("pub struct LaunchBinaryFingerprint");
    expect(libRs).toContain("launch_binary: Option<LaunchBinaryFingerprint>");
    expect(libRs).toContain("fn check_local_binary_update(");
    expect(libRs).toContain("check_local_binary_update,");
    expect(libRs).toContain('sleep 0.45 && /usr/bin/open -a \\"$1\\"');
    expect(libRs).toContain("cancel_pending_main_window_hide(&app);");
  });

  it("registers Windows custom titlebar IPC, macOS sidebar vibrancy, and guarded open_route_window pop-out", () => {
    const libRs = readFileSync(join(TAURI_DIR, "src", "lib.rs"), "utf-8");
    for (const cmd of [
      "window_minimize",
      "window_toggle_maximize",
      "window_close",
      "window_is_maximized",
      "window_start_dragging",
      "open_route_window",
    ]) {
      expect(libRs).toContain(cmd);
    }
    expect(libRs).toContain("pub custom_titlebar: bool");
    expect(libRs).toContain("pub mac_vibrancy: bool");
    expect(libRs).toContain("Effect::Sidebar");
    expect(libRs).toContain("EffectState::FollowsWindowActiveState");
    expect(libRs).toContain("validate_popout_hash_route");
    expect(libRs).toContain("handle_cockpit_new_window");
    expect(libRs).toContain("handle_cockpit_navigation");
    expect(libRs).toContain(".zoom_hotkeys_enabled(false)");
    expect(libRs).not.toContain(".zoom_hotkeys_enabled(true)");

    const caps = JSON.parse(readFileSync(join(TAURI_DIR, "capabilities", "default.json"), "utf-8")) as {
      windows?: string[];
      webviews?: string[];
      permissions: Array<string | { identifier: string }>;
    };
    expect(caps.windows).toBeUndefined();
    expect(caps.webviews).toContain("main");
    expect(caps.webviews).toContain("nous-popout-*");
    expect(caps.webviews?.some((w) => w.includes("web-preview"))).toBe(false);
    expect(caps.permissions).toContain("core:window:allow-toggle-maximize");
  });

  it("registers nous:// URL scheme in Info.plist, NSIS hooks & Linux desktop template, and enforces IPC & prefs parity", () => {
    const infoPlist = readFileSync(join(TAURI_DIR, "Info.plist"), "utf-8");
    expect(infoPlist).toContain("<key>CFBundleURLTypes</key>");
    expect(infoPlist).toContain("<string>dev.nous.cockpit</string>");
    expect(infoPlist).toContain("<string>nous</string>");

    const hooksNsh = readFileSync(join(TAURI_DIR, "nsis", "hooks.nsh"), "utf-8");
    expect(hooksNsh).toContain("!macro NSIS_HOOK_POSTINSTALL");
    expect(hooksNsh).toContain('Software\\Classes\\nous');
    expect(hooksNsh).toContain("!macro NSIS_HOOK_POSTUNINSTALL");

    // Linux x-scheme-handler/nous desktop template wiring
    const conf = JSON.parse(readFileSync(join(TAURI_DIR, "tauri.conf.json"), "utf-8")) as {
      bundle: {
        linux?: {
          deb?: { desktopTemplate?: string };
          rpm?: { desktopTemplate?: string };
        };
      };
    };
    expect(conf.bundle.linux?.deb?.desktopTemplate).toBe("./linux/nous.desktop");
    expect(conf.bundle.linux?.rpm?.desktopTemplate).toBe("./linux/nous.desktop");
    const linuxDesktopPath = resolve(TAURI_DIR, conf.bundle.linux?.deb?.desktopTemplate ?? "");
    expect(existsSync(linuxDesktopPath)).toBe(true);
    const linuxDesktop = readFileSync(linuxDesktopPath, "utf-8");
    expect(linuxDesktop).toContain("MimeType=x-scheme-handler/nous;");
    expect(linuxDesktop).toContain("Exec={{exec}} %U");

    const libRs = readFileSync(join(TAURI_DIR, "src", "lib.rs"), "utf-8");
    expect(libRs).toContain("pub is_secondary_window: bool");
    expect(libRs).toContain("pub fn web_preview_child_label_for_host(");
    expect(libRs).toContain("pub struct PerWindowDragHoverState");
    expect(libRs).toContain("pub fn parse_nous_deep_link_to_hash_route(");
    expect(libRs).toContain("nous:navigate-route");
    expect(libRs).toContain("pub struct UpdateProgressThrottle");
    expect(libRs).toContain("pub struct FullscreenResizeProbeState");
    expect(libRs).toContain("take_pending_deep_link");
    expect(libRs).toContain("set_webview_zoom");
    expect(libRs).toContain("collect_desktop_diagnostics");
    expect(libRs).toContain("ensure_notification_permission");
    expect(libRs).toContain(".with_filter(|label| should_persist_window_state_for_label(label))");
    const prodLibRs = libRs.split("#[cfg(test)]")[0] ?? libRs;
    expect(prodLibRs).not.toContain("ensure_trusted_cockpit_caller(window.label()");

    // Verify ALLOWED_WEB_PREFS_KEYS in web_bundle.rs is a superset of WEB_PREFS_BRIDGE_KEYS in apps/web
    const webBridgeSrc = readFileSync(
      join(REPO_ROOT, "apps", "web", "src", "lib", "tauri-bridge.ts"),
      "utf-8",
    );
    const webKeysMatch = webBridgeSrc.match(
      /export const WEB_PREFS_BRIDGE_KEYS[^=]*=\s*\[([\s\S]*?)\];/,
    );
    expect(webKeysMatch?.[1]).toBeTruthy();
    const webKeys = Array.from((webKeysMatch?.[1] ?? "").matchAll(/"([^"]+)"/g), (m) => m[1] ?? "");
    expect(webKeys.length).toBeGreaterThanOrEqual(18);

    const webBundleRs = readFileSync(join(TAURI_DIR, "src", "web_bundle.rs"), "utf-8");
    const rustKeysMatch = webBundleRs.match(
      /pub const ALLOWED_WEB_PREFS_KEYS:\s*&\[&str\]\s*=\s*&\[([\s\S]*?)\];/,
    );
    expect(rustKeysMatch?.[1]).toBeTruthy();
    const rustKeys = Array.from((rustKeysMatch?.[1] ?? "").matchAll(/"([^"]+)"/g), (m) => m[1] ?? "");

    for (const key of webKeys) {
      expect(rustKeys, `ALLOWED_WEB_PREFS_KEYS missing web key '${key}'`).toContain(key);
    }
    expect(rustKeys).toContain("nous.ui.density");
    expect(rustKeys).toContain("nous.ui.zoomFactor");
    for (const key of rustKeys) {
      expect(key.toLowerCase()).not.toMatch(/token|secret|password|cookie|api_key/);
    }
  });

  it("registers global shortcut plugin, nous-spotlight capability/filter, quick-dispatch tray item, and click-to-jump notifications", () => {
    const cargoToml = readFileSync(join(TAURI_DIR, "Cargo.toml"), "utf-8");
    expect(cargoToml).toContain('tauri-plugin-global-shortcut = "2"');

    const caps = JSON.parse(readFileSync(join(TAURI_DIR, "capabilities", "default.json"), "utf-8")) as {
      windows?: string[];
      webviews: string[];
    };
    expect(caps.windows).toBeUndefined();
    expect(caps.webviews).toContain("main");
    expect(caps.webviews).toContain("nous-popout-*");
    expect(caps.webviews).toContain("nous-spotlight");
    expect(caps.webviews.some((w) => w.startsWith("web-preview"))).toBe(false);

    const libRs = readFileSync(join(TAURI_DIR, "src", "lib.rs"), "utf-8");
    for (const sym of [
      "tauri_plugin_global_shortcut::Builder::new().build()",
      "with_filter(|label| should_persist_window_state_for_label(label))",
      "快速派单 (Quick Dispatch)",
      "validate_global_shortcut_spec",
      "get_global_shortcut",
      "set_global_shortcut",
      "toggle_spotlight_hud",
      "hide_spotlight_hud",
      "focus_main_with_route",
      "validate_optional_notification_hash_route",
    ]) {
      expect(libRs).toContain(sym);
    }
  });
});
