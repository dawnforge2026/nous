import {
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_BROWSER_UPLOAD_FILE_BYTES,
  MAX_BROWSER_UPLOAD_FILES,
  validateBrowserDownloadSavePath,
  validateBrowserUploadFiles,
} from "./browser-upload-guard.js";

describe("validateBrowserUploadFiles (fail-closed browser upload security guard)", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const fn of cleanups.splice(0).reverse()) {
      fn();
    }
  });

  function makeSandboxDirs() {
    const raw = join(
      tmpdir(),
      `nous-upload-guard-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    );
    mkdirSync(raw, { recursive: true });
    const root = realpathSync(raw);
    cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const allowed = join(root, "allowed");
    const outside = join(root, "outside");
    const fakeHome = join(root, "home");
    const profilesDir = join(allowed, "browser-profiles");
    mkdirSync(allowed, { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(profilesDir, { recursive: true });
    return { root, allowed, outside, fakeHome, profilesDir };
  }

  it("allows unrestricted regular files when allowedRoots is empty while still enforcing sensitive path denylist", () => {
    const { allowed, profilesDir, fakeHome } = makeSandboxDirs();
    const okFile = join(allowed, "report.txt");
    writeFileSync(okFile, "hello", "utf-8");

    expect(
      validateBrowserUploadFiles([okFile], {
        allowedRoots: [],
        browserProfilesDir: profilesDir,
        homeDir: fakeHome,
      }),
    ).toEqual([realpathSync(okFile)]);

    expect(
      validateBrowserUploadFiles([okFile], {
        allowedRoots: ["   "],
        browserProfilesDir: profilesDir,
        homeDir: fakeHome,
      }),
    ).toEqual([realpathSync(okFile)]);
  });

  it("validates file array cardinality (1..10), missing files, directories, and 50 MiB limit", () => {
    const { allowed, profilesDir, fakeHome } = makeSandboxDirs();
    const okFile = join(allowed, "doc.txt");
    writeFileSync(okFile, "ok", "utf-8");
    const subDir = join(allowed, "subdir");
    mkdirSync(subDir, { recursive: true });
    const hugeFile = join(allowed, "huge.bin");
    writeFileSync(hugeFile, "", "utf-8");
    truncateSync(hugeFile, MAX_BROWSER_UPLOAD_FILE_BYTES + 1);

    const opts = { allowedRoots: [allowed], browserProfilesDir: profilesDir, homeDir: fakeHome };

    expect(() => validateBrowserUploadFiles(undefined, opts)).toThrow(/UPLOAD_INVALID_FILES/);
    expect(() => validateBrowserUploadFiles([], opts)).toThrow(/UPLOAD_INVALID_FILES/);
    expect(() =>
      validateBrowserUploadFiles(Array.from({ length: MAX_BROWSER_UPLOAD_FILES + 1 }, () => okFile), opts),
    ).toThrow(/UPLOAD_TOO_MANY_FILES/);

    expect(() => validateBrowserUploadFiles([join(allowed, "missing.txt")], opts)).toThrow(
      /UPLOAD_FILE_NOT_FOUND/,
    );
    expect(() => validateBrowserUploadFiles([subDir], opts)).toThrow(/UPLOAD_NOT_REGULAR_FILE/);
    expect(() => validateBrowserUploadFiles([hugeFile], opts)).toThrow(/UPLOAD_FILE_TOO_LARGE/);
  });

  it("blocks outside paths, symlink escapes, protected directories, and sensitive credential files", () => {
    const { allowed, outside, fakeHome, profilesDir } = makeSandboxDirs();
    const outsideFile = join(outside, "secret.txt");
    writeFileSync(outsideFile, "outside-secret", "utf-8");

    const opts = {
      allowedRoots: [allowed, fakeHome],
      browserProfilesDir: profilesDir,
      homeDir: fakeHome,
    };

    // Outside allowedRoots
    expect(() => validateBrowserUploadFiles([outsideFile], opts)).toThrow(
      /PATH_OUTSIDE_ALLOWED_ROOTS/,
    );

    // Symlink escape outside allowedRoots & symlink targeting .env inside allowedRoots
    if (process.platform !== "win32") {
      const escapeLink = join(allowed, "innocent-link.txt");
      symlinkSync(outsideFile, escapeLink);
      expect(() => validateBrowserUploadFiles([escapeLink], opts)).toThrow(
        /PATH_OUTSIDE_ALLOWED_ROOTS/,
      );

      const dotEnv = join(allowed, ".env");
      writeFileSync(dotEnv, "SECRET=1\n", "utf-8");
      const envLink = join(allowed, "totally-normal.txt");
      symlinkSync(dotEnv, envLink);
      expect(() => validateBrowserUploadFiles([envLink], opts)).toThrow(/UPLOAD_SENSITIVE_FILE/);
    }

    // Protected directories: browserProfilesDir, ~/.nous*, .nous*, .git, .ssh, .aws, .gnupg, .kube
    const profileNote = join(profilesDir, "work-sso", "note.txt");
    mkdirSync(join(profilesDir, "work-sso"), { recursive: true });
    writeFileSync(profileNote, "profile-data", "utf-8");
    expect(() => validateBrowserUploadFiles([profileNote], opts)).toThrow(/UPLOAD_SENSITIVE_PATH/);

    const protectedRelPaths = [
      join(fakeHome, ".nous", "state.json"),
      join(fakeHome, ".nous-work", "config.json"),
      join(fakeHome, ".nous-profiles", "work", "knowledge", "global", "INVARIANTS.md"),
      join(allowed, ".nous-custom", "token.txt"),
      join(allowed, ".git", "config"),
      join(allowed, ".ssh", "config"),
      join(allowed, ".aws", "config"),
      join(allowed, ".gnupg", "trustdb.gpg"),
      join(allowed, ".kube", "config"),
    ];
    for (const p of protectedRelPaths) {
      mkdirSync(join(p, ".."), { recursive: true });
      writeFileSync(p, "protected", "utf-8");
      expect(() => validateBrowserUploadFiles([p], opts)).toThrow(/UPLOAD_SENSITIVE_PATH/);
    }

    // Sensitive filenames via isSensitiveRepoFile (strict upload mode!)
    const sensitiveNames = [
      ".env",
      ".env.local",
      ".env.development",
      ".env.test",
      ".env.schema",
      "id_rsa",
      "id_ed25519",
      "Cookies",
      "History",
      "History-journal",
      "Login Data",
      "Local State",
      "Web Data",
      "data.sqlite",
      "store.db",
      "vault.kdbx",
      "private.pem",
      "credentials.json",
    ];
    for (const name of sensitiveNames) {
      const p = join(allowed, name);
      writeFileSync(p, "secret", "utf-8");
      expect(() => validateBrowserUploadFiles([p], opts)).toThrow(/UPLOAD_SENSITIVE_FILE/);
    }
  });

  it("allows regular non-sensitive files inside allowedRoots and returns canonical realpath", () => {
    const { allowed, profilesDir, fakeHome } = makeSandboxDirs();
    const okFile = join(allowed, "invoice.pdf");
    writeFileSync(okFile, "%PDF-1.4\n", "utf-8");

    const opts = { allowedRoots: [allowed], browserProfilesDir: profilesDir, homeDir: fakeHome };
    const result = validateBrowserUploadFiles([okFile], opts);
    expect(result).toEqual([realpathSync(okFile)]);

    if (process.platform !== "win32") {
      const okAlias = join(allowed, "invoice-link.pdf");
      symlinkSync(okFile, okAlias);
      expect(validateBrowserUploadFiles([okAlias], opts)).toEqual([realpathSync(okFile)]);
    }
  });
});

describe("validateBrowserDownloadSavePath (fail-closed browser download savePath guard)", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const fn of cleanups.splice(0).reverse()) {
      fn();
    }
  });

  function makeSandboxDirs() {
    const raw = join(
      tmpdir(),
      `nous-download-guard-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    );
    mkdirSync(raw, { recursive: true });
    const root = realpathSync(raw);
    cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const allowed = join(root, "allowed");
    const outside = join(root, "outside");
    const fakeHome = join(root, "home");
    const profilesDir = join(allowed, "browser-profiles");
    mkdirSync(allowed, { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(profilesDir, { recursive: true });
    return { root, allowed, outside, fakeHome, profilesDir };
  }

  it("allows valid non-existent and nested savePath inside allowedRoots and with empty allowedRoots", () => {
    const { allowed, profilesDir, fakeHome } = makeSandboxDirs();
    const opts = { allowedRoots: [allowed], browserProfilesDir: profilesDir, homeDir: fakeHome };

    const target1 = join(allowed, "video.mp4");
    expect(validateBrowserDownloadSavePath(target1, opts)).toBe(join(realpathSync(allowed), "video.mp4"));

    const nested = join(allowed, "exports", "2027", "report.csv");
    expect(validateBrowserDownloadSavePath(nested, opts)).toBe(
      join(realpathSync(allowed), "exports", "2027", "report.csv"),
    );

    // Empty allowedRoots still allows normal paths
    expect(
      validateBrowserDownloadSavePath(target1, {
        allowedRoots: [],
        browserProfilesDir: profilesDir,
        homeDir: fakeHome,
      }),
    ).toBe(join(realpathSync(allowed), "video.mp4"));
  });

  it("blocks invalid, directory, outside-root, symlink-escape, and sensitive destination paths", () => {
    const { allowed, outside, fakeHome, profilesDir } = makeSandboxDirs();
    const opts = {
      allowedRoots: [allowed, fakeHome],
      browserProfilesDir: profilesDir,
      homeDir: fakeHome,
    };

    expect(() => validateBrowserDownloadSavePath("", opts)).toThrow(/DOWNLOAD_INVALID_SAVE_PATH/);
    expect(() => validateBrowserDownloadSavePath("   ", opts)).toThrow(/DOWNLOAD_INVALID_SAVE_PATH/);
    expect(() => validateBrowserDownloadSavePath(join(allowed, "bad\0name.bin"), opts)).toThrow(
      /DOWNLOAD_INVALID_SAVE_PATH/,
    );
    expect(() => validateBrowserDownloadSavePath("-evil.bin", opts)).toThrow(
      /DOWNLOAD_INVALID_SAVE_PATH/,
    );

    const existingDir = join(allowed, "existing-dir");
    mkdirSync(existingDir, { recursive: true });
    expect(() => validateBrowserDownloadSavePath(existingDir, opts)).toThrow(
      /DOWNLOAD_INVALID_SAVE_PATH/,
    );

    expect(() => validateBrowserDownloadSavePath(join(outside, "escape.mp4"), opts)).toThrow(
      /PATH_OUTSIDE_ALLOWED_ROOTS/,
    );

    if (process.platform !== "win32") {
      const outsideFile = join(outside, "target.txt");
      writeFileSync(outsideFile, "outside", "utf-8");
      const escapeLink = join(allowed, "escape-link.txt");
      symlinkSync(outsideFile, escapeLink);
      expect(() => validateBrowserDownloadSavePath(escapeLink, opts)).toThrow(
        /PATH_OUTSIDE_ALLOWED_ROOTS/,
      );

      const dirEscapeLink = join(allowed, "dir-escape");
      symlinkSync(outside, dirEscapeLink);
      expect(() => validateBrowserDownloadSavePath(join(dirEscapeLink, "new.bin"), opts)).toThrow(
        /PATH_OUTSIDE_ALLOWED_ROOTS/,
      );

      const danglingLink = join(allowed, "dangling.bin");
      symlinkSync(join(outside, "nonexistent.bin"), danglingLink);
      expect(() => validateBrowserDownloadSavePath(danglingLink, opts)).toThrow(
        /DOWNLOAD_SENSITIVE_PATH/,
      );
    }

    const blockedPaths = [
      join(profilesDir, "default", "override.bin"),
      join(fakeHome, ".nous", "state.json"),
      join(fakeHome, ".nous-profiles", "work", "data", "hub.sqlite"),
      join(allowed, ".git", "config"),
      join(allowed, ".ssh", "authorized_keys"),
      join(allowed, ".aws", "credentials"),
      join(allowed, ".gnupg", "secring.gpg"),
      join(allowed, ".kube", "config"),
      join(allowed, ".env"),
      join(allowed, ".env.local"),
      join(allowed, "id_rsa"),
      join(allowed, "private.pem"),
      join(allowed, "Cookies"),
      join(allowed, "vault.kdbx"),
    ];
    for (const p of blockedPaths) {
      expect(() => validateBrowserDownloadSavePath(p, opts), `expected block on ${p}`).toThrow(
        /DOWNLOAD_SENSITIVE_PATH/,
      );
    }
  });
});

