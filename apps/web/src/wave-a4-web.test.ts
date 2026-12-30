import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type {
  DurableEventRecord,
  SessionSummary,
  SessionWorkspaceSummary,
  UploadedArtifactRef,
} from "./lib/api.js";
import { buildConversationTimeline } from "./lib/chat-stream.js";
import {
  appendDownloadQueryParam,
  ArtifactGallery,
  formatArtifactByteSize,
  INITIAL_LIGHTBOX_STATE,
  isImageArtifact,
  isVideoArtifact,
  lightboxReducer,
  partitionArtifacts,
  resolveArtifactDownloadUrl,
} from "./components/conversation/ArtifactGallery.js";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import { ConversationTurnBlock } from "./components/conversation/TurnBlock.js";
import {
  buildBaseRefOptions,
  InspectorDiffPane,
  resolveActiveDiffWorkspace,
  resolveEffectiveBaseRefForWorkspace,
  workspaceSelectionKey,
} from "./components/inspector/InspectorDiffPane.js";

const SAMPLE_SESSION: SessionSummary = {
  id: "sess_a4_1",
  botId: "bot_1",
  nodeId: "node_1",
  title: "Wave A4 Session",
  projectId: "proj_1",
  worktreeId: "wt_1",
  worktreePath: "/workspaces/wt/hotfix",
  branchName: "hotfix/stale-branch",
  provider: "codex-acp",
  model: "gpt-5.4",
  effort: "medium",
  generation: 1,
  status: "idle",
  turnCount: 1,
  stepCount: 2,
  totalInputTokens: 1000,
  totalCachedTokens: 200,
  totalOutputTokens: 300,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_001_000,
};

