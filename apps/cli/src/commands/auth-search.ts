import { existsSync } from "node:fs";
import type { Command } from "commander";
import {
  defaultHubUrl,
  parseBoundedIntOption,
  printOut,
  resolveCliTokenWithSource,
  type CliContext,
} from "../cli-helpers.js";
import {
  clearCurrentProfileName,
  defaultProfilesBaseDir,
  profileConfigPath,
  readCurrentProfileName,
  writeCurrentProfileName,
} from "../profile-lite.js";

interface GlobalSearchHitLike {
  type?: string;
  id?: string;
  sessionId?: string;
  botId?: string;
  workstreamId?: string;
  title?: string;
  snippet?: string;
  slug?: string;
}

const VALID_SEARCH_TYPES = new Set(["all", "sessions", "messages", "workstreams", "docs"]);

function parseSearchTypesOption(raw?: string): string[] | undefined {
  if (!raw || !raw.trim()) return undefined;
  const parts = raw
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) return undefined;
  for (const p of parts) {
    if (!VALID_SEARCH_TYPES.has(p)) {
      throw new Error(
        `Invalid --types value "${p}". Expected "all" or comma-separated values from: sessions,messages,workstreams,docs`,
      );
    }
  }
  if (parts.includes("all")) return undefined;
  return [...new Set(parts)];
}