describe("isolated profile workspaces/** allowance & strict .nous* security boundaries", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const fn of cleanups.splice(0).reverse()) {
      fn();
    }
  });

  function makeProfileSandbox() {
    const raw = join(
      tmpdir(),
      `nous-profile-ws-guard-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    );
    mkdirSync(raw, { recursive: true });
    const root = realpathSync(raw);
    cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const fakeHome = join(root, "home");
    const workProfile = join(fakeHome, ".nous-profiles", "work");
    const otherProfile = join(fakeHome, ".nous-profiles", "other");
    const defaultProfile = join(fakeHome, ".nous");
    const customProfile = join(root, "custom-isolated-profile");
    const customNousProfile = join(root, ".nous-custom-profile");

    const workWorkspaceBot = join(workProfile, "workspaces", "bot-a");
    const otherWorkspaceBot = join(otherProfile, "workspaces", "bot-b");
    const defaultWorkspaceBot = join(defaultProfile, "workspaces", "bot-default");
    const customWorkspaceBot = join(customProfile, "workspaces", "bot-custom");
    const customNousWorkspaceBot = join(customNousProfile, "workspaces", "bot-nous-custom");
    const browserProfilesDir = join(workProfile, "browser-profiles");

    for (const dir of [
      join(workWorkspaceBot, "input"),
      join(otherWorkspaceBot, "input"),
      join(defaultWorkspaceBot, "input"),
      join(customWorkspaceBot, "input"),
      join(customNousWorkspaceBot, "input"),
      join(browserProfilesDir, "default"),
      join(workProfile, "secrets"),
      join(workProfile, "keys"),
      join(workProfile, "data"),
      join(workProfile, "providers", "gemini"),
      join(workProfile, "artifacts"),
      join(workProfile, "logs"),
      join(workProfile, "knowledge", "global"),
      join(customProfile, "providers", "codex"),
      join(customProfile, "artifacts"),
      join(customProfile, "logs"),
      join(customProfile, "secrets"),
      join(fakeHome, ".claude"),
      join(fakeHome, ".codex"),
      join(fakeHome, ".gemini"),
      join(fakeHome, ".config", "gh"),
      join(fakeHome, ".config", "gcloud"),
      join(fakeHome, ".config", "opencode"),
    ]) {
      mkdirSync(dir, { recursive: true });
    }

    return {
      root,
      fakeHome,
      workProfile,
      otherProfile,
      defaultProfile,
      customProfile,
      customNousProfile,
      workWorkspaceBot,
      otherWorkspaceBot,
      defaultWorkspaceBot,
      customWorkspaceBot,
      customNousWorkspaceBot,
      browserProfilesDir,
    };
  }

  it("allows regular upload & download paths inside isolated profile workspaces/** (profileRootDir, ~/.nous-profiles/<profile>, ~/.nous) while enforcing allowedRoots", () => {
    const sb = makeProfileSandbox();

    const workInput = join(sb.workWorkspaceBot, "input", "sample.png");
    const defaultInput = join(sb.defaultWorkspaceBot, "input", "brief.pdf");
    const otherInput = join(sb.otherWorkspaceBot, "input", "notes.txt");
    const customInput = join(sb.customWorkspaceBot, "input", "slide.png");
    const customNousInput = join(sb.customNousWorkspaceBot, "input", "clip.mp4");
    for (const f of [workInput, defaultInput, otherInput, customInput, customNousInput]) {
      writeFileSync(f, "regular-workspace-content", "utf-8");
    }

    const workWorkspacesRoot = join(sb.workProfile, "workspaces");
    const scopedOpts = {
      allowedRoots: [workWorkspacesRoot],
      browserProfilesDir: sb.browserProfilesDir,
      profileRootDir: sb.workProfile,
      homeDir: sb.fakeHome,
    };

    // 1. Upload & download inside ~/.nous-profiles/work/workspaces/** with matching profileRootDir & allowedRoots
    expect(validateBrowserUploadFiles([workInput], scopedOpts)).toEqual([realpathSync(workInput)]);
    const workDownload = join(sb.workWorkspaceBot, "output", "video.mp4");
    expect(validateBrowserDownloadSavePath(workDownload, scopedOpts)).toBe(
      join(realpathSync(sb.workWorkspaceBot), "output", "video.mp4"),
    );

    // 2. allowedRoots still blocks another profile's workspaces/** even though it is a recognized workspace layout
    expect(() => validateBrowserUploadFiles([otherInput], scopedOpts)).toThrow(
      /PATH_OUTSIDE_ALLOWED_ROOTS/,
    );
    expect(() =>
      validateBrowserDownloadSavePath(join(sb.otherWorkspaceBot, "output", "video.mp4"), scopedOpts),
    ).toThrow(/PATH_OUTSIDE_ALLOWED_ROOTS/);
    expect(() => validateBrowserUploadFiles([defaultInput], scopedOpts)).toThrow(
      /PATH_OUTSIDE_ALLOWED_ROOTS/,
    );

    // 3. Without profileRootDir, ~/.nous-profiles/<profile>/workspaces/** and ~/.nous/workspaces/** are allowed when allowedRoots permits
    const homeOpts = {
      allowedRoots: [sb.fakeHome],
      browserProfilesDir: sb.browserProfilesDir,
      homeDir: sb.fakeHome,
    };
    expect(validateBrowserUploadFiles([workInput], homeOpts)).toEqual([realpathSync(workInput)]);
    expect(validateBrowserUploadFiles([defaultInput], homeOpts)).toEqual([realpathSync(defaultInput)]);
    expect(
      validateBrowserDownloadSavePath(join(sb.defaultWorkspaceBot, "output", "out.mp4"), homeOpts),
    ).toBe(join(realpathSync(sb.defaultWorkspaceBot), "output", "out.mp4"));

    // 4. Custom profileRootDir/workspaces/** (both non-.nous and .nous-prefixed outside ~)
    const customOpts = {
      allowedRoots: [join(sb.customProfile, "workspaces")],
      browserProfilesDir: join(sb.customProfile, "browser-profiles"),
      profileRootDir: sb.customProfile,
      homeDir: sb.fakeHome,
    };
    expect(validateBrowserUploadFiles([customInput], customOpts)).toEqual([realpathSync(customInput)]);
    expect(
      validateBrowserDownloadSavePath(join(sb.customWorkspaceBot, "output", "out.png"), customOpts),
    ).toBe(join(realpathSync(sb.customWorkspaceBot), "output", "out.png"));

    const customNousOpts = {
      allowedRoots: [join(sb.customNousProfile, "workspaces")],
      browserProfilesDir: join(sb.customNousProfile, "browser-profiles"),
      profileRootDir: sb.customNousProfile,
      homeDir: sb.fakeHome,
    };
    expect(validateBrowserUploadFiles([customNousInput], customNousOpts)).toEqual([
      realpathSync(customNousInput),
    ]);
    expect(
      validateBrowserDownloadSavePath(
        join(sb.customNousWorkspaceBot, "output", "rendered.mp4"),
        customNousOpts,
      ),
    ).toBe(join(realpathSync(sb.customNousWorkspaceBot), "output", "rendered.mp4"));

    // Without matching profileRootDir, arbitrary .nous-* outside ~ remains blocked
    expect(() =>
      validateBrowserUploadFiles([customNousInput], {
        allowedRoots: [],
        browserProfilesDir: sb.browserProfilesDir,
        homeDir: sb.fakeHome,
      }),
    ).toThrow(/UPLOAD_SENSITIVE_PATH/);

    // 5. In-workspace symlinks pointing to another regular file inside workspaces/** are allowed
    if (process.platform !== "win32") {
      const inWsAlias = join(sb.workWorkspaceBot, "alias-sample.png");
      symlinkSync(workInput, inWsAlias);
      expect(validateBrowserUploadFiles([inWsAlias], scopedOpts)).toEqual([realpathSync(workInput)]);
      expect(validateBrowserDownloadSavePath(inWsAlias, scopedOpts)).toBe(realpathSync(workInput));
    }
  });

  it("continues to strictly block all sensitive .nous* subtrees, profileRootDir subtrees, credential dirs, and sensitive files inside workspaces/", () => {
    const sb = makeProfileSandbox();

    const unrestrictedOpts = {
      allowedRoots: [],
      browserProfilesDir: sb.browserProfilesDir,
      profileRootDir: sb.workProfile,
      homeDir: sb.fakeHome,
    };

    const sensitiveProfilePaths = [
      join(sb.workProfile, "browser-profiles", "default", "note.txt"),
      join(sb.workProfile, "secrets", "api-key.txt"),
      join(sb.workProfile, "keys", "node.key"),
      join(sb.workProfile, "data", "hub.sqlite"),
      join(sb.workProfile, "data", "plain.txt"),
      join(sb.workProfile, "providers", "gemini", "state.txt"),
      join(sb.workProfile, "artifacts", "blob.txt"),
      join(sb.workProfile, "logs", "hub.log"),
      join(sb.workProfile, "profile.json"),
      join(sb.workProfile, "knowledge", "global", "INVARIANTS.md"),
      // Fake profile names matching sensitive/dot directories
      join(sb.fakeHome, ".nous-profiles", "secrets", "workspaces", "bot", "x.txt"),
      join(sb.fakeHome, ".nous-profiles", ".hidden", "workspaces", "bot", "x.txt"),
      // Nested forbidden directories inside workspaces/**
      join(sb.workWorkspaceBot, ".nous", "internal.txt"),
      join(sb.workWorkspaceBot, ".nous-hidden", "state.txt"),
      join(sb.workWorkspaceBot, ".git", "config"),
      join(sb.workWorkspaceBot, ".ssh", "config"),
      join(sb.workWorkspaceBot, ".aws", "config"),
      join(sb.workWorkspaceBot, ".gnupg", "trustdb.gpg"),
      join(sb.workWorkspaceBot, ".kube", "config"),
      // Third-party CLI credential stores
      join(sb.fakeHome, ".claude", "settings.json"),
      join(sb.fakeHome, ".codex", "auth.json"),
      join(sb.fakeHome, ".gemini", "oauth_creds.json"),
      join(sb.fakeHome, ".config", "gh", "hosts.yml"),
      join(sb.fakeHome, ".config", "gcloud", "credentials.db"),
      join(sb.fakeHome, ".config", "opencode", "auth.json"),
    ];

    for (const p of sensitiveProfilePaths) {
      mkdirSync(join(p, ".."), { recursive: true });
      writeFileSync(p, "sensitive-content", "utf-8");
      expect(
        () => validateBrowserUploadFiles([p], unrestrictedOpts),
        `expected upload block on ${p}`,
      ).toThrow(/UPLOAD_SENSITIVE_PATH/);
      expect(
        () => validateBrowserDownloadSavePath(p, unrestrictedOpts),
        `expected download block on ${p}`,
      ).toThrow(/DOWNLOAD_SENSITIVE_PATH/);
    }

    // Non-existent file literally named "workspaces" at profile root (not inside workspaces/**)
    const bareWorkspacesFile = join(sb.fakeHome, ".nous-profiles", "fresh-profile", "workspaces");
    expect(() => validateBrowserDownloadSavePath(bareWorkspacesFile, unrestrictedOpts)).toThrow(
      /DOWNLOAD_SENSITIVE_PATH/,
    );

    // Relative ".." traversal escaping workspaces/** into sibling sensitive profile directories
    for (const escaped of [
      join(sb.workWorkspaceBot, "..", "..", "secrets", "api-key.txt"),
      join(sb.workWorkspaceBot, "..", "..", "providers", "gemini", "state.txt"),
      join(sb.workWorkspaceBot, "..", "..", "logs", "hub.log"),
      join(sb.workWorkspaceBot, "..", "..", "browser-profiles", "default", "note.txt"),
      join(sb.workWorkspaceBot, "..", "..", "profile.json"),
    ]) {
      expect(() => validateBrowserUploadFiles([escaped], unrestrictedOpts), `upload traversal ${escaped}`).toThrow(
        /UPLOAD_SENSITIVE_PATH/,
      );
      expect(
        () => validateBrowserDownloadSavePath(escaped, unrestrictedOpts),
        `download traversal ${escaped}`,
      ).toThrow(/DOWNLOAD_SENSITIVE_PATH/);
    }

    // Custom (non-.nous) profileRootDir still blocks providers/, artifacts/, logs/, secrets/, profile.json
    const customOpts = {
      allowedRoots: [],
      browserProfilesDir: join(sb.customProfile, "browser-profiles"),
      profileRootDir: sb.customProfile,
      homeDir: sb.fakeHome,
    };
    for (const p of [
      join(sb.customProfile, "providers", "codex", "state.txt"),
      join(sb.customProfile, "artifacts", "blob.bin"),
      join(sb.customProfile, "logs", "node.log"),
      join(sb.customProfile, "secrets", "secret.txt"),
      join(sb.customProfile, "profile.json"),
    ]) {
      writeFileSync(p, "custom-sensitive", "utf-8");
      expect(() => validateBrowserUploadFiles([p], customOpts), `upload block ${p}`).toThrow(
        /UPLOAD_SENSITIVE_PATH/,
      );
      expect(() => validateBrowserDownloadSavePath(p, customOpts), `download block ${p}`).toThrow(
        /DOWNLOAD_SENSITIVE_PATH/,
      );
    }

    // Sensitive filenames inside workspaces/** are still blocked by isSensitiveRepoFile(mode: "upload") / findBlockedSensitivePath
    const sensitiveWorkspaceFiles = [
      ".env",
      ".env.local",
      "id_rsa",
      "private.pem",
      "store.sqlite",
      "Cookies",
      "Login Data",
      "credentials.json",
    ];
    for (const name of sensitiveWorkspaceFiles) {
      const p = join(sb.workWorkspaceBot, name);
      writeFileSync(p, "secret", "utf-8");
      expect(
        () => validateBrowserUploadFiles([p], unrestrictedOpts),
        `expected upload block on workspace file ${name}`,
      ).toThrow(/UPLOAD_SENSITIVE_(?:FILE|PATH)/);
      expect(
        () => validateBrowserDownloadSavePath(p, unrestrictedOpts),
        `expected download block on workspace file ${name}`,
      ).toThrow(/DOWNLOAD_SENSITIVE_PATH/);
    }
  });

  it("blocks symlink escapes (including dangling file and directory symlinks) from workspaces/** into sensitive profile directories", () => {
    if (process.platform === "win32") {
      return;
    }
    const sb = makeProfileSandbox();
    const opts = {
      allowedRoots: [],
      browserProfilesDir: sb.browserProfilesDir,
      profileRootDir: sb.workProfile,
      homeDir: sb.fakeHome,
    };

    const secretFile = join(sb.workProfile, "secrets", "secret.txt");
    const browserProfileFile = join(sb.browserProfilesDir, "default", "prefs.txt");
    const dataFile = join(sb.workProfile, "data", "records.txt");
    const providerFile = join(sb.workProfile, "providers", "gemini", "state.txt");
    const logFile = join(sb.workProfile, "logs", "hub.log");
    for (const f of [secretFile, browserProfileFile, dataFile, providerFile, logFile]) {
      writeFileSync(f, "sensitive", "utf-8");
    }

    // 1. File symlinks inside workspaces/** pointing to sensitive profile targets
    const fileLinks = [
      { link: join(sb.workWorkspaceBot, "link-secret.txt"), target: secretFile },
      { link: join(sb.workWorkspaceBot, "link-browser.txt"), target: browserProfileFile },
      { link: join(sb.workWorkspaceBot, "link-data.txt"), target: dataFile },
      { link: join(sb.workWorkspaceBot, "link-provider.txt"), target: providerFile },
      { link: join(sb.workWorkspaceBot, "link-log.txt"), target: logFile },
    ];
    for (const { link, target } of fileLinks) {
      symlinkSync(target, link);
      expect(() => validateBrowserUploadFiles([link], opts), `upload symlink ${link}`).toThrow(
        /UPLOAD_SENSITIVE_PATH/,
      );
      expect(() => validateBrowserDownloadSavePath(link, opts), `download symlink ${link}`).toThrow(
        /DOWNLOAD_SENSITIVE_PATH/,
      );
    }

    // 2. Directory symlinks inside workspaces/** pointing to sensitive profile directories
    const dirLinks = [
      { link: join(sb.workWorkspaceBot, "dir-secrets"), target: join(sb.workProfile, "secrets") },
      { link: join(sb.workWorkspaceBot, "dir-browser"), target: sb.browserProfilesDir },
      { link: join(sb.workWorkspaceBot, "dir-data"), target: join(sb.workProfile, "data") },
      { link: join(sb.workWorkspaceBot, "dir-providers"), target: join(sb.workProfile, "providers") },
    ];
    for (const { link, target } of dirLinks) {
      symlinkSync(target, link);
      expect(
        () => validateBrowserDownloadSavePath(join(link, "dropped.txt"), opts),
        `download via dir symlink ${link}`,
      ).toThrow(/DOWNLOAD_SENSITIVE_PATH/);
    }

    // 3. Dangling file symlink inside workspaces/** pointing to non-existent sensitive path
    const danglingFileLink = join(sb.workWorkspaceBot, "dangling-secret.txt");
    symlinkSync(join(sb.workProfile, "secrets", "future.txt"), danglingFileLink);
    expect(() => validateBrowserUploadFiles([danglingFileLink], opts)).toThrow(
      /UPLOAD_SENSITIVE_PATH/,
    );
    expect(() => validateBrowserDownloadSavePath(danglingFileLink, opts)).toThrow(
      /DOWNLOAD_SENSITIVE_PATH/,
    );

    // 4. Dangling directory symlink ancestor inside workspaces/** pointing to non-existent sensitive subdir
    const danglingDirLink = join(sb.workWorkspaceBot, "dangling-secrets-dir");
    symlinkSync(join(sb.workProfile, "secrets", "future-subdir"), danglingDirLink);
    expect(() => validateBrowserUploadFiles([join(danglingDirLink, "file.txt")], opts)).toThrow(
      /UPLOAD_SENSITIVE_PATH/,
    );
    expect(() =>
      validateBrowserDownloadSavePath(join(danglingDirLink, "nested", "out.mp4"), opts),
    ).toThrow(/DOWNLOAD_SENSITIVE_PATH/);
  });
});
