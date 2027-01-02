import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  canonicalizePluginPermissionsPayload,
  PluginActionInvokeRequestSchema,
  PluginActionInvokeResponseSchema,
  PluginManifestSchema,
  validatePluginRelativePath,
  type PluginManifestInput,
} from "./plugin.js";
import {
  assertProfilesPhysicallyIsolated,
  buildDefaultProfileConfig,
  NousProfilePathsSchema,
} from "./profile.js";

function makeBaseManifest(overrides: Partial<PluginManifestInput> = {}): PluginManifestInput {
  return {
    schemaVersion: 1,
    id: "sample-monitor",
    name: "Sample Monitor",
    version: "1.0.0",
    description: "Generic sample plugin manifest",
    icon: "activity",
    surfaces: [
      {
        id: "overview",
        title: "Overview",
        slot: "workstreams.tab",
        entry: "ui/index.html",
        defaultOrder: 10,
        allowSetAsSlotDefault: true,
        mobileMode: "webview",
      },
    ],
    dataSources: [
      {
        id: "ws-feed",
        kind: "nous_query",
        query: "workstreams.active_with_sessions",
        refreshIntervalSec: 30,
        staleTtlSec: 60,
      },
      {
        id: "remote-status",
        kind: "command",
        target: { scope: "node", nodeId: "node-alpha" },
        command: "git",
        args: ["status", "--short"],
        timeoutMs: 5_000,
      },
      {
        id: "api-metrics",
        kind: "http_json",
        target: { scope: "hub" },
        url: "https://api.example.com/v1/metrics",
        method: "GET",
        headers: { "X-Alpha": "1", "X-Beta": "2" },
        auth: { type: "bearer_env", envKey: "SAMPLE_API_TOKEN" },
      },
      {
        id: "local-collector",
        kind: "collector",
        target: { scope: "hub" },
        runtime: "node",
        script: "collectors/sample.mjs",
      },
    ],
    actions: [
      {
        id: "sync-now",
        label: "Sync Now",
        level: "L1",
        kind: "command",
        target: { scope: "hub" },
        command: "git",
        args: ["fetch"],
      },
    ],
    permissions: {
      hostActions: ["open_session"],
      execNodes: ["node-alpha"],
      execCommands: ["git", "node"],
      httpDomains: ["api.example.com"],
      externalLinkDomains: ["docs.example.com"],
    },
    ...overrides,
  };
}

