import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export function defaultProfilesBaseDir(): string {
  return resolve(process.env.NOUS_PROFILES_ROOT ?? join(homedir(), ".nous-profiles"));
}

export function profileConfigPath(profile: string, baseDir = defaultProfilesBaseDir()): string {
  return join(resolve(baseDir), profile, "profile.json");
}

function safeChmodLite(targetPath: string, mode: number): void {
  if (process.platform === "win32") return;
  try {
    chmodSync(targetPath, mode);
  } catch {
    // Ignore on filesystems without POSIX permissions
  }
}

export function currentProfileFilePath(baseDir = defaultProfilesBaseDir()): string {
  return join(resolve(baseDir), "current-profile");
}

export function readCurrentProfileName(baseDir = defaultProfilesBaseDir()): string | null {
  const pointerPath = currentProfileFilePath(baseDir);
  if (!existsSync(pointerPath)) return null;
  try {
    const raw = stripUtf8Bom(readFileSync(pointerPath, "utf-8")).trim();
    if (!raw || raw.includes("..") || raw.includes("/") || raw.includes("\\")) {
      return null;
    }
    return raw;
  } catch {
    return null;
  }
}

export function writeCurrentProfileName(
  profile: string,
  baseDir = defaultProfilesBaseDir(),
): string {
  const pointerPath = currentProfileFilePath(baseDir);
  mkdirSync(dirname(pointerPath), { recursive: true });
  writeFileSync(pointerPath, `${profile.trim()}\n`, "utf-8");
  safeChmodLite(pointerPath, 0o600);
  return pointerPath;
}

export function clearCurrentProfileName(baseDir = defaultProfilesBaseDir()): boolean {
  const pointerPath = currentProfileFilePath(baseDir);
  if (!existsSync(pointerPath)) return false;
  rmSync(pointerPath, { force: true });
  return true;
}

/**
 * Preserves remote OS absolute paths (POSIX `/...`, Windows `C:\...` / `C:/...`, UNC `\\...`)
 * verbatim without running host `path.resolve()`, preventing cross-OS path corruption when
 * controlling Windows nodes from macOS/Linux or vice versa. Relative paths resolve locally.
 */
export function normalizeRemotePathInput(rawPath: string, localBaseDir?: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return trimmed;
  if (
    trimmed.startsWith("/") ||
    /^[a-zA-Z]:[\\/]/.test(trimmed) ||
    trimmed.startsWith("\\\\")
  ) {
    return trimmed;
  }
  return localBaseDir ? resolve(localBaseDir, trimmed) : resolve(trimmed);
}

export function stripUtf8Bom(raw: string): string {
  return raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
}

export function parseCredentialsEnv(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of stripUtf8Bom(raw).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key && value) {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Reads an isolated 0600 `credentials.env` file into a local map WITHOUT mutating `process.env`
 * (guarantees channel/Hub secrets never leak into spawned Agent child processes).
 */
export function loadCredentialsEnvFile(filePath: string): Record<string, string> {
  if (!existsSync(filePath)) return {};
  return parseCredentialsEnv(readFileSync(filePath, "utf-8"));
}

/**
 * Lightweight profile connection resolver (zero Zod / @nous/protocol import at CLI startup).
 * Matches `buildDefaultProfileConfig()` host/port/credentialsFile conventions when `profile.json`
 * does not exist yet, and reads `profile.json` directly when present.
 */
export function readProfileConnectionInfo(
  profile: string,
  baseDir = defaultProfilesBaseDir(),
): { host: string; port: number; credentialsFile: string } {
  const safeName = profile.trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(safeName)) {
    throw new Error(`Invalid profile name "${profile}"`);
  }
  const absBase = resolve(baseDir);
  const rootDir = join(absBase, safeName);
  const cfgPath = join(rootDir, "profile.json");
  if (existsSync(cfgPath)) {
    const raw = JSON.parse(stripUtf8Bom(readFileSync(cfgPath, "utf-8"))) as {
      hub?: { host?: unknown; port?: unknown };
      paths?: { credentialsFile?: unknown };
    };
    const host = typeof raw.hub?.host === "string" && raw.hub.host.trim() ? raw.hub.host.trim() : "127.0.0.1";
    const port =
      typeof raw.hub?.port === "number" && Number.isInteger(raw.hub.port) && raw.hub.port >= 1 && raw.hub.port <= 65535
        ? raw.hub.port
        : safeName === "work"
          ? 8787
          : safeName === "home"
            ? 8788
            : 8789 + (safeName.charCodeAt(0) % 100);
    const credentialsFile =
      typeof raw.paths?.credentialsFile === "string" && raw.paths.credentialsFile.trim()
        ? raw.paths.credentialsFile.trim()
        : join(rootDir, "secrets", "credentials.env");
    return { host, port, credentialsFile };
  }
  const defaultPort =
    safeName === "work"
      ? 8787
      : safeName === "home"
        ? 8788
        : 8789 + (safeName.charCodeAt(0) % 100);
  return {
    host: "127.0.0.1",
    port: defaultPort,
    credentialsFile: join(rootDir, "secrets", "credentials.env"),
  };
}