export function registerAuthSearchCommands(ctx: CliContext): void {
  const { program, hubApi } = ctx;

  // 1. Unified Global Search (`GET /api/v1/search/global`)
  program
    .command("search <query>")
    .description("Unified global FTS5 search across sessions, messages, workstreams, and workstream docs")
    .option("--types <csv>", "Filter hit types: all|sessions|messages|workstreams|docs (comma-separated)", "all")
    .option("--bot <botId>", "Filter hits to sessions/messages owned by a specific Bot")
    .option("--workstream <workstreamId>", "Filter hits to a specific Workstream")
    .option("--no-archived", "Exclude archived sessions and workstreams from search results")
    .option("--limit <n>", "Max hits to return (1..100)")
    .action(async (query: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const types = parseSearchTypesOption(opts.types);
      const params = new URLSearchParams({ q: query });
      if (types && types.length > 0) params.set("types", types.join(","));
      if (opts.bot) params.set("botId", String(opts.bot).trim());
      if (opts.workstream) params.set("workstreamId", String(opts.workstream).trim());
      if (opts.archived === false) params.set("includeArchived", "false");
      if (opts.limit !== undefined) {
        const limit = parseBoundedIntOption(String(opts.limit), "--limit", 1, 100);
        params.set("limit", String(limit));
      }

      const res = (await hubApi(`/api/v1/search/global?${params.toString()}`)) as {
        hits?: GlobalSearchHitLike[];
      };

      // Client-side safeguard when --bot or --workstream is specified in case Hub's global
      // search returns unfiltered rows across bots/workstreams.
      let hits = Array.isArray(res?.hits) ? res.hits : [];
      if (opts.bot && hits.length > 0) {
        const botFilter = String(opts.bot).trim();
        let resolvedBotId = botFilter;
        try {
          const botsRes = (await hubApi("/api/v1/bots")) as {
            bots?: Array<{ id: string; name?: string; slug?: string }>;
          };
          const matchedBot = (botsRes?.bots ?? []).find(
            (b) =>
              b.id === botFilter ||
              b.slug?.toLowerCase() === botFilter.toLowerCase() ||
              b.name?.toLowerCase() === botFilter.toLowerCase(),
          );
          if (matchedBot) resolvedBotId = matchedBot.id;
        } catch {
          // Best-effort bot name resolution
        }
        hits = hits.filter((h) => h.botId === resolvedBotId || h.botId === botFilter);
      }

      if (opts.workstream && hits.length > 0) {
        const wsFilter = String(opts.workstream).trim();
        let wsSessionIds: Set<string> | null = null;
        if (hits.some((h) => h.type === "message" && !h.workstreamId && h.sessionId)) {
          try {
            const sessRes = (await hubApi(
              `/api/v1/sessions?workstreamId=${encodeURIComponent(wsFilter)}`,
            )) as { sessions?: Array<{ id: string }> };
            wsSessionIds = new Set((sessRes?.sessions ?? []).map((s) => s.id));
          } catch {
            wsSessionIds = new Set();
          }
        }
        hits = hits.filter((h) => {
          if (h.workstreamId) return h.workstreamId === wsFilter;
          if (h.sessionId && wsSessionIds) return wsSessionIds.has(h.sessionId);
          return false;
        });
      }

      printOut({ ...res, hits }, g.json);
    });

  // 2. Auth Status (`GET /api/v1/auth/status`, ZERO secret bytes ever printed!)
  const authCmd = program
    .command("auth")
    .description("Inspect Hub authentication status and resolved credential source (never prints secrets)");

  authCmd
    .command("status")
    .description("Verify Hub Bearer authentication and report resolved profile and token source (zero secret bytes)")
    .action(async () => {
      const g = program.opts<{
        hub?: string;
        profile?: string;
        token?: string;
        timeoutMs?: string;
        json: boolean;
      }>();
      const resolved = resolveCliTokenWithSource(g.token, g.profile);
      const hubUrl = g.hub?.trim() || defaultHubUrl(g.profile);
      const timeoutMs =
        g.timeoutMs !== undefined
          ? parseBoundedIntOption(g.timeoutMs, "--timeout-ms", 100, 600_000)
          : 30_000;

      let authenticated = false;
      let status: number | null = null;
      let error: string | undefined;

      try {
        const res = await fetch(`${hubUrl.replace(/\/+$/, "")}/api/v1/auth/status`, {
          method: "GET",
          signal: AbortSignal.timeout(timeoutMs),
          headers: resolved.token
            ? { authorization: `Bearer ${resolved.token}` }
            : undefined,
        });
        status = res.status;
        if (res.ok) {
          const body = (await res.json().catch(() => ({}))) as { authenticated?: boolean };
          authenticated = body.authenticated === true;
        } else {
          authenticated = false;
          error = res.status === 401 ? "UNAUTHORIZED" : `HTTP_${res.status}`;
        }
      } catch (err) {
        authenticated = false;
        error = err instanceof Error ? err.message : String(err);
      }

      // Strictly emit metadata ONLY — NEVER include resolved.token or any substring/hash of it!
      const report = {
        authenticated,
        hubUrl,
        profile: resolved.profile ?? null,
        tokenSource: resolved.source,
        ...(status !== null ? { status } : {}),
        ...(error ? { error } : {}),
      };

      printOut(report, g.json);
      if (!authenticated) {
        process.exitCode = 1;
      }
    });

  // 3. `nous profile use [name]` (attaches to existing `profile` command)
  const profileCmd: Command | undefined = program.commands.find((c) => c.name() === "profile");
  if (profileCmd) {
    profileCmd
      .command("use [name]")
      .description("Set, show, or clear the active default profile pointer (<profilesRoot>/current-profile)")
      .option("--profiles-root <dir>", "Base directory for isolated profiles", defaultProfilesBaseDir())
      .option("--clear", "Clear the active default profile pointer", false)
      .action((name: string | undefined, opts) => {
        const g = program.opts<{ json: boolean }>();
        const profilesRoot = String(opts.profilesRoot || defaultProfilesBaseDir());

        if (opts.clear) {
          const cleared = clearCurrentProfileName(profilesRoot);
          printOut(
            { ok: true, currentProfile: null, cleared, profilesRoot },
            g.json,
          );
          return;
        }

        if (!name || !name.trim()) {
          const currentProfile = readCurrentProfileName(profilesRoot);
          printOut(
            { ok: true, currentProfile, profilesRoot },
            g.json,
          );
          return;
        }

        const trimmed = name.trim();
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(trimmed) || trimmed.includes("..")) {
          throw new Error(
            `Invalid profile name "${trimmed}": must start with alphanumeric and contain only letters, digits, '.', '_', or '-'.`,
          );
        }

        const cfgPath = profileConfigPath(trimmed, profilesRoot);
        if (!existsSync(cfgPath)) {
          throw new Error(
            `Profile "${trimmed}" does not exist under ${profilesRoot}. Run \`nous profile init --profile ${trimmed}\` first.`,
          );
        }

        const pointerPath = writeCurrentProfileName(trimmed, profilesRoot);
        printOut(
          {
            ok: true,
            currentProfile: trimmed,
            profilesRoot,
            pointerPath,
          },
          g.json,
        );
      });
  }
}
