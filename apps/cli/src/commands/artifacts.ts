import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, resolve } from "node:path";
import {
  defaultHubUrl,
  parseBoundedIntOption,
  printOut,
  resolveCliToken,
  type CliContext,
} from "../cli-helpers.js";

const EXT_TO_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
  ".json": "application/json",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".zip": "application/zip",
};

function inferArtifactMimeType(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  return EXT_TO_MIME[ext] ?? "application/octet-stream";
}

interface HubArtifactUploadResponse {
  artifact: {
    id: string;
    mimeType: string;
    byteSize: number;
    sha256: string;
    createdAt?: number;
    sessionId?: string;
  };
  token: string;
  relativeDownloadPath: string;
  downloadUrl: string;
}

interface HubArtifactSignResponse {
  artifactId: string;
  mime: string;
  byteSize: number;
  sha256: string;
  token: string;
  relativeDownloadPath: string;
  downloadUrl: string;
}

export function registerArtifactsCommands(ctx: CliContext): void {
  const { program, hubApi } = ctx;

  const artifactsCmd = program
    .command("artifacts")
    .alias("artifact")
    .description("Upload local files as Hub Artifacts and mint signed download URLs");

  artifactsCmd
    .command("upload <filePath>")
    .description("Upload a local file to Hub Artifact Store (returns artifactId for --artifact on session send/steer/broadcast)")
    .option("--session <sessionId>", "Optional session ID to associate with this artifact")
    .option("--mime <mimeType>", "Explicit MIME type (defaults to extension inference)")
    .option("--ttl-ms <ms>", "Optional requested artifact TTL in milliseconds")
    .action(async (filePath: string, opts) => {
      const g = program.opts<{
        hub?: string;
        profile?: string;
        token?: string;
        timeoutMs?: string;
        json: boolean;
      }>();
      const absPath = resolve(filePath);
      if (!existsSync(absPath)) {
        throw new Error(`Artifact file does not exist: ${absPath}`);
      }
      const st = statSync(absPath);
      if (!st.isFile()) {
        throw new Error(`Artifact path is not a regular file: ${absPath}`);
      }
      const bytes = readFileSync(absPath);
      const mimeType = opts.mime ? String(opts.mime).trim() : inferArtifactMimeType(absPath);
      const ttlMs =
        opts.ttlMs !== undefined
          ? parseBoundedIntOption(String(opts.ttlMs), "--ttl-ms", 1000, 31_536_000_000)
          : undefined;
      const timeoutMs =
        g.timeoutMs !== undefined
          ? parseBoundedIntOption(g.timeoutMs, "--timeout-ms", 100, 600_000)
          : 30_000;

      const hubUrl = (g.hub?.trim() || defaultHubUrl(g.profile)).replace(/\/+$/, "");
      const bearer = resolveCliToken(g.token, g.profile);
      const headers: Record<string, string> = {
        "content-type": mimeType,
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        ...(opts.session ? { "x-session-id": String(opts.session).trim() } : {}),
        ...(ttlMs !== undefined ? { "x-artifact-ttl-ms": String(ttlMs) } : {}),
      };

      const res = await fetch(`${hubUrl}/api/v1/artifacts`, {
        method: "POST",
        headers,
        body: new Uint8Array(bytes),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let data: unknown;
      try {
        data = JSON.parse(text);
      } catch {
        data = { raw: text };
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${JSON.stringify(data)}`);
      }
      const uploaded = data as HubArtifactUploadResponse;
      const out = {
        artifactId: uploaded.artifact.id,
        url: uploaded.downloadUrl,
        relativeDownloadPath: uploaded.relativeDownloadPath,
        sizeBytes: uploaded.artifact.byteSize,
        mimeType: uploaded.artifact.mimeType,
        sha256: uploaded.artifact.sha256,
        token: uploaded.token,
        artifact: uploaded.artifact,
      };
      if (g.json) {
        printOut(out, true);
        return;
      }
      console.log(
        `Uploaded ${out.artifactId} (${out.sizeBytes} bytes, ${out.mimeType})\n  URL: ${out.url}`,
      );
    });

  artifactsCmd
    .command("sign <artifactId>")
    .description("Mint a fresh signed download URL for an existing Hub Artifact")
    .option("--ttl-ms <ms>", "Optional requested signature TTL in milliseconds")
    .action(async (artifactId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.ttlMs !== undefined) {
        const ttlMs = parseBoundedIntOption(String(opts.ttlMs), "--ttl-ms", 1000, 31_536_000_000);
        qs.set("ttlMs", String(ttlMs));
      }
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      const signed = (await hubApi(
        `/api/v1/artifacts/${encodeURIComponent(artifactId.trim())}/sign${suffix}`,
      )) as HubArtifactSignResponse;
      const out = {
        ...signed,
        url: signed.downloadUrl,
        sizeBytes: signed.byteSize,
        mimeType: signed.mime,
      };
      if (g.json) {
        printOut(out, true);
        return;
      }
      console.log(
        `Signed ${out.artifactId} (${out.sizeBytes} bytes, ${out.mimeType})\n  URL: ${out.url}`,
      );
    });
}
