import { describe, expect, it } from "vitest";
import {
  evaluateDraftQualityGate,
  expandQueryWithAliases,
  extractCanonicalEntities,
  extractQueryTokens,
  normalizeReflectionInvariantMarkdown,
  parseAndValidateInvariants,
  searchKnowledgeIndex,
} from "./index.js";

describe("Knowledge & Memory OS v2 — Post-Launch Polish (@nous/knowledge)", () => {
  describe("Fix 1: normalizeReflectionInvariantMarkdown & Gate 1 safety", () => {
    it("normalizes informal bullet markdown into canonical invariant format and passes Gate 1", () => {
      const normalized = normalizeReflectionInvariantMarkdown(
        "- my-topic: always use HTTP API",
        "Prefer HTTP API over scraping",
        "2026-12-30",
      );

      expect(normalized).toBe(
        "- [inv-prefer-http-api-over-scraping] (verified_at: 2026-12-30) my-topic: always use HTTP API\n",
      );
      const parsed = parseAndValidateInvariants(normalized);
      expect(parsed.entries).toHaveLength(1);
      expect(parsed.entries[0]!.id).toBe("inv-prefer-http-api-over-scraping");
      expect(parsed.entries[0]!.verifiedAt).toBe("2026-12-30");

      const report = evaluateDraftQualityGate({
        kind: "invariant",
        title: "Prefer HTTP API over scraping",
        contentMd: normalized,
        criticScores: { generalizability: 5, actionability: 5, nonRedundancy: 4 },
      });
      expect(report.passed).toBe(true);
      expect(report.rejectionReasons).toEqual([]);
    });

    it("preserves already-valid canonical invariants unchanged", () => {
      const valid =
        "- [inv-keep-tests-green] (verified_at: 2026-12-25) Always run vitest before pushing.\n";
      expect(normalizeReflectionInvariantMarkdown(valid, "Different Title", "2026-12-30")).toBe(
        valid,
      );
    });

    it("derives deterministic ASCII kebab-case inv-<slug> <= 40 chars even for CJK or very long titles", () => {
      const cjkNorm = normalizeReflectionInvariantMarkdown(
        "## 规则\n- 始终通过官方接口查询数据",
        "永远不要绕过接口",
        "2026-12-30",
      );
      const parsedCjk = parseAndValidateInvariants(cjkNorm);
      expect(parsedCjk.entries).toHaveLength(1);
      expect(parsedCjk.entries[0]!.id).toMatch(/^inv-[a-z0-9-]{1,36}$/);
      expect(parsedCjk.entries[0]!.id.length).toBeLessThanOrEqual(40);

      const longTitle = "Always verify every single migration idempotency constraint across all sqlite schemas";
      const longNorm = normalizeReflectionInvariantMarkdown(
        "- verify migration idempotency",
        longTitle,
        "2026-12-30",
      );
      const parsedLong = parseAndValidateInvariants(longNorm);
      expect(parsedLong.entries[0]!.id.length).toBeLessThanOrEqual(40);
      expect(parsedLong.entries[0]!.id).toMatch(/^inv-[a-z0-9][a-z0-9-]*$/);
    });

    it("NEVER weakens Gate 1: secrets, /home/<user>, /tmp/, and sess_* IDs are still hard-rejected", () => {
      const fakeToken = ["ghp", "1234567890abcdef1234567890abcdef123456"].join("_");
      const badCases = [
        {
          label: "secret token",
          raw: `- auth: set token ${fakeToken} before calling endpoint`,
          expectedReason: "secret_guard",
        },
        {
          label: "hardcoded /home/<user> path",
          raw: "- build: always run /home/alice/repo/build.sh first",
          expectedReason: "hygiene_hardcoded_user_path",
        },
        {
          label: "hardcoded /tmp/ path",
          raw: "- cache: write temp artifacts into /tmp/build-cache.json",
          expectedReason: "hygiene_hardcoded_tmp_path",
        },
        {
          label: "ephemeral sess_* ID",
          raw: "- debug: replay logs from sess_deadbeef12 before fixing",
          expectedReason: "hygiene_session_id",
        },
        {
          label: "secret beyond 320 chars cannot be truncated away",
          raw: `- note: ${"a".repeat(340)} token=${fakeToken}`,
          expectedReason: "secret_guard",
        },
        {
          label: "/home/<user> path beyond 320 chars cannot be truncated away",
          raw: `- note: ${"b".repeat(340)} path=/home/bob/secrets`,
          expectedReason: "hygiene_hardcoded_user_path",
        },
      ];

      for (const tc of badCases) {
        const normalized = normalizeReflectionInvariantMarkdown(tc.raw, tc.label, "2026-12-30");
        const report = evaluateDraftQualityGate({
          kind: "invariant",
          title: tc.label,
          contentMd: normalized,
        });
        expect(report.passed, tc.label).toBe(false);
        expect(report.rejectionReasons.join(" "), tc.label).toContain(tc.expectedReason);
      }
    });
  });

  describe("Fix 3: Boolean operator stripping & connector stopword filtering", () => {
    it("strips OR/AND/NOT and pipe operators and ignores 2-letter stopwords on multi-token queries", () => {
      const q1 = extractQueryTokens("12345 OR 67890 OR Reminder");
      expect(q1.tokens).toEqual(["12345", "67890", "reminder"]);
      expect(q1.tokens).not.toContain("or");

      const q2 = extractQueryTokens("auth AND login NOT oauth | sso");
      expect(q2.tokens).toEqual(["auth", "login", "oauth", "sso"]);

      const q3 = extractQueryTokens("deploy to prod in aws on monday");
      expect(q3.tokens).toEqual(["deploy", "prod", "aws", "monday"]);

      // Single-token queries preserved cleanly
      expect(extractQueryTokens("in").tokens).toEqual(["in"]);
      expect(extractQueryTokens("or").tokens).toEqual(["or"]);
      expect(extractQueryTokens("pg").tokens).toEqual(["pg"]);

      // Pure uppercase operator alone returns empty
      expect(extractQueryTokens("OR").tokens).toEqual([]);
      expect(extractQueryTokens("OR AND NOT").tokens).toEqual([]);
    });

    it("prevents searchKnowledgeIndex, expandQueryWithAliases, and extractCanonicalEntities from matching unrelated docs on 'or'", () => {
      const docs = [
        {
          kind: "skill" as const,
          name: "generic-deploy",
          description: "Deploy services to staging or production clusters via CI or manual trigger.",
          body: "Choose staging or production environment in configuration.",
        },
        {
          kind: "memory" as const,
          name: "env/backup-window",
          description: "Run snapshots daily or weekly on primary or replica hosts.",
          body: "Keep backups in cold storage or S3.",
        },
        {
          kind: "memory" as const,
          name: "env/reminder-schedule",
          description: "Reminder notifications fire 15 minutes before standup.",
          body: "Reminder cron job pings the channel.",
        },
      ];

      const hitsWithReminder = searchKnowledgeIndex("12345 OR 67890 OR Reminder", docs);
      expect(hitsWithReminder.map((h) => h.name)).toEqual(["env/reminder-schedule"]);

      const hitsIdsOnly = searchKnowledgeIndex("12345 OR 67890", docs);
      expect(hitsIdsOnly).toEqual([]);

      const expanded = expandQueryWithAliases("12345 OR 67890 OR Reminder");
      expect(expanded.originalTokens).toEqual(["12345", "67890", "reminder"]);
      expect(expanded.expandedTokens).not.toContain("or");

      const entities = extractCanonicalEntities("12345 OR 67890 OR Reminder");
      expect(entities).not.toContain("or");
      expect(entities).toContain("reminder");
    });
  });
});