describe("@nous/web Wave A4: ArtifactGallery Lightbox & InspectorDiffPane Multi-Repo Switcher", () => {
  it("classifies image vs file artifacts (keeping SVG as file), resolves URLs, and runs Lightbox state transitions", () => {
    const imgPng: UploadedArtifactRef = {
      artifactId: "art_png",
      mime: "image/png",
      byteSize: 2048,
      sha256: "a".repeat(64),
      filename: "screen.png",
      downloadUrl: "/api/v1/artifacts/art_png?token=sig1",
    };
    const imgOctetJpg: UploadedArtifactRef = {
      artifactId: "art_jpg",
      mime: "application/octet-stream",
      byteSize: 1_500_000,
      sha256: "b".repeat(64),
      filename: "photo.JPEG",
      downloadUrl: "http://127.0.0.1:8787/api/v1/artifacts/art_jpg?token=sig2",
    };
    const svgFile: UploadedArtifactRef = {
      artifactId: "art_svg",
      mime: "image/svg+xml",
      byteSize: 512,
      sha256: "c".repeat(64),
      filename: "diagram.svg",
      downloadUrl: "/api/v1/artifacts/art_svg?token=sig3",
    };
    const pdfFile: UploadedArtifactRef = {
      artifactId: "art_pdf",
      mime: "application/pdf",
      byteSize: 4096,
      sha256: "d".repeat(64),
      filename: "spec.pdf",
      downloadUrl: "/api/v1/artifacts/art_pdf?token=sig4",
    };
    const movVideo: UploadedArtifactRef = {
      artifactId: "art_mov",
      mime: "video/quicktime",
      byteSize: 7_600_000,
      sha256: "e".repeat(64),
      filename: "screen-cast.mov",
      downloadUrl: "/api/v1/artifacts/art_mov?token=sig5",
    };
    const octetMp4Video: UploadedArtifactRef = {
      artifactId: "art_mp4",
      mime: "application/octet-stream",
      byteSize: 2_400_000,
      sha256: "f".repeat(64),
      filename: "clip.MP4",
      downloadUrl: "/api/v1/artifacts/art_mp4?token=sig6",
    };

    expect(isImageArtifact(imgPng)).toBe(true);
    expect(isImageArtifact(imgOctetJpg)).toBe(true);
    expect(isImageArtifact(svgFile)).toBe(false);
    expect(isImageArtifact(pdfFile)).toBe(false);
    expect(isImageArtifact(movVideo)).toBe(false);
    expect(isVideoArtifact(movVideo)).toBe(true);
    expect(isVideoArtifact(octetMp4Video)).toBe(true);
    expect(isVideoArtifact(svgFile)).toBe(false);
    expect(isVideoArtifact(imgPng)).toBe(false);

    const partitioned = partitionArtifacts([imgPng, movVideo, svgFile, imgOctetJpg, octetMp4Video, pdfFile]);
    expect(partitioned.images.map((i) => i.artifactId)).toEqual(["art_png", "art_jpg"]);
    expect(partitioned.videos.map((v) => v.artifactId)).toEqual(["art_mov", "art_mp4"]);
    expect(partitioned.files.map((f) => f.artifactId)).toEqual(["art_svg", "art_pdf"]);
    expect(appendDownloadQueryParam("http://127.0.0.1:8787/api/v1/artifacts/art_mov?token=sig5", "screen-cast.mov")).toBe(
      "http://127.0.0.1:8787/api/v1/artifacts/art_mov?token=sig5&download=1&filename=screen-cast.mov",
    );

    expect(resolveArtifactDownloadUrl(imgPng, "http://127.0.0.1:8787/")).toBe(
      "http://127.0.0.1:8787/api/v1/artifacts/art_png?token=sig1",
    );
    expect(resolveArtifactDownloadUrl(imgOctetJpg, "http://other:9999")).toBe(
      "http://127.0.0.1:8787/api/v1/artifacts/art_jpg?token=sig2",
    );
    expect(formatArtifactByteSize(2048)).toBe("2.0 KB");
    expect(formatArtifactByteSize(1_572_864)).toBe("1.5 MB");

    // Lightbox state machine: open -> zoom -> next/prev wrap-around -> close
    let state = lightboxReducer(INITIAL_LIGHTBOX_STATE, { type: "open", index: 0, total: 3 });
    expect(state).toEqual({ openIndex: 0, zoom: 1 });
    state = lightboxReducer(state, { type: "zoomIn" });
    expect(state.zoom).toBe(1.5);
    state = lightboxReducer(state, { type: "toggleZoom" });
    expect(state.zoom).toBe(1);
    state = lightboxReducer(state, { type: "toggleZoom" });
    expect(state.zoom).toBe(2);
    state = lightboxReducer(state, { type: "prev", total: 3 });
    expect(state).toEqual({ openIndex: 2, zoom: 1 });
    state = lightboxReducer(state, { type: "next", total: 3 });
    expect(state).toEqual({ openIndex: 0, zoom: 1 });
    state = lightboxReducer(state, { type: "close" });
    expect(state).toEqual(INITIAL_LIGHTBOX_STATE);
  });

  it("renders inline lazy thumbnails, broken-URL fallback, clickable file chips, and user+assistant bubble galleries", () => {
    const userImg: UploadedArtifactRef = {
      artifactId: "art_u1",
      mime: "image/png",
      byteSize: 4096,
      sha256: "1".repeat(64),
      filename: "bug.png",
      downloadUrl: "http://127.0.0.1:8787/api/v1/artifacts/art_u1?token=fresh_u1",
    };
    const brokenImg: UploadedArtifactRef = {
      artifactId: "art_u2",
      mime: "image/webp",
      byteSize: 1024,
      sha256: "2".repeat(64),
      filename: "missing.webp",
    };
    const logFile: UploadedArtifactRef = {
      artifactId: "art_f1",
      mime: "text/plain",
      byteSize: 2048,
      sha256: "3".repeat(64),
      filename: "trace.log",
      downloadUrl: "http://127.0.0.1:8787/api/v1/artifacts/art_f1?token=fresh_f1",
    };
    const assistantImg: UploadedArtifactRef = {
      artifactId: "art_a1",
      mime: "image/jpeg",
      byteSize: 8192,
      sha256: "4".repeat(64),
      filename: "annotated.jpg",
      downloadUrl: "http://127.0.0.1:8787/api/v1/artifacts/art_a1?token=fresh_a1",
    };

    const videoArt: UploadedArtifactRef = {
      artifactId: "art_v1",
      mime: "video/quicktime",
      byteSize: 5_242_880,
      sha256: "5".repeat(64),
      filename: "bug-repro.mov",
      downloadUrl: "http://127.0.0.1:8787/api/v1/artifacts/art_v1?token=fresh_v1",
    };
    const brokenVideoArt: UploadedArtifactRef = {
      artifactId: "art_v2",
      mime: "video/mp4",
      byteSize: 1_048_576,
      sha256: "6".repeat(64),
      filename: "missing.mp4",
    };

    const galleryHtml = renderToStaticMarkup(
      createElement(ArtifactGallery, {
        artifacts: [userImg, brokenImg, videoArt, brokenVideoArt, logFile],
        hubUrl: "http://127.0.0.1:8787",
        align: "end",
      }),
    );
    expect(galleryHtml).toContain('data-testid="artifact-image-thumb"');
    expect(galleryHtml).toContain('loading="lazy"');
    expect(galleryHtml).toContain("token=fresh_u1");
    expect(galleryHtml).toContain('data-testid="artifact-image-fallback"');
    expect(galleryHtml).toContain("missing.webp");
    expect(galleryHtml).toContain('data-testid="artifact-video-card"');
    expect(galleryHtml).toContain("<video ");
    expect(galleryHtml).toContain('preload="metadata"');
    expect(galleryHtml).toContain("playsInline");
    expect(galleryHtml).toContain("bug-repro.mov");
    expect(galleryHtml).toContain("download=1");
    expect(galleryHtml).toContain('data-testid="artifact-video-fallback"');
    expect(galleryHtml).toContain("missing.mp4");
    expect(galleryHtml).toContain('data-testid="artifact-file-chip"');
    expect(galleryHtml).toContain("trace.log");
    expect(galleryHtml).toContain("download=");

    // Timeline preserves user_msg & assistant_final artifacts and TurnBlock renders both galleries
    const events: DurableEventRecord[] = [
      {
        seq: 1,
        eventId: "ev_1",
        sessionId: SAMPLE_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "user_msg",
        payload: {
          text: "Check screenshot",
          permissionLevel: "L1",
          artifacts: [userImg, logFile],
        },
        createdAt: 1_700_000_000_100,
      },
      {
        seq: 2,
        eventId: "ev_2",
        sessionId: SAMPLE_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "assistant_final",
        payload: {
          finalText: "Annotated screenshot attached.",
          artifacts: [assistantImg],
        },
        createdAt: 1_700_000_000_900,
      },
    ];
    const turns = buildConversationTimeline(events);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.assistantFinal?.artifacts).toHaveLength(1);

    const turnHtml = renderToStaticMarkup(
      createElement(ConversationTurnBlock, {
        turn: turns[0]!,
        turnEvents: events,
        segmentSessionId: SAMPLE_SESSION.id,
        readOnly: false,
        isCurrentSegment: true,
        hubUrl: "http://127.0.0.1:8787",
        theme: "light",
        session: SAMPLE_SESSION,
        bot: null,
        bots: [],
        botById: new Map(),
        nodeById: new Map(),
        childSessionById: new Map(),
        activeStreamSessionId: SAMPLE_SESSION.id,
        flashedTurn: null,
        editingTurn: null,
        setEditingTurn: () => {},
        liveAttachesToLastTurn: false,
        lastTurnIndex: 1,
        latestFinalTurnIndex: 1,
        isRunning: false,
        sending: false,
        rollingBackTurn: null,
        runningElapsedMs: 0,
        liveText: "",
        liveThinking: "",
        copiedKey: null,
        cancellingTakeoverId: null,
        busyDecisionId: null,
        liveTakeoverStatusById: new Map(),
        liveDecisionById: new Map(),
        resolveBotIdForChildReport: () => undefined,
        onOpenInspector: () => {},
        onOpenFile: () => {},
        onCopyText: async () => {},
        onQuickReply: async () => {},
        onResolveApproval: async () => {},
        onCancelTakeover: async () => {},
        onAnswerDecision: async () => {},
        onDismissDecision: async () => {},
        onInlineRollback: async () => {},
        onRollbackAndResend: async () => {},
      }),
    );
    expect(turnHtml).toContain("token=fresh_u1");
    expect(turnHtml).toContain("token=fresh_a1");
    expect(turnHtml).toContain("trace.log");
  });

  it("resolves multi-repo workspaces, defaults Compare Base Ref to worktree.baseRef, and renders InspectorDiffPane workspace bar", () => {
    const wsHotfix: SessionWorkspaceSummary = {
      sessionId: SAMPLE_SESSION.id,
      origin: "session",
      nodeId: "node_1",
      repoPath: "/workspaces/core",
      repoName: "core",
      worktreePath: "/workspaces/wt/hotfix",
      projectId: "proj_1",
      worktreeId: "wt_1",
      branchName: "hotfix/stale",
      baseRef: "origin/release/v22.3.0",
      isPrimary: true,
      source: "mcp_worktree_create",
      firstSeenAt: 1_700_000_000_000,
      lastSeenAt: 1_700_000_001_000,
      currentBranch: "hotfix/live-branch",
      ahead: 2,
      behind: 1,
      dirtyCount: 3,
      availableBaseRefs: ["origin/release/v22.3.0", "HEAD", "main", "dev"],
    };
    const wsChild: SessionWorkspaceSummary = {
      sessionId: "sess_child_1",
      origin: "child",
      nodeId: "node_2",
      repoPath: "/workspaces/api",
      repoName: "api",
      worktreePath: "/workspaces/wt/api-feat",
      projectId: "proj_2",
      worktreeId: "wt_2",
      branchName: "feat/api",
      baseRef: "develop",
      isPrimary: false,
      source: "session_init",
      firstSeenAt: 1_700_000_000_000,
      lastSeenAt: 1_700_000_002_000,
      currentBranch: "feat/api",
      ahead: 1,
      behind: 0,
      dirtyCount: 0,
      availableBaseRefs: ["develop", "HEAD", "main"],
    };

    // 1. Default selection picks primary session workspace and uses worktree.baseRef (NOT project.defaultBranch)
    const active1 = resolveActiveDiffWorkspace({
      workspaces: [wsHotfix, wsChild],
      selectedKey: null,
      initialWorktreePath: null,
      effectiveNodeId: "node_1",
      effectiveWorktreePath: "/workspaces/wt/hotfix",
      effectiveBaseRef: "main",
      session: SAMPLE_SESSION,
    });
    expect(active1?.worktreePath).toBe("/workspaces/wt/hotfix");
    const base1 = resolveEffectiveBaseRefForWorkspace({
      workspace: active1,
      baseRefOverrides: {},
      fallbackBaseRef: "main",
    });
    expect(base1).toBe("origin/release/v22.3.0");

    // 2. Switching to child workspace selects its own baseRef independently of Repo 1 override
    const key1 = workspaceSelectionKey("node_1", "/workspaces/wt/hotfix");
    const key2 = workspaceSelectionKey("node_2", "/workspaces/wt/api-feat");
    const active2 = resolveActiveDiffWorkspace({
      workspaces: [wsHotfix, wsChild],
      selectedKey: key2,
      initialWorktreePath: null,
      effectiveNodeId: "node_1",
      effectiveWorktreePath: "/workspaces/wt/hotfix",
      effectiveBaseRef: "main",
      session: SAMPLE_SESSION,
    });
    expect(active2?.repoName).toBe("api");
    expect(
      resolveEffectiveBaseRefForWorkspace({
        workspace: active2,
        baseRefOverrides: { [key1]: "HEAD" },
        fallbackBaseRef: "main",
      }),
    ).toBe("develop");
    expect(
      resolveEffectiveBaseRefForWorkspace({
        workspace: active1,
        baseRefOverrides: { [key1]: "HEAD" },
        fallbackBaseRef: "main",
      }),
    ).toBe("HEAD");

    const options = buildBaseRefOptions({
      workspace: wsHotfix,
      fallbackBaseRef: "main",
      activeBaseRef: "origin/release/v22.3.0",
    });
    expect(options.map((o) => o.value)).toEqual(["origin/release/v22.3.0", "HEAD", "main", "dev"]);
    expect(options[0]?.label).toBe("origin/release/v22.3.0 (默认)");

    // 3. Render InspectorDiffPane for unbound session -> shows "绑定工作区" action in top bar
    const unboundHtml = renderToStaticMarkup(
      createElement(InspectorDiffPane, {
        active: true,
        hubUrl: "http://127.0.0.1:8787",
        theme: "light",
        session: { ...SAMPLE_SESSION, worktreePath: null, worktreeId: null, projectId: null, branchName: null },
        effectiveNodeId: "node_1",
        effectiveWorktreePath: null,
        effectiveBaseRef: "HEAD",
        sessionCheckpointTick: 0,
        onRefresh: () => {},
      }),
    );
    expect(unboundHtml).toContain('data-testid="inspector-diff-workspace-bar"');
    expect(unboundHtml).toContain('data-testid="diff-bind-workspace-btn"');
    expect(unboundHtml).toContain("绑定工作区");

    // 4. Render InspectorDiffPane for bound session -> shows Switcher, Live Branch Pill, Base Ref Selector
    const boundHtml = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(InspectorDiffPane, {
          active: true,
          hubUrl: "http://127.0.0.1:8787",
          theme: "light",
          session: SAMPLE_SESSION,
          effectiveNodeId: "node_1",
          effectiveWorktreePath: "/workspaces/wt/hotfix",
          effectiveBaseRef: "origin/release/v22.3.0",
          sessionCheckpointTick: 0,
          onRefresh: () => {},
        }),
      ),
    );
    expect(boundHtml).toContain('data-testid="diff-workspace-switcher"');
    expect(boundHtml).toContain('data-testid="diff-live-branch-pill"');
    expect(boundHtml).toContain("origin/release/v22.3.0");
    // Compare base-ref selector lives cleanly inside the unified [Repo · Branch ▾] popover
    const diffPaneSrc = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "components", "inspector", "InspectorDiffPane.tsx"),
      "utf8",
    );
    expect(diffPaneSrc).toContain('data-testid="diff-base-ref-selector"');
  });
});