describe("Plugin System Layer 0 Protocol & Profile Isolation", () => {
  it("validates a complete PluginManifest across all dataSource and action kinds", () => {
    const parsed = PluginManifestSchema.parse(makeBaseManifest());
    expect(parsed.id).toBe("sample-monitor");
    expect(parsed.surfaces).toHaveLength(1);
    expect(parsed.dataSources).toHaveLength(4);
    expect(parsed.actions).toHaveLength(1);
    expect(parsed.permissions.httpDomains).toEqual(["api.example.com"]);
  });

  it("rejects invalid relative paths (traversal, absolute, drive letters, backslashes, control chars)", () => {
    const invalidPaths = [
      "",
      "   ",
      " ui/index.html",
      "ui/index.html ",
      "/etc/passwd",
      "~/secret.html",
      "../escape.html",
      "ui/../../escape.html",
      "./index.html",
      "ui/./index.html",
      "ui\\index.html",
      "C:/windows/system32/cmd.exe",
      "ui//index.html",
      "ui/",
      "ui/\u0000index.html",
      `${"a".repeat(260)}.html`,
    ];
    for (const bad of invalidPaths) {
      expect(validatePluginRelativePath(bad).ok, `expected "${bad}" to be rejected`).toBe(false);
    }

    expect(validatePluginRelativePath("ui/index.html")).toEqual({
      ok: true,
      normalized: "ui/index.html",
    });
    expect(validatePluginRelativePath("collectors/v1/fetch-metrics.mjs")).toEqual({
      ok: true,
      normalized: "collectors/v1/fetch-metrics.mjs",
    });
  });

  it("rejects invalid IDs, duplicate surface/source/action IDs, missing nodeId, and incomplete auth specs", () => {
    expect(PluginManifestSchema.safeParse(makeBaseManifest({ id: "Bad_Upper" })).success).toBe(
      false,
    );
    expect(PluginManifestSchema.safeParse(makeBaseManifest({ id: "../evil" })).success).toBe(false);

    // Duplicate surface IDs
    expect(
      PluginManifestSchema.safeParse(
        makeBaseManifest({
          surfaces: [
            { id: "dup", title: "A", slot: "home.widget", entry: "ui/a.html" },
            { id: "dup", title: "B", slot: "sidebar.nav", entry: "ui/b.html" },
          ],
        }),
      ).success,
    ).toBe(false);

    // Duplicate dataSource IDs
    expect(
      PluginManifestSchema.safeParse(
        makeBaseManifest({
          dataSources: [
            { id: "dup", kind: "nous_query", query: "bots.summary" },
            { id: "dup", kind: "nous_query", query: "nodes.summary" },
          ],
        }),
      ).success,
    ).toBe(false);

    // target.scope === "node" without nodeId
    expect(
      PluginManifestSchema.safeParse(
        makeBaseManifest({
          dataSources: [
            {
              id: "missing-node",
              kind: "command",
              target: { scope: "node" },
              command: "git",
            },
          ],
        }),
      ).success,
    ).toBe(false);

    // header_env missing headerName
    expect(
      PluginManifestSchema.safeParse(
        makeBaseManifest({
          dataSources: [
            {
              id: "bad-auth",
              kind: "http_json",
              target: { scope: "hub" },
              url: "https://api.example.com/data",
              auth: { type: "header_env", envKey: "MY_TOKEN" },
            },
          ],
        }),
      ).success,
    ).toBe(false);
  });

  it("canonicalizes permissions payload deterministically: ignores UI/display edits and catches executable/permission edits", () => {
    const m1 = PluginManifestSchema.parse(makeBaseManifest());
    const c1 = canonicalizePluginPermissionsPayload(m1);

    // Reorder arrays, keys, change UI surfaces/title/version/refresh intervals/action label -> IDENTICAL canonical payload
    const mUiOnly = PluginManifestSchema.parse(
      makeBaseManifest({
        name: "Renamed Monitor",
        version: "2.3.4",
        description: "Updated UI description",
        surfaces: [
          {
            id: "overview-v2",
            title: "New Dashboard",
            slot: "home.widget",
            entry: "ui/new.html",
          },
        ],
        dataSources: [
          {
            id: "local-collector",
            kind: "collector",
            target: { scope: "hub" },
            runtime: "node",
            script: "collectors/sample.mjs",
            refreshIntervalSec: 120,
          },
          {
            id: "api-metrics",
            kind: "http_json",
            target: { scope: "hub" },
            url: "https://api.example.com/v1/metrics",
            method: "GET",
            headers: { "X-Beta": "2", "X-Alpha": "1" },
            auth: { type: "bearer_env", envKey: "SAMPLE_API_TOKEN" },
            staleTtlSec: 300,
          },
          {
            id: "remote-status",
            kind: "command",
            target: { scope: "node", nodeId: "node-alpha" },
            command: "git",
            args: ["status", "--short"],
            timeoutMs: 5_000,
          },
          {
            id: "ws-feed",
            kind: "nous_query",
            query: "workstreams.active_with_sessions",
            refreshIntervalSec: 90,
            staleTtlSec: 180,
          },
        ],
        actions: [
          {
            id: "sync-now",
            label: "Trigger Sync (New Label)",
            confirmPrompt: "Proceed?",
            level: "L1",
            kind: "command",
            target: { scope: "hub" },
            command: "git",
            args: ["fetch"],
          },
        ],
        permissions: {
          hostActions: ["open_session", "open_session"],
          execNodes: ["node-alpha"],
          execCommands: ["node", "git"],
          httpDomains: ["API.EXAMPLE.COM"],
          externalLinkDomains: ["DOCS.EXAMPLE.COM"],
        },
      }),
    );
    expect(canonicalizePluginPermissionsPayload(mUiOnly)).toBe(c1);

    // Expanding permissions or changing command args MUST change canonical payload
    const mExpandedPerm = PluginManifestSchema.parse(
      makeBaseManifest({
        permissions: {
          hostActions: ["open_session"],
          execNodes: ["node-alpha", "node-beta"],
          execCommands: ["git", "node"],
          httpDomains: ["api.example.com"],
          externalLinkDomains: ["docs.example.com"],
        },
      }),
    );
    expect(canonicalizePluginPermissionsPayload(mExpandedPerm)).not.toBe(c1);

    const mChangedCmd = PluginManifestSchema.parse(
      makeBaseManifest({
        dataSources: [
          ...(makeBaseManifest().dataSources ?? []).filter((d) => d.id !== "remote-status"),
          {
            id: "remote-status",
            kind: "command",
            target: { scope: "node", nodeId: "node-alpha" },
            command: "git",
            args: ["log", "-n", "1"],
            timeoutMs: 5_000,
          },
        ],
      }),
    );
    expect(canonicalizePluginPermissionsPayload(mChangedCmd)).not.toBe(c1);
  });

  it("derives default paths.pluginsDir for legacy configs and enforces physical isolation across profiles", () => {
    const legacyPaths = NousProfilePathsSchema.parse({
      rootDir: "/tmp/nous-legacy-root",
      dbPath: "/tmp/nous-legacy-root/hub.sqlite",
      artifactDir: "/tmp/nous-legacy-root/artifacts",
      knowledgeDir: "/tmp/nous-legacy-root/knowledge",
      keysDir: "/tmp/nous-legacy-root/keys",
      browserProfilesDir: "/tmp/nous-legacy-root/browser-profiles",
      credentialsFile: "/tmp/nous-legacy-root/secrets/credentials.env",
      logsDir: "/tmp/nous-legacy-root/logs",
    });
    expect(legacyPaths.pluginsDir).toBe(join("/tmp/nous-legacy-root", "plugins"));

    const rootBase = "/tmp/nous-plugin-iso-test";
    const work = buildDefaultProfileConfig("work", { baseDir: rootBase });
    const home = buildDefaultProfileConfig("home", { baseDir: rootBase });
    expect(work.paths.pluginsDir).toBe(join(work.paths.rootDir, "plugins"));
    expect(home.paths.pluginsDir).toBe(join(home.paths.rootDir, "plugins"));
    expect(assertProfilesPhysicallyIsolated([work, home])).toEqual({
      isolated: true,
      violations: [],
    });

    // Shared pluginsDir across profiles must be rejected
    const collidingHome = {
      ...home,
      paths: {
        ...home.paths,
        pluginsDir: work.paths.pluginsDir,
      },
    };
    const report = assertProfilesPhysicallyIsolated([work, collidingHome]);
    expect(report.isolated).toBe(false);
    expect(report.violations.some((v) => v.includes("pluginsDir"))).toBe(true);
  });

  it("validates PluginActionInvokeRequestSchema and PluginActionInvokeResponseSchema for L1 and L2", () => {
    expect(PluginActionInvokeRequestSchema.parse({})).toEqual({});
    expect(
      PluginActionInvokeRequestSchema.parse({
        args: { branch: "main", target: "staging" },
        approvalId: "plg_appr_123456",
      }),
    ).toEqual({
      args: { branch: "main", target: "staging" },
      approvalId: "plg_appr_123456",
    });
    expect(PluginActionInvokeRequestSchema.safeParse({ args: { n: 123 } }).success).toBe(false);
    expect(PluginActionInvokeRequestSchema.safeParse({ approvalId: "   " }).success).toBe(false);

    const l1Ok = PluginActionInvokeResponseSchema.parse({
      ok: true,
      status: "ok",
      pluginId: "sample-monitor",
      actionId: "sync-now",
      level: "L1",
      payload: { synced: true },
      durationMs: 42,
      error: null,
    });
    expect(l1Ok.level).toBe("L1");
    expect(l1Ok.status).toBe("ok");

    const l2Pending = PluginActionInvokeResponseSchema.parse({
      ok: false,
      status: "pending_approval",
      pluginId: "sample-monitor",
      actionId: "deploy-prod",
      level: "L2",
      approvalId: "plg_appr_abc123",
      confirmPrompt: "Confirm production deployment?",
    });
    expect(l2Pending.status).toBe("pending_approval");
    expect(l2Pending.approvalId).toBe("plg_appr_abc123");
  });
});
