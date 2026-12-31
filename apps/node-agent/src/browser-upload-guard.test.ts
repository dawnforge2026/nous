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
