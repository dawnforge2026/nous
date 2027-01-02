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
