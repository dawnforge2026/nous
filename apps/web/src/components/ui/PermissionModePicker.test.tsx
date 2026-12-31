import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  resolveSidechatEffectivePermissionMode,
  SESSION_PERMISSION_INHERIT_META,
  SESSION_PERMISSION_MODE_META,
  SESSION_PERMISSION_MODES,
  type SessionPermissionMode,
} from "../../lib/api.js";
import { resolveComposerEffortContext } from "../conversation/useSessionNativeCapabilities.js";
import {
  buildPermissionModePickerItems,
  PermissionModePicker,
} from "./PermissionModePicker.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_SRC = resolve(HERE, "../..");

describe("Shared PermissionModePicker & Effort-State Parity", () => {
  it("builds Main composer 4-mode items directly from canonical SESSION_PERMISSION_MODE_META", () => {
    const items = buildPermissionModePickerItems({
      value: "auto_edit",
      effectiveMode: "auto_edit",
      allowInherit: false,
      optionTestIdPrefix: "composer-permission-option",
    });

    expect(items).toHaveLength(4);
    expect(items.map((item) => item.key)).toEqual([...SESSION_PERMISSION_MODES]);
    expect(items.every((item) => !item.disabled && !item.exceedsParent && !item.isInherit)).toBe(
      true,
    );

    for (const item of items) {
      const mode = item.key as SessionPermissionMode;
      expect(item.title).toBe(SESSION_PERMISSION_MODE_META[mode].label);
      expect(item.description).toBe(SESSION_PERMISSION_MODE_META[mode].description);
      expect(item.testId).toBe(`composer-permission-option-${mode}`);
      expect(item.selected).toBe(mode === "auto_edit");
    }
  });

  it("builds SideChat Follow Parent item and enforces monotonic parent-cap disabling", () => {
    const inheritUnderAutoEdit = buildPermissionModePickerItems({
      value: null,
      effectiveMode: "auto_edit",
      allowInherit: true,
      parentEffectiveMode: "auto_edit",
      optionTestIdPrefix: "sidechat-permission-option",
    });

    expect(inheritUnderAutoEdit).toHaveLength(5);
    expect(inheritUnderAutoEdit[0]).toMatchObject({
      key: "inherit",
      value: null,
      testId: "sidechat-permission-option-inherit",
      title: `跟随主会话 · ${SESSION_PERMISSION_MODE_META.auto_edit.shortLabel}`,
      description: SESSION_PERMISSION_INHERIT_META.description,
      selected: true,
      disabled: false,
      exceedsParent: false,
      isInherit: true,
    });

    const byKey = new Map(inheritUnderAutoEdit.map((item) => [item.key, item]));
    expect(byKey.get("full_access")).toMatchObject({
      selected: false,
      exceedsParent: true,
      disabled: true,
    });
    expect(byKey.get("auto_edit")).toMatchObject({
      selected: false,
      exceedsParent: false,
      disabled: false,
    });
    expect(byKey.get("ask")).toMatchObject({
      selected: false,
      exceedsParent: false,
      disabled: false,
    });
    expect(byKey.get("read_only")).toMatchObject({
      selected: false,
      exceedsParent: false,
      disabled: false,
    });

    // When parent is read_only, all write-capable modes exceed parent cap
    const explicitUnderReadOnly = buildPermissionModePickerItems({
      value: "read_only",
      effectiveMode: "read_only",
      allowInherit: true,
      parentEffectiveMode: "read_only",
      optionTestIdPrefix: "sidechat-permission-option",
    });
    const roMap = new Map(explicitUnderReadOnly.map((item) => [item.key, item]));
    expect(roMap.get("inherit")?.selected).toBe(false);
    expect(roMap.get("full_access")?.disabled).toBe(true);
    expect(roMap.get("auto_edit")?.disabled).toBe(true);
    expect(roMap.get("ask")?.disabled).toBe(true);
    expect(roMap.get("read_only")).toMatchObject({
      selected: true,
      disabled: false,
      exceedsParent: false,
    });

    // Non-owner locked read-only disables every item including Follow Parent
    const lockedItems = buildPermissionModePickerItems({
      value: null,
      effectiveMode: "read_only",
      allowInherit: true,
      parentEffectiveMode: "read_only",
      lockedReadOnly: true,
      optionTestIdPrefix: "sidechat-permission-option",
    });
    expect(lockedItems.every((item) => item.disabled)).toBe(true);
  });

  it("renders shared Radix trigger pill for Main and SideChat variants and Lock badge when non-owner locked", () => {
    const mainHtml = renderToStaticMarkup(
      createElement(PermissionModePicker, {
        value: "full_access",
        effectiveMode: "full_access",
        onChange: vi.fn(),
        triggerTestId: "composer-permission-trigger",
        menuTestId: "session-permission-mode-select",
      }),
    );
    expect(mainHtml).toContain('data-testid="composer-permission-trigger"');
    expect(mainHtml).toContain('data-permission-mode="full_access"');
    expect(mainHtml).toContain('data-effective-permission-mode="full_access"');
    expect(mainHtml).toContain("nous-composer-pill");
    expect(mainHtml).toContain("Full Access");
    expect(mainHtml).toContain('aria-haspopup="menu"');
    expect(mainHtml).not.toContain("<select");

    const lockedBadgeHtml = renderToStaticMarkup(
      createElement(PermissionModePicker, {
        value: "read_only",
        effectiveMode: "read_only",
        onChange: vi.fn(),
        lockedReadOnly: true,
        lockedBehavior: "badge",
      }),
    );
    expect(lockedBadgeHtml).toContain('data-testid="session-permission-locked-readonly"');
    expect(lockedBadgeHtml).toContain('data-locked="true"');
    expect(lockedBadgeHtml).toContain("Read Only");
    expect(lockedBadgeHtml).toContain("已锁定");
    expect(lockedBadgeHtml).not.toContain('data-testid="composer-permission-trigger"');

    const sidechatHtml = renderToStaticMarkup(
      createElement(PermissionModePicker, {
        value: null,
        effectiveMode: "ask",
        onChange: vi.fn(),
        allowInherit: true,
        parentEffectiveMode: "ask",
        lockedBehavior: "disabled",
        triggerClassName: "sidechat-permission-pill",
        descClassName: "sidechat-permission-desc",
        triggerTestId: "sidechat-permission-trigger",
        menuTestId: "sidechat-permission-menu",
        optionTestIdPrefix: "sidechat-permission-option",
        triggerDataAttributes: {
          "data-permission-level": "L1",
          "data-parent-readonly": "false",
        },
      }),
    );
    expect(sidechatHtml).toContain('data-testid="sidechat-permission-trigger"');
    expect(sidechatHtml).toContain('data-permission-mode="inherit"');
    expect(sidechatHtml).toContain('data-effective-permission-mode="ask"');
    expect(sidechatHtml).toContain('data-permission-level="L1"');
    expect(sidechatHtml).toContain("nous-composer-pill");
    expect(sidechatHtml).toContain("跟随");
    expect(sidechatHtml).toContain("Ask");

    const sidechatLockedHtml = renderToStaticMarkup(
      createElement(PermissionModePicker, {
        value: null,
        effectiveMode: "read_only",
        onChange: vi.fn(),
        allowInherit: true,
        parentEffectiveMode: "read_only",
        lockedReadOnly: true,
        lockedBehavior: "disabled",
        triggerTestId: "sidechat-permission-trigger",
      }),
    );
    expect(sidechatLockedHtml).toContain('data-testid="sidechat-permission-trigger"');
    expect(sidechatLockedHtml).toContain("disabled");
  });

  it("resolves identical effort state for Main and SideChat when live session nativeCapabilities report supportsEffort=false or live choices", () => {
    // Regression for owner-reported drift: same provider+model showed bare model on Main vs `· high` on SideChat
    const liveUnsupported = resolveComposerEffortContext({
      currentProvider: "agy-acp",
      currentModel: "claude-opus-5-5",
      currentEffort: "high",
      currentModelMeta: undefined,
      currentProviderMeta: { availableEfforts: ["low", "medium", "high"], supportsEffort: true },
      nativeCapabilities: {
        provider: "agy-acp",
        supportsEffort: false,
      },
      activeTabProviderId: "agy-acp",
      activeTabProviderMeta: { availableEfforts: ["low", "medium", "high"], supportsEffort: true },
    });
    expect(liveUnsupported.currentEffortState.supportsEffort).toBe(false);
    expect(liveUnsupported.currentEffortState.choices).toEqual([]);
    expect(liveUnsupported.activeTabEffortState.supportsEffort).toBe(false);

    // Per-model live availableModels supportsEffort=false takes precedence over provider-level true
    const livePerModelUnsupported = resolveComposerEffortContext({
      currentProvider: "claude-code-acp",
      currentModel: "claude-haiku-4-5",
      currentEffort: "high",
      currentModelMeta: undefined,
      currentProviderMeta: { availableEfforts: ["low", "medium", "high", "max"], supportsEffort: true },
      nativeCapabilities: {
        provider: "claude-acp",
        supportsEffort: true,
        availableEfforts: ["low", "medium", "high", "max"],
        availableModels: [
          { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", supportsEffort: false, supportedEfforts: [] },
        ],
      },
      activeTabProviderId: "claude-acp",
    });
    expect(livePerModelUnsupported.isCrossProviderTab).toBe(false);
    expect(livePerModelUnsupported.currentEffortState.supportsEffort).toBe(false);
    expect(livePerModelUnsupported.currentEffortState.unsupportedReason).toBe("model");

    // Cross-provider SideChat draft ignores parent nativeCapabilities from a different provider
    const crossProviderDraft = resolveComposerEffortContext({
      currentProvider: "codex-acp",
      currentModel: "gpt-5.4",
      currentEffort: "high",
      currentProviderMeta: { availableEfforts: ["low", "medium", "high", "xhigh"], supportsEffort: true },
      nativeCapabilities: {
        provider: "agy-acp",
        supportsEffort: false,
      },
      activeTabProviderId: "codex-acp",
      activeTabProviderMeta: { availableEfforts: ["low", "medium", "high", "xhigh"], supportsEffort: true },
    });
    expect(crossProviderDraft.currentEffortState.supportsEffort).toBe(true);
    expect(crossProviderDraft.displayedCurrentEffort).toBe("high");
    expect(crossProviderDraft.currentEffortState.choices).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
  });

  it("removes native <select> from Main composer and eliminates duplicated hardcoded permission labels across Web", () => {
    const composerSrc = readFileSync(
      resolve(WEB_SRC, "components/conversation/ConversationComposer.tsx"),
      "utf8",
    );
    const sidechatSrc = readFileSync(
      resolve(WEB_SRC, "components/inspector/InspectorSidechatPane.tsx"),
      "utf8",
    );
    const createModalSrc = readFileSync(
      resolve(WEB_SRC, "components/CreateEntityModals.tsx"),
      "utf8",
    );
    const botPermSrc = readFileSync(
      resolve(WEB_SRC, "views/bot-hub/BotPermissionsGuardrailsSection.tsx"),
      "utf8",
    );

    expect(composerSrc).not.toContain("nous-composer-permission-select");
    expect(composerSrc).toContain("<PermissionModePicker");
    expect(composerSrc).toContain("resolveComposerEffortContext(");

    expect(sidechatSrc).toContain("<PermissionModePicker");
    expect(sidechatSrc).toContain("resolveComposerEffortContext(");
    expect(sidechatSrc).toContain("useSessionNativeCapabilitiesSnapshot(");
    expect(sidechatSrc).toContain("nous-composer-pill nous-composer-model-pill");
    expect(sidechatSrc).not.toContain("PERM_SHORT_LABELS");
    expect(sidechatSrc).not.toContain("自动编辑 (Auto Edit)");

    expect(createModalSrc).toContain("SESSION_PERMISSION_MODE_META[mode].label");
    expect(createModalSrc).not.toContain("Auto Edit · 自动编辑，命令需确认");

    expect(botPermSrc).toContain("SESSION_PERMISSION_MODE_META[mode].label");
    expect(botPermSrc).not.toContain("Auto Edit · 自动编辑文件，执行命令时确认");
  });

  it("recomputes SideChat effective permission mode dynamically when parent mode changes (no stale cached Follow Parent)", () => {
    // Follow Parent (null) always tracks live parent effective mode
    expect(resolveSidechatEffectivePermissionMode(null, "full_access")).toBe("full_access");
    expect(resolveSidechatEffectivePermissionMode(null, "auto_edit")).toBe("auto_edit");
    expect(resolveSidechatEffectivePermissionMode(null, "ask")).toBe("ask");
    expect(resolveSidechatEffectivePermissionMode(null, "read_only")).toBe("read_only");

    // Explicit SideChat mode is monotonically clamped when parent mode is lowered
    expect(resolveSidechatEffectivePermissionMode("full_access", "auto_edit")).toBe("auto_edit");
    expect(resolveSidechatEffectivePermissionMode("full_access", "read_only")).toBe("read_only");
    expect(resolveSidechatEffectivePermissionMode("ask", "full_access")).toBe("ask");
    expect(resolveSidechatEffectivePermissionMode("ask", "auto_edit")).toBe("ask");
    expect(resolveSidechatEffectivePermissionMode("ask", "read_only")).toBe("read_only");
  });

  it("keeps SideChat shared-workspace badge wrap-safe (no 170px clipping) and hardens user bubble wrapping", () => {
    const sidechatSrc = readFileSync(
      resolve(WEB_SRC, "components/inspector/InspectorSidechatPane.tsx"),
      "utf8",
    );
    const sidechatCss = readFileSync(resolve(WEB_SRC, "styles/sidechat-v2.css"), "utf8");
    const craftCss = readFileSync(resolve(WEB_SRC, "styles/stage-composer-craft3.css"), "utf8");
    const streamSrc = readFileSync(
      resolve(WEB_SRC, "components/conversation/ConversationStreamList.tsx"),
      "utf8",
    );

    expect(sidechatSrc).toContain('className="sidechat-shared-ws-pill"');
    expect(sidechatSrc).toContain('className="sidechat-shared-ws-action-btn"');
    expect(sidechatCss).toContain(".sidechat-shared-ws-pill");
    expect(sidechatCss).toContain("flex-wrap: wrap;");
    expect(craftCss).toContain("overflow-wrap: anywhere;");
    expect(craftCss).toContain(".nous-user-message-text");
    expect(streamSrc).toContain('className="nous-user-message-bubble"');
  });
});
