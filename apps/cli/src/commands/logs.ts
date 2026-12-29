import { existsSync, openSync, readdirSync, readFileSync, readSync, closeSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseBoundedIntOption, printOut, type CliContext } from "../cli-helpers.js";
import { defaultProfilesBaseDir, readCurrentProfileName } from "../profile-lite.js";

const LOG_SECRET_RULES: ReadonlyArray<{ regex: RegExp; replacement: string }> = [
  // Full PEM private key blocks and single-line PEM headers
  {
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED_SECRET]",
  },
  {
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[^\r\n]*/g,
    replacement: "[REDACTED_SECRET]",
  },
  // OpenAI / Anthropic / synthetic sk-* keys
  {
    regex: /\bsk-(?:ant-[A-Za-z0-9_-]{8,}|[A-Za-z0-9_-]{8,})\b/g,
    replacement: "[REDACTED_SECRET]",
  },
  // Nous federation/hook/device/enroll/api tokens
  {
    regex: /\b(?:extcb|nous_hk|nous_dev|nous_enroll)_[A-Za-z0-9_-]{6,}\b/g,
    replacement: "[REDACTED_SECRET]",
  },
  {
    regex: /\bnous_[a-f0-9]{12,}\b/gi,
    replacement: "[REDACTED_SECRET]",
  },
  // GitHub PATs
  {
    regex: /\b(?:gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/g,
    replacement: "[REDACTED_SECRET]",
  },
  // Slack tokens & AWS access keys
  {
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replacement: "[REDACTED_SECRET]",
  },
  {
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
    replacement: "[REDACTED_SECRET]",
  },
  // Telegram bot tokens (bare or /bot<token>)
  {
    regex: /(?<![A-Za-z0-9_])(bot)?\d{7,12}:[A-Za-z0-9_-]{25,}(?![A-Za-z0-9_-])/g,
    replacement: "$1[REDACTED_SECRET]",
  },
  // URL embedded credentials
  {
    regex: /([a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:)(?!\[REDACTED)([^/@?#\s]+)(@)/gi,
    replacement: "$1[REDACTED_SECRET]$3",
  },
  // Bearer / Authorization Token headers
  {
    regex: /\b(Bearer\s+)(?!\[REDACTED\b)[A-Za-z0-9._~+/-]{4,}=*/gi,
    replacement: "$1[REDACTED_SECRET]",
  },
  {
    regex: /\b(Authorization\s*:\s*Token\s+)(?!\[REDACTED\b)[A-Za-z0-9._~+/-]{4,}=*/gi,
    replacement: "$1[REDACTED_SECRET]",
  },
  // Explicit well-known secret environment/config assignments
  {
    regex:
      /\b((?:FEISHU_APP_SECRET|TELEGRAM_BOT_TOKEN|GITHUB_TOKEN|NOUS_API_TOKEN|NOUS_HMAC_SECRET|NOUS_WEBHOOK_SECRET|OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY)["']?\s*[:=]\s*["']?)(?!\[REDACTED\b)([^\s"',;}{]{4,})(["']?)/gi,
    replacement: "$1[REDACTED_SECRET]$3",
  },
  // Generic secret assignments
  {
    regex:
      /(?<!\b(?:const|let|var)\s+)\b((?:[A-Z0-9_]*_)?(?:app_secret|bot_token|api[_-]?key|auth_token|access_token|refresh_token|private_key|client_secret|password|passwd|secret|token)["']?\s*[:=]\s*["']?)(?!\[REDACTED\b)(?![^\s"'`]*\.\.\.)(?!<)(?!\$\{)(?!\$[A-Z_])(?![A-Za-z_][A-Za-z0-9_.]*\()([A-Za-z0-9_\-.+/@!$%^&*:=]{8,})(["']?)/gi,
    replacement: "$1[REDACTED_SECRET]$3",
  },
];

/**
 * Redacts all known secret shapes (Bearer tokens, sk-*, extcb_*, nous_hk_*, nous_dev_*,
 * FEISHU_APP_SECRET, TELEGRAM_BOT_TOKEN, GITHUB_TOKEN, PEM keys, etc.) from a single log line.
 */
export function redactLogLine(line: string): string {
  if (!line) return line;
  let out = line;
  for (const rule of LOG_SECRET_RULES) {
    rule.regex.lastIndex = 0;
    out = out.replace(rule.regex, rule.replacement);
  }
  return out;
}

export interface LogFileEntry {
  name: string;
  path: string;
  sizeBytes: number;
  mtimeMs: number;
  mtime: string;
}

export function listProfileLogFiles(logsDir: string): LogFileEntry[] {
  if (!existsSync(logsDir)) return [];
  const entries: LogFileEntry[] = [];

  const scanDir = (dir: string, prefix = "") => {
    let items: string[];
    try {
      items = readdirSync(dir);
    } catch {
      return;
    }
    for (const item of items) {
      const fullPath = join(dir, item);
      let st;
      try {
        st = statSync(fullPath);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (!prefix) {
          scanDir(fullPath, `${item}/`);
        }
        continue;
      }
      if (!st.isFile() || !item.toLowerCase().endsWith(".log")) continue;
      entries.push({
        name: `${prefix}${item}`,
        path: fullPath,
        sizeBytes: st.size,
        mtimeMs: st.mtimeMs,
        mtime: new Date(st.mtimeMs).toISOString(),
      });
    }
  };

  scanDir(logsDir);
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
  return entries;
}

const VALID_LOG_TARGETS = new Set(["hub", "node", "all-in-one", "lifecycle"]);

export function resolveLogFileTarget(
  files: readonly LogFileEntry[],
  opts: { target?: string; operation?: string; stderr?: boolean },
): LogFileEntry | null {
  if (opts.operation) {
    const op = opts.operation.trim();
    const exact = files.find((f) => f.name.includes(op));
    return exact ?? null;
  }

  const preferStderr = Boolean(opts.stderr);

  if (opts.target) {
    const target = opts.target.trim().toLowerCase();
    if (!VALID_LOG_TARGETS.has(target)) {
      throw new Error(
        `Invalid logs target "${opts.target}". Expected one of: hub, node, all-in-one, lifecycle`,
      );
    }
    const matching = files.filter((f) => {
      const base = f.name.split("/").pop()?.toLowerCase() ?? f.name.toLowerCase();
      return (
        base === `${target}.log` ||
        base.startsWith(`${target}.`) ||
        base.startsWith(`${target}-`) ||
        base.startsWith(`${target}_`)
      );
    });
    if (matching.length === 0) return null;
    if (preferStderr) {
      const stderrMatch = matching.find((f) => f.name.toLowerCase().includes("stderr"));
      if (stderrMatch) return stderrMatch;
    } else {
      const stdoutMatch = matching.find(
        (f) => f.name.toLowerCase().includes("stdout") || f.name.toLowerCase().endsWith(`${target}.log`),
      );
      if (stdoutMatch) return stdoutMatch;
    }
    return matching[0] ?? null;
  }

  if (preferStderr) {
    const stderrMatch = files.find((f) => f.name.toLowerCase().includes("stderr"));
    if (stderrMatch) return stderrMatch;
  }
  return files[0] ?? null;
}

export function readTailRedactedLines(filePath: string, maxLines: number): {
  totalLines: number;
  lines: string[];
  byteOffset: number;
} {
  const raw = readFileSync(filePath, "utf-8");
  const byteOffset = Buffer.byteLength(raw, "utf-8");
  if (!raw) {
    return { totalLines: 0, lines: [], byteOffset: 0 };
  }
  const split = raw.split(/\r?\n/);
  if (split.length > 0 && split[split.length - 1] === "") {
    split.pop();
  }
  const sliced = maxLines <= 0 ? [] : split.slice(-maxLines);
  return {
    totalLines: split.length,
    lines: sliced.map(redactLogLine),
    byteOffset,
  };
}

async function followLogFile(
  filePath: string,
  startOffset: number,
  asJson: boolean,
  write: (chunk: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  let offset = startOffset;
  let carry = "";

  const drainAppended = () => {
    let st;
    try {
      st = statSync(filePath);
    } catch {
      return;
    }
    if (st.size < offset) {
      offset = 0;
      carry = "";
    }
    if (st.size <= offset) return;
    const len = st.size - offset;
    const buf = Buffer.allocUnsafe(len);
    const fd = openSync(filePath, "r");
    try {
      const bytesRead = readSync(fd, buf, 0, len, offset);
      offset += bytesRead;
      const chunk = carry + buf.subarray(0, bytesRead).toString("utf-8");
      const parts = chunk.split(/\r?\n/);
      carry = parts.pop() ?? "";
      for (const line of parts) {
        const safe = redactLogLine(line);
        if (asJson) {
          write(`${JSON.stringify({ file: filePath, line: safe })}\n`);
        } else {
          write(`${safe}\n`);
        }
      }
    } finally {
      closeSync(fd);
    }
  };

  await new Promise<void>((resolvePromise) => {
    const timer = setInterval(drainAppended, 200);
    const stop = () => {
      clearInterval(timer);
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      signal?.removeEventListener("abort", stop);
      if (carry) {
        const safe = redactLogLine(carry);
        if (asJson) {
          write(`${JSON.stringify({ file: filePath, line: safe })}\n`);
        } else {
          write(`${safe}\n`);
        }
        carry = "";
      }
      resolvePromise();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    if (signal) {
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
    }
  });
}

export function registerLogsCommand(ctx: CliContext): void {
  const { program } = ctx;

  program
    .command("logs [target]")
    .description("Inspect and tail secret-redacted local Nous profile logs (hub | node | all-in-one | lifecycle)")
    .option("--profile <name>", "Isolated profile name (defaults to NOUS_PROFILE, active profile, or 'default')")
    .option("--profiles-root <dir>", "Base directory for isolated profiles", defaultProfilesBaseDir())
    .option("--operation <lcrId>", "Inspect a specific lifecycle operation log by ID")
    .option("--lines <n>", "Number of trailing lines to print (0..50000)", "100")
    .option("-f, --follow", "Continuously follow appended log lines with live secret redaction", false)
    .option("--stderr", "Prefer .stderr.log file for the selected target", false)
    .option("--all", "List all available log files with byte sizes and modification timestamps", false)
    .action(async (target: string | undefined, opts) => {
      const g = program.opts<{ profile?: string; json: boolean }>();
      const profilesRoot = String(opts.profilesRoot || defaultProfilesBaseDir());
      const resolvedProfileName =
        String(
          opts.profile ??
            g.profile ??
            process.env.NOUS_PROFILE ??
            readCurrentProfileName(profilesRoot) ??
            "default",
        ).trim() || "default";

      const { loadProfile } = await import("../profile-config.js");
      const cfg = loadProfile(resolvedProfileName, profilesRoot);
      const files = listProfileLogFiles(cfg.paths.logsDir);

      if (opts.all) {
        if (g.json) {
          printOut(
            {
              profile: cfg.profile,
              logsDir: cfg.paths.logsDir,
              files,
            },
            true,
          );
          return;
        }
        if (files.length === 0) {
          console.log(`No log files found in ${cfg.paths.logsDir}`);
          return;
        }
        console.log(`Log files for profile "${cfg.profile}" (${cfg.paths.logsDir}):`);
        for (const f of files) {
          console.log(`  ${f.name.padEnd(36, " ")} ${String(f.sizeBytes).padStart(10, " ")} B  ${f.mtime}`);
        }
        return;
      }

      const selected = resolveLogFileTarget(files, {
        target,
        operation: opts.operation ? String(opts.operation).trim() : undefined,
        stderr: Boolean(opts.stderr),
      });

      if (!selected) {
        if (opts.operation) {
          throw new Error(
            `No lifecycle log matching operation "${opts.operation}" found in ${cfg.paths.logsDir}`,
          );
        }
        if (g.json) {
          printOut(
            {
              profile: cfg.profile,
              logsDir: cfg.paths.logsDir,
              target: target ?? null,
              file: null,
              totalLines: 0,
              lines: [],
            },
            true,
          );
        } else {
          console.log(`No matching log files found in ${cfg.paths.logsDir}`);
        }
        return;
      }

      const maxLines = parseBoundedIntOption(String(opts.lines ?? "100"), "--lines", 0, 50_000);
      const { totalLines, lines, byteOffset } = readTailRedactedLines(selected.path, maxLines);

      if (opts.follow) {
        for (const line of lines) {
          if (g.json) {
            process.stdout.write(`${JSON.stringify({ file: selected.path, line })}\n`);
          } else {
            process.stdout.write(`${line}\n`);
          }
        }
        await followLogFile(selected.path, byteOffset, Boolean(g.json), (chunk) => {
          process.stdout.write(chunk);
        });
        return;
      }

      if (g.json) {
        printOut(
          {
            profile: cfg.profile,
            target: target ?? null,
            file: selected.path,
            name: selected.name,
            sizeBytes: selected.sizeBytes,
            mtime: selected.mtime,
            totalLines,
            lines,
          },
          true,
        );
        return;
      }

      for (const line of lines) {
        console.log(line);
      }
    });
}
