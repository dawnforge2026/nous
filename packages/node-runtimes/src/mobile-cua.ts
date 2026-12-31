import { createHash, randomUUID } from "node:crypto";
import {
  inferMobileDeviceTransport,
  matchesMobileCuaDeviceRule,
  MobileCuaActionParamsSchema,
  MobileCuaActionResultSchema,
  MobileCuaCapabilitiesParamsSchema,
  MobileCuaCapabilitiesSchema,
  MobileCuaDevicesParamsSchema,
  MobileCuaDevicesResultSchema,
  MobileCuaFlowCompileParamsSchema,
  MobileCuaFlowRunParamsSchema,
  MobileCuaPolicySchema,
  MobileCuaPreflightParamsSchema,
  MobileCuaPreflightResultSchema,
  MobileCuaScreenshotParamsSchema,
  MobileCuaScreenshotResultSchema,
  MobileCuaScriptParamsSchema,
  MobileCuaScriptResultSchema,
  MobileCuaSnapshotParamsSchema,
  MobileCuaSnapshotResultSchema,
  MobileCuaStreamClosedEventSchema,
  MobileCuaStreamFrameEventSchema,
  MobileCuaStreamStartParamsSchema,
  normalizeMobileCuaAppId,
  normalizeMobileCuaDeviceId,
  type MobileCuaActionParams,
  type MobileCuaActionResult,
  type MobileCuaAppRule,
  type MobileCuaCapabilities,
  type MobileCuaCapabilitiesInput,
  type MobileCuaCapabilitiesParams,
  type MobileCuaDeviceInfo,
  type MobileCuaDeviceRule,
  type MobileCuaDevicesParams,
  type MobileCuaDevicesResult,
  type MobileCuaDeviceTransport,
  type MobileCuaDriverKind,
  type MobileCuaDynamicDeviceRule,
  type MobileCuaDynamicDeviceRuleInput,
  type MobileCuaElementNode,
  type MobileCuaErrorCode,
  type MobileCuaFlow,
  type MobileCuaFlowCompileInput,
  type MobileCuaFlowRunInput,
  type MobileCuaFlowRunResult,
  type MobileCuaImageSize,
  type MobileCuaOperation,
  type MobileCuaPlatform,
  type MobileCuaPoint,
  type MobileCuaPolicy,
  type MobileCuaPolicyAssumedTier,
  type MobileCuaPolicyDecision,
  type MobileCuaPreflightParams,
  type MobileCuaPreflightResult,
  type MobileCuaProtectedDeviceRule,
  type MobileCuaProtectedDeviceRuleInput,
  type MobileCuaRuleDecision,
  type MobileCuaScreenSize,
  type MobileCuaScreenshotParams,
  type MobileCuaScreenshotResult,
  type MobileCuaScriptKeyframe,
  type MobileCuaScriptParams,
  type MobileCuaScriptResult,
  type MobileCuaSensitiveCategory,
  type MobileCuaSnapshotParams,
  type MobileCuaSnapshotResult,
  type MobileCuaStreamClosedEvent,
  type MobileCuaStreamFrameEvent,
  type MobileCuaStreamStartInput,
  type MobileCuaStreamStartParams,
} from "@nous/protocol";
import { redactBrowserText } from "./browser-bridge.js";
import { sleepAbortable } from "./desktop-cua-script-runner.js";
import {
  AdbWireClient,
  AndroidScrcpyHotDriver,
  resolveScrcpyServerJarPath,
} from "./mobile-adb-wire.js";
import { extractMobileCuaErrorCodeFromUnknown, MobileCuaError } from "./mobile-cua-error.js";
import {
  compileMobileCuaFlow,
  MobileCuaTrajectoryStore,
  type MobileCuaTrajectoryEntry,
} from "./mobile-cua-flow-compiler.js";
import { executeMobileCuaFlow } from "./mobile-cua-flow-runner.js";
import {
  MobileCuaScriptExecutionError,
  MobileCuaScriptReplPool,
  runSandboxedMobileCuaScript,
  type MobileCuaScriptOpName,
} from "./mobile-cua-script-runner.js";
import {
  applyMobileCuaSnapshotFilter,
  computeMobileCuaTreeDiff,
  extractIosLogicalScreenSizeFromTree,
  findMobileCuaElements,
  flattenMobileCuaTree,
  normalizeMobileElementNodes,
  parseAndroidUiAutomatorXml,
  parseHarmonyUitestLayoutJson,
  parseIosWdaOrIdbTree,
  type MobileCuaElementQuery,
  type MobileCuaParsedTree,
} from "./mobile-cua-tree.js";
import {
  HarmonyHdcAdapter,
  pickPreferredHarmonyForeground,
} from "./mobile-harmony-driver.js";
import {
  AndroidHotHttpClient,
  assertLoopbackMobileDriverUrl,
  assertSafeMobileOpenUrl,
  compactMobileScreenshotBuffer,
  inferIosLogicalScreenSizeFromPhysicalPixels,
  inspectMobileImageDimensions,
  IOS_IDB_HID_KEYCODES,
  IosCliAdapter,
  WdaHttpClient,
  type IosIdbButton,
  type MobileImageTranscodeFn,
} from "./mobile-hot-driver.js";

export const MOBILE_CUA_MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024;
const MAX_STORED_SNAPSHOTS_PER_DEVICE = 16;
const MAX_STORED_SCREENSHOTS_PER_DEVICE = 8;

/**
 * Immutable local hard-denylist of mobile password managers, keychains, and 2FA authenticators.
 * Cannot be overridden by Hub RPCs or `policy.allowlistApps` (AGENTS.md §4.5).
 */
export const MOBILE_CUA_HARD_DENYLIST_APP_IDS = Object.freeze([
  // Password managers (Android & iOS)
  "com.onepassword.android",
  "com.agilebits.onepassword",
  "com.1password.1password",
  "com.1password.iphone",
  "com.x8bit.bitwarden",
  "com.8bit.bitwarden",
  "com.kunzisoft.keepass.free",
  "com.kunzisoft.keepass.libre",
  "keepass2android.keepass2android",
  "com.keepassium.ios",
  "com.dashlane",
  "com.dashlane.dashlanephonefinal",
  "com.lastpass.lpandroid",
  "com.lastpass.ilastpass",
  "com.apple.passwords",
  "com.android.keychain",
  // 2FA authenticators (Android & iOS)
  "com.google.android.apps.authenticator2",
  "com.google.authenticator",
  "com.authy.authy",
  "com.twilio.authy",
  "com.azure.authenticator",
  "com.microsoft.authenticator",
  "com.duosecurity.duomobile",
  "com.duosecurity.duo-mobile",
  "com.beemdevelopment.aegis",
  "com.yubico.yubioath",
  "com.okta.android.auth",
  "com.okta.mobile.verify",
] as const);

const HARD_DENYLIST_APP_SET = new Set<string>(MOBILE_CUA_HARD_DENYLIST_APP_IDS);

const AUTHENTICATOR_PATTERNS = [
  "authenticator",
  "authy",
  "duomobile",
  "duo-mobile",
  "yubioath",
  "aegis",
  "okta.mobile.verify",
  "okta.android.auth",
  "2fa",
  "totp",
];

const PASSWORD_MANAGER_PATTERNS = [
  "1password",
  "onepassword",
  "bitwarden",
  "keepass",
  "dashlane",
  "lastpass",
  "com.apple.passwords",
  "com.android.keychain",
  "enpass",
  "nordpass",
];

const BANKING_PATTERNS = [
  "bank",
  "wallet",
  "alipay",
  "eg.android.alipaygphone",
  "com.alipay.",
  "com.paypal.",
  "com.venmo",
  "com.squareup.cash",
  "com.coinbase",
  "com.chase.",
  "com.wf.wellsfargomobile",
  "com.bankofamerica",
  "com.apple.passbook",
];

const MESSAGING_PATTERNS = [
  "com.whatsapp",
  "org.telegram",
  "ph.telegra.telegraph",
  "org.thoughtcrime.securesms",
  "com.tencent.mm",
  "com.tencent.xin",
  "com.apple.mobilesms",
  "com.google.android.apps.messaging",
  "com.ss.android.lark",
  "com.larksuite.lark",
  "com.feishu",
  "com.slack",
  "com.discord",
];

const SYSTEM_SETTINGS_EXACT = new Set([
  "com.android.settings",
  "com.apple.preferences",
  "com.apple.mobileslideshow.settings",
  "com.huawei.hmos.settings",
  "com.ohos.settings",
]);

export function classifyMobileSensitiveApp(appId?: string | null): MobileCuaSensitiveCategory {
  const norm = normalizeMobileCuaAppId(appId ?? "");
  if (!norm) return "none";
  if (
    PASSWORD_MANAGER_PATTERNS.some((p) => norm.includes(p)) ||
    norm === "com.apple.passwords" ||
    norm === "com.android.keychain"
  ) {
    return "password_manager";
  }
  if (AUTHENTICATOR_PATTERNS.some((p) => norm.includes(p))) {
    return "authenticator";
  }
  if (SYSTEM_SETTINGS_EXACT.has(norm) || norm.endsWith(".settings")) {
    return "system_settings";
  }
  if (BANKING_PATTERNS.some((p) => norm.includes(p))) {
    return "banking";
  }
  if (MESSAGING_PATTERNS.some((p) => norm.includes(p))) {
    return "messaging";
  }
  return "none";
}

export function isHardDenylistedMobileApp(appId?: string | null): boolean {
  const norm = normalizeMobileCuaAppId(appId ?? "");
  if (!norm) return false;
  if (HARD_DENYLIST_APP_SET.has(norm)) return true;
  const cat = classifyMobileSensitiveApp(norm);
  return cat === "password_manager" || cat === "authenticator";
}

export type MobileCuaDeviceRuleInput = Omit<MobileCuaDeviceRule, "allowWrite"> & {
  allowWrite?: boolean;
};
export type MobileCuaAppRuleInput = Omit<MobileCuaAppRule, "allowWrite"> & {
  allowWrite?: boolean;
};
export type MobileCuaPolicyInput = Partial<
  Omit<
    MobileCuaPolicy,
    "allowlistDevices" | "allowlistApps" | "protectedDevices" | "deviceRules"
  >
> & {
  protectedDevices?: MobileCuaProtectedDeviceRuleInput[];
  allowlistDevices?: MobileCuaDeviceRuleInput[];
  deviceRules?: MobileCuaDynamicDeviceRuleInput[];
  allowlistApps?: MobileCuaAppRuleInput[];
};

export type MobileCuaDevicesInput = Partial<MobileCuaDevicesParams>;
export type MobileCuaSnapshotInput = Pick<MobileCuaSnapshotParams, "deviceId"> &
  Partial<Omit<MobileCuaSnapshotParams, "deviceId">>;
export type MobileCuaScreenshotInput = Pick<MobileCuaScreenshotParams, "deviceId"> &
  Partial<Omit<MobileCuaScreenshotParams, "deviceId">>;
export type MobileCuaActionInput = Pick<MobileCuaActionParams, "deviceId" | "action"> &
  Partial<Omit<MobileCuaActionParams, "deviceId" | "action">>;
export type MobileCuaScriptInput = Pick<MobileCuaScriptParams, "deviceId" | "script"> &
  Partial<Omit<MobileCuaScriptParams, "deviceId" | "script">>;

export interface MobileCuaPolicyEvaluation {
  allowed: boolean;
  reason?: MobileCuaErrorCode;
  policyDecision: MobileCuaPolicyDecision;
  denyAllowSession: boolean;
  sensitiveCategory: MobileCuaSensitiveCategory;
  matchedDeviceRule?: MobileCuaDeviceRule;
  matchedDynamicRule?: MobileCuaDynamicDeviceRule;
  matchedProtectedDevice?: MobileCuaProtectedDeviceRule;
  matchedAppRule?: MobileCuaAppRule;
  matchedRuleId?: string;
  approvalRuleId?: string;
  grantTtlMs?: number;
  deviceProtected?: boolean;
}

function defaultApprovalRuleIdForOp(operation: MobileCuaOperation): string {
  return operation === "write" ? "mobile_device_write" : "mobile_device_read";
}

function mapRuleDecision(
  rawDecision: MobileCuaRuleDecision,
  opts: {
    operation: MobileCuaOperation;
    sensitiveCategory: MobileCuaSensitiveCategory;
    rule: MobileCuaDynamicDeviceRule;
    matchedAppRule?: MobileCuaAppRule;
  },
): MobileCuaPolicyEvaluation {
  const isSensitive = opts.sensitiveCategory !== "none";
  if (rawDecision === "deny") {
    return {
      allowed: false,
      reason: "DEVICE_NOT_ALLOWLISTED",
      policyDecision: "deny",
      denyAllowSession: true,
      sensitiveCategory: opts.sensitiveCategory,
      matchedDynamicRule: opts.rule,
      matchedAppRule: opts.matchedAppRule,
      matchedRuleId: opts.rule.id,
    };
  }

  // Sensitive foreground apps (`banking | messaging | system_settings`) ALWAYS override
  // `allow_l1` / `require_l2_soft` into Hard L2 (`mobile_sensitive_app`).
  if (isSensitive) {
    return {
      allowed: true,
      policyDecision: "require_l2",
      denyAllowSession: true,
      sensitiveCategory: opts.sensitiveCategory,
      matchedDynamicRule: opts.rule,
      matchedAppRule: opts.matchedAppRule,
      matchedRuleId: opts.rule.id,
      approvalRuleId: "mobile_sensitive_app",
    };
  }

  if (rawDecision === "allow_l1") {
    return {
      allowed: true,
      policyDecision: "allow_l1",
      denyAllowSession: false,
      sensitiveCategory: opts.sensitiveCategory,
      matchedDynamicRule: opts.rule,
      matchedAppRule: opts.matchedAppRule,
      matchedRuleId: opts.rule.id,
    };
  }

  if (rawDecision === "require_l2_soft") {
    return {
      allowed: true,
      policyDecision: "require_l2",
      denyAllowSession: false,
      sensitiveCategory: opts.sensitiveCategory,
      matchedDynamicRule: opts.rule,
      matchedAppRule: opts.matchedAppRule,
      matchedRuleId: opts.rule.id,
      approvalRuleId: defaultApprovalRuleIdForOp(opts.operation),
      grantTtlMs: opts.rule.sessionGrantTtlMs,
    };
  }

  // require_l2_hard
  return {
    allowed: true,
    policyDecision: "require_l2",
    denyAllowSession: true,
    sensitiveCategory: opts.sensitiveCategory,
    matchedDynamicRule: opts.rule,
    matchedAppRule: opts.matchedAppRule,
    matchedRuleId: opts.rule.id,
    approvalRuleId: defaultApprovalRuleIdForOp(opts.operation),
  };
}

/**
 * Pure fail-closed Mobile CUA policy evaluator enforcing:
 * 1. Opt-in `enabled` gate (`MOBILE_CUA_DISABLED`)
 * 2. `denylistDevices` (`DEVICE_DENYLISTED`) and device state (`DEVICE_OFFLINE`, `DEVICE_UNAUTHORIZED`)
 * 3. Immutable password manager / authenticator hard-denylist + `denylistApps` (`APP_DENYLISTED`)
 * 4. Immutable `protectedDevices` tier strictly BEFORE `allowlistDevices` & `deviceRules` (`DEVICE_PROTECTED` or Hard L2 `mobile_protected_device`, `allowReadL1: false`)
 * 5. Fail-closed `allowRealDevices: false` guard (`REAL_DEVICE_NOT_ALLOWED`)
 * 6. Exact `allowlistDevices`, then dynamic `deviceRules` (CIDR/portRange/pattern/transport + rule-scoped `allowlistApps` + Soft/Hard L2 TTL)
 * 7. Sensitive foreground apps (`banking | messaging | system_settings`) ALWAYS escalate into Hard L2 (`mobile_sensitive_app`)
 * 8. Unlisted devices (including unknown `usb`/`wireless` real phones) stay Hard L2 by default
 */
export function evaluateMobileCuaPolicy(
  policy: MobileCuaPolicy,
  target: {
    device: MobileCuaDeviceInfo;
    appId?: string;
  },
  operation: MobileCuaOperation,
): MobileCuaPolicyEvaluation {
  const effectiveApp = target.appId ?? target.device.foregroundApp;
  const sensitiveCategory = classifyMobileSensitiveApp(effectiveApp);

  if (!policy.enabled) {
    return {
      allowed: false,
      reason: "MOBILE_CUA_DISABLED",
      policyDecision: "deny",
      denyAllowSession: true,
      sensitiveCategory,
    };
  }

  const normDeviceId = normalizeMobileCuaDeviceId(target.device.deviceId);
  if (policy.denylistDevices.some((d) => normalizeMobileCuaDeviceId(d) === normDeviceId)) {
    return {
      allowed: false,
      reason: "DEVICE_DENYLISTED",
      policyDecision: "deny",
      denyAllowSession: true,
      sensitiveCategory,
    };
  }

  if (target.device.state === "offline") {
    return {
      allowed: false,
      reason: "DEVICE_OFFLINE",
      policyDecision: "deny",
      denyAllowSession: true,
      sensitiveCategory,
    };
  }
  if (target.device.state === "unauthorized") {
    return {
      allowed: false,
      reason: "DEVICE_UNAUTHORIZED",
      policyDecision: "deny",
      denyAllowSession: true,
      sensitiveCategory,
    };
  }

  // Immutable hard-denylist & policy denylistApps ALWAYS win before allowlists or L2!
  const appsToCheck = [target.device.foregroundApp, target.appId].filter(
    (a): a is string => typeof a === "string" && a.trim().length > 0,
  );
  for (const app of appsToCheck) {
    const normApp = normalizeMobileCuaAppId(app);
    if (
      isHardDenylistedMobileApp(normApp) ||
      policy.denylistApps.some((d) => normalizeMobileCuaAppId(d) === normApp)
    ) {
      return {
        allowed: false,
        reason: "APP_DENYLISTED",
        policyDecision: "deny",
        denyAllowSession: true,
        sensitiveCategory: classifyMobileSensitiveApp(normApp),
      };
    }
  }

  // Immutable `protectedDevices` tier evaluated strictly BEFORE `allowlistDevices` and `deviceRules`!
  const matchedProtectedDevice = (policy.protectedDevices ?? []).find(
    (p) => normalizeMobileCuaDeviceId(p.deviceId) === normDeviceId,
  );
  if (matchedProtectedDevice) {
    if (matchedProtectedDevice.action === "deny") {
      return {
        allowed: false,
        reason: "DEVICE_PROTECTED",
        policyDecision: "deny",
        denyAllowSession: true,
        sensitiveCategory,
        matchedProtectedDevice,
        matchedRuleId: "mobile_protected_device",
        approvalRuleId: "mobile_protected_device",
        deviceProtected: true,
      };
    }
    if (target.device.kind === "real" && !policy.allowRealDevices) {
      return {
        allowed: false,
        reason: "REAL_DEVICE_NOT_ALLOWED",
        policyDecision: "deny",
        denyAllowSession: true,
        sensitiveCategory,
        matchedProtectedDevice,
        deviceProtected: true,
      };
    }
    // `action: "require_l2"` with `allowReadL1: false`: Hard L2 on every read, screenshot, and write!
    return {
      allowed: true,
      policyDecision: "require_l2",
      denyAllowSession: true,
      sensitiveCategory,
      matchedProtectedDevice,
      matchedRuleId: "mobile_protected_device",
      approvalRuleId: "mobile_protected_device",
      deviceProtected: true,
    };
  }

  // Fail-closed real-device guard: personal phones carrying credentials/2FA are blocked unless opted in!
  if (target.device.kind === "real" && !policy.allowRealDevices) {
    return {
      allowed: false,
      reason: "REAL_DEVICE_NOT_ALLOWED",
      policyDecision: "deny",
      denyAllowSession: true,
      sensitiveCategory,
    };
  }

  const matchedDeviceRule = policy.allowlistDevices.find(
    (r) => normalizeMobileCuaDeviceId(r.deviceId) === normDeviceId,
  );
  const normEffectiveApp = normalizeMobileCuaAppId(effectiveApp ?? "");
  const matchedPolicyAppRule =
    normEffectiveApp.length > 0
      ? policy.allowlistApps.find((r) => normalizeMobileCuaAppId(r.appId) === normEffectiveApp)
      : undefined;

  // 1. Exact `allowlistDevices` match
  if (matchedDeviceRule) {
    if (policy.allowlistApps.length > 0 && normEffectiveApp.length > 0 && !matchedPolicyAppRule) {
      if (policy.mode === "allowlist_with_l2") {
        return {
          allowed: true,
          policyDecision: "require_l2",
          denyAllowSession: true,
          sensitiveCategory,
          matchedDeviceRule,
          approvalRuleId:
            sensitiveCategory !== "none"
              ? "mobile_sensitive_app"
              : defaultApprovalRuleIdForOp(operation),
        };
      }
      return {
        allowed: false,
        reason: "APP_NOT_ALLOWLISTED",
        policyDecision: "deny",
        denyAllowSession: true,
        sensitiveCategory,
        matchedDeviceRule,
      };
    }

    const isSensitive = sensitiveCategory !== "none";
    const appRequiresWriteApproval =
      operation === "write" &&
      matchedPolicyAppRule !== undefined &&
      matchedPolicyAppRule.allowWrite !== true;
    const deviceAllowsOp = operation !== "write" || matchedDeviceRule.allowWrite === true;

    if (!deviceAllowsOp || appRequiresWriteApproval) {
      if (policy.mode === "allowlist_with_l2") {
        return {
          allowed: true,
          policyDecision: "require_l2",
          denyAllowSession: isSensitive || target.device.kind === "real",
          sensitiveCategory,
          matchedDeviceRule,
          matchedAppRule: matchedPolicyAppRule,
          approvalRuleId: isSensitive
            ? "mobile_sensitive_app"
            : defaultApprovalRuleIdForOp(operation),
        };
      }
      return {
        allowed: false,
        reason: appRequiresWriteApproval ? "APP_NOT_ALLOWLISTED" : "DEVICE_NOT_ALLOWLISTED",
        policyDecision: "deny",
        denyAllowSession: true,
        sensitiveCategory,
        matchedDeviceRule,
        matchedAppRule: matchedPolicyAppRule,
      };
    }

    if (isSensitive) {
      if (policy.mode === "allowlist_with_l2") {
        return {
          allowed: true,
          policyDecision: "require_l2",
          denyAllowSession: true,
          sensitiveCategory,
          matchedDeviceRule,
          matchedAppRule: matchedPolicyAppRule,
          approvalRuleId: "mobile_sensitive_app",
        };
      }
      // Even in allowlist_only, sensitive apps require explicit allowlistApps match or escalate to Hard L2
      if (!matchedPolicyAppRule) {
        return {
          allowed: false,
          reason: "APP_NOT_ALLOWLISTED",
          policyDecision: "deny",
          denyAllowSession: true,
          sensitiveCategory,
          matchedDeviceRule,
        };
      }
      return {
        allowed: true,
        policyDecision: "require_l2",
        denyAllowSession: true,
        sensitiveCategory,
        matchedDeviceRule,
        matchedAppRule: matchedPolicyAppRule,
        approvalRuleId: "mobile_sensitive_app",
      };
    }

    return {
      allowed: true,
      policyDecision: "allow_l1",
      denyAllowSession: false,
      sensitiveCategory,
      matchedDeviceRule,
      matchedAppRule: matchedPolicyAppRule,
    };
  }

  // 2. Dynamic `deviceRules` match (first matching rule wins)
  const matchedDynamicRule = (policy.deviceRules ?? []).find((rule) =>
    matchesMobileCuaDeviceRule(target.device, rule.match),
  );
  if (matchedDynamicRule) {
    const effectiveAppList =
      matchedDynamicRule.allowlistApps && matchedDynamicRule.allowlistApps.length > 0
        ? matchedDynamicRule.allowlistApps
        : policy.allowlistApps;
    const matchedAppRule =
      normEffectiveApp.length > 0
        ? effectiveAppList.find((r) => normalizeMobileCuaAppId(r.appId) === normEffectiveApp)
        : undefined;

    if (effectiveAppList.length > 0 && normEffectiveApp.length > 0 && !matchedAppRule) {
      if (policy.mode === "allowlist_with_l2") {
        return {
          allowed: true,
          policyDecision: "require_l2",
          denyAllowSession: true,
          sensitiveCategory,
          matchedDynamicRule,
          matchedRuleId: matchedDynamicRule.id,
          approvalRuleId:
            sensitiveCategory !== "none"
              ? "mobile_sensitive_app"
              : defaultApprovalRuleIdForOp(operation),
        };
      }
      return {
        allowed: false,
        reason: "APP_NOT_ALLOWLISTED",
        policyDecision: "deny",
        denyAllowSession: true,
        sensitiveCategory,
        matchedDynamicRule,
        matchedRuleId: matchedDynamicRule.id,
      };
    }

    const appRequiresWriteApproval =
      operation === "write" && matchedAppRule !== undefined && matchedAppRule.allowWrite !== true;
    if (appRequiresWriteApproval) {
      if (policy.mode === "allowlist_with_l2") {
        return {
          allowed: true,
          policyDecision: "require_l2",
          denyAllowSession: true,
          sensitiveCategory,
          matchedDynamicRule,
          matchedAppRule,
          matchedRuleId: matchedDynamicRule.id,
          approvalRuleId:
            sensitiveCategory !== "none" ? "mobile_sensitive_app" : "mobile_device_write",
        };
      }
      return {
        allowed: false,
        reason: "APP_NOT_ALLOWLISTED",
        policyDecision: "deny",
        denyAllowSession: true,
        sensitiveCategory,
        matchedDynamicRule,
        matchedAppRule,
        matchedRuleId: matchedDynamicRule.id,
      };
    }

    const rawDecision =
      operation === "write" ? matchedDynamicRule.writeDecision : matchedDynamicRule.readDecision;
    return mapRuleDecision(rawDecision, {
      operation,
      sensitiveCategory,
      rule: matchedDynamicRule,
      matchedAppRule,
    });
  }

  // 3. Global app allowlist check for unlisted devices
  if (policy.allowlistApps.length > 0 && normEffectiveApp.length > 0 && !matchedPolicyAppRule) {
    if (policy.mode === "allowlist_with_l2" && policy.allowUnlistedDevices) {
      return {
        allowed: true,
        policyDecision: "require_l2",
        denyAllowSession: true,
        sensitiveCategory,
        approvalRuleId:
          sensitiveCategory !== "none"
            ? "mobile_sensitive_app"
            : defaultApprovalRuleIdForOp(operation),
      };
    }
    return {
      allowed: false,
      reason: "APP_NOT_ALLOWLISTED",
      policyDecision: "deny",
      denyAllowSession: true,
      sensitiveCategory,
    };
  }

  // 4. Unlisted device (unknown USB/wireless real phones & unlisted emulators stay Hard L2 by default)
  if (policy.mode === "allowlist_with_l2" && policy.allowUnlistedDevices) {
    return {
      allowed: true,
      policyDecision: "require_l2",
      denyAllowSession: true,
      sensitiveCategory,
      approvalRuleId:
        sensitiveCategory !== "none"
          ? "mobile_sensitive_app"
          : defaultApprovalRuleIdForOp(operation),
    };
  }

  return {
    allowed: false,
    reason: "DEVICE_NOT_ALLOWLISTED",
    policyDecision: "deny",
    denyAllowSession: true,
    sensitiveCategory,
  };
}

export interface MobileCuaBackendSnapshotPayload {
  driverUsed: MobileCuaDriverKind;
  foregroundApp?: string;
  screenSize?: MobileCuaScreenSize;
  androidXml?: string;
  iosTreeRaw?: string | unknown;
  harmonyLayoutRaw?: string | unknown;
  nodes?: unknown;
}

export interface MobileCuaBackendScreenshotPayload {
  driverUsed: MobileCuaDriverKind;
  foregroundApp?: string;
  mimeType: "image/png" | "image/jpeg";
  data: Buffer;
  screenSize?: MobileCuaScreenSize;
}

export interface MobileCuaBackendActionPayload {
  device: MobileCuaDeviceInfo;
  action: MobileCuaActionParams["action"];
  x?: number;
  y?: number;
  endX?: number;
  endY?: number;
  direction?: MobileCuaActionParams["direction"];
  durationMs?: number;
  text?: string;
  key?: string;
  appId?: string;
  url?: string;
  targetNode?: MobileCuaElementNode;
}

export interface MobileCuaBackendActionResponse {
  driverUsed: MobileCuaDriverKind;
  detail?: string;
}

/**
 * Pluggable backend interface for `MobileCuaBridge` (defaults to the live cross-OS ADB-wire +
 * loopback WDA/Android-hot HTTP + simctl/devicectl/idb backend; injectable in tests & benchmarks).
 */
export interface MobileCuaDriverBackend {
  probeCapabilities(opts?: {
    refresh?: boolean;
    signal?: AbortSignal;
  }): Promise<MobileCuaCapabilitiesInput>;
  listDevices(opts?: {
    platform?: MobileCuaPlatform;
    includeOffline?: boolean;
    signal?: AbortSignal;
  }): Promise<MobileCuaDeviceInfo[]>;
  probeDevice?(
    deviceId: string,
    opts?: { hint?: MobileCuaDeviceInfo; signal?: AbortSignal },
  ): Promise<MobileCuaDeviceInfo | undefined>;
  getForegroundApp?(
    device: MobileCuaDeviceInfo,
    opts?: { signal?: AbortSignal },
  ): Promise<string | undefined>;
  getScreenSize?(
    device: MobileCuaDeviceInfo,
    opts?: { signal?: AbortSignal },
  ): Promise<MobileCuaScreenSize | undefined>;
  captureTree(
    device: MobileCuaDeviceInfo,
    opts?: { signal?: AbortSignal },
  ): Promise<MobileCuaBackendSnapshotPayload>;
  captureScreenshot(
    device: MobileCuaDeviceInfo,
    opts: {
      format: "jpeg" | "png";
      quality?: number;
      maxWidth?: number;
      inlineImage?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<MobileCuaBackendScreenshotPayload>;
  executeAction(
    payload: MobileCuaBackendActionPayload,
    opts?: { signal?: AbortSignal },
  ): Promise<MobileCuaBackendActionResponse>;
  dispose?(): Promise<void> | void;
}

const ANDROID_KEYCODES: Record<string, number> = {
  home: 3,
  back: 4,
  enter: 66,
  return: 66,
  tab: 61,
  space: 62,
  backspace: 67,
  delete: 67,
  escape: 111,
  esc: 111,
  up: 19,
  down: 20,
  left: 21,
  right: 22,
  volume_up: 24,
  volume_down: 25,
  power: 26,
  menu: 82,
  search: 84,
  app_switch: 187,
  recent: 187,
};

function escapeAdbShellSingleQuoted(str: string): string {
  return `'${str.replace(/'/g, "'\\''")}'`;
}

function escapeAdbInputText(text: string): string {
  // Android `input text` treats %s as space and requires shell escaping
  return text.replace(/ /g, "%s");
}

function parseAndroidForegroundFromDumpsys(output: string): string | undefined {
  // Matches `mCurrentFocus=Window{... com.example.app/com.example.MainActivity}`
  // or `mResumedActivity: ActivityRecord{... com.example.app/.MainActivity ...}`
  const m =
    /(?:mCurrentFocus|mFocusedApp|mResumedActivity|topResumedActivity)[^\n]*?\s([a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)+)\//.exec(
      output,
    );
  return m?.[1];
}

function parseAndroidWmSize(output: string): MobileCuaScreenSize | undefined {
  const overrideMatch = /Override size:\s*(\d+)x(\d+)/i.exec(output);
  const physicalMatch = /Physical size:\s*(\d+)x(\d+)/i.exec(output);
  const chosen = overrideMatch ?? physicalMatch;
  if (!chosen) return undefined;
  const width = Number(chosen[1]);
  const height = Number(chosen[2]);
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
    return undefined;
  }
  return { width, height };
}

function shouldSkipIosDeviceOverwrite(
  existing: MobileCuaDeviceInfo,
  incoming: MobileCuaDeviceInfo,
): boolean {
  const existingIsSimulator =
    existing.kind === "simulator" || existing.driver === "ios_simctl";
  if (existingIsSimulator && incoming.driver === "ios_devicectl") {
    return true;
  }
  if (existing.state === "booted" && incoming.driver === "ios_devicectl") {
    return true;
  }
  if (
    (existing.state === "booted" || existing.state === "online") &&
    incoming.state === "offline"
  ) {
    return true;
  }
  return false;
}

/**
 * Live cross-OS Mobile CUA driver backend combining:
 * 1. Pure-Node zero-spawn ADB Server Wire Protocol (`127.0.0.1:5037`)
 * 2. Pluggable loopback-only HTTP hot drivers (`ios_wda_http`, `android_hot_http`)
 * 3. macOS `xcrun simctl` / `xcrun devicectl` / optional `idb` adapters
 * 4. Cross-platform HarmonyOS / OpenHarmony `hdc` + `uitest` / `snapshot_display` / `aa` adapter
 */
export class DefaultMobileCuaDriverBackend implements MobileCuaDriverBackend {
  private readonly adbWire: AdbWireClient;
  private readonly iosCli: IosCliAdapter;
  private readonly harmonyHdc: HarmonyHdcAdapter;
  private readonly wdaClients = new Map<string, WdaHttpClient>();
  private readonly androidHotClients = new Map<string, AndroidHotHttpClient>();
  private readonly androidScrcpyDrivers = new Map<string, AndroidScrcpyHotDriver>();
  private readonly androidScreenSizeCache = new Map<string, MobileCuaScreenSize>();
  private readonly iosLogicalScreenSizeCache = new Map<string, MobileCuaScreenSize>();
  private readonly harmonyScreenSizeCache = new Map<string, MobileCuaScreenSize>();
  private readonly fetchImpl?: typeof fetch;
  private readonly transcodeImage?: MobileImageTranscodeFn;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly scrcpyServerPath?: string | null;
  private readonly scrcpyServerVersion?: string;
  private readonly createScrcpyDriver?: (opts: {
    serial: string;
    screenSize?: MobileCuaScreenSize;
  }) => AndroidScrcpyHotDriver;

  constructor(
    private readonly getPolicy: () => MobileCuaPolicy,
    opts: {
      adbWire?: AdbWireClient;
      iosCli?: IosCliAdapter;
      harmonyHdc?: HarmonyHdcAdapter;
      fetchImpl?: typeof fetch;
      transcodeImage?: MobileImageTranscodeFn;
      env?: NodeJS.ProcessEnv;
      scrcpyServerPath?: string | null;
      scrcpyServerVersion?: string;
      createScrcpyDriver?: (opts: {
        serial: string;
        screenSize?: MobileCuaScreenSize;
      }) => AndroidScrcpyHotDriver;
    } = {},
  ) {
    const policy = getPolicy();
    this.adbWire =
      opts.adbWire ??
      new AdbWireClient({
        host: policy.adbHost,
        port: policy.adbPort,
      });
    this.iosCli = opts.iosCli ?? new IosCliAdapter();
    this.harmonyHdc = opts.harmonyHdc ?? new HarmonyHdcAdapter({ env: opts.env });
    this.fetchImpl = opts.fetchImpl;
    this.transcodeImage = opts.transcodeImage;
    this.env = opts.env;
    this.scrcpyServerPath = opts.scrcpyServerPath;
    this.scrcpyServerVersion = opts.scrcpyServerVersion;
    this.createScrcpyDriver = opts.createScrcpyDriver;
  }

  private getAndroidScrcpyDriver(device: MobileCuaDeviceInfo): AndroidScrcpyHotDriver | null {
    const key = normalizeMobileCuaDeviceId(device.deviceId);
    const knownSize = this.androidScreenSizeCache.get(key) ?? device.screenSize;
    let driver = this.androidScrcpyDrivers.get(key);
    if (driver) {
      if (knownSize) {
        driver.setScreenSize(knownSize.width, knownSize.height);
      }
      return driver;
    }

    if (this.createScrcpyDriver) {
      driver = this.createScrcpyDriver({
        serial: device.deviceId,
        ...(knownSize ? { screenSize: knownSize } : {}),
      });
      this.androidScrcpyDrivers.set(key, driver);
      return driver;
    }

    const jarPath = resolveScrcpyServerJarPath({
      scrcpyServerPath: this.scrcpyServerPath,
      env: this.env,
    });
    if (!jarPath) {
      return null;
    }

    driver = new AndroidScrcpyHotDriver({
      serial: device.deviceId,
      scrcpyServerPath: jarPath,
      ...(this.scrcpyServerVersion ? { scrcpyVersion: this.scrcpyServerVersion } : {}),
      ...(knownSize ? { screenSize: knownSize } : {}),
      env: this.env,
    });
    this.androidScrcpyDrivers.set(key, driver);
    return driver;
  }

  public async dispose(): Promise<void> {
    const scrcpyDrivers = [...this.androidScrcpyDrivers.values()];
    this.androidScrcpyDrivers.clear();
    await Promise.all([
      ...scrcpyDrivers.map((driver) => driver.dispose().catch(() => undefined)),
      this.harmonyHdc.dispose().catch(() => undefined),
    ]);
  }

  private getHotDriverUrl(deviceId: string): string | undefined {
    const urls = this.getPolicy().hotDriverUrls;
    if (!urls) return undefined;
    const direct = urls[deviceId];
    if (typeof direct === "string" && direct.trim()) return direct.trim();
    const norm = normalizeMobileCuaDeviceId(deviceId);
    for (const [k, v] of Object.entries(urls)) {
      if (normalizeMobileCuaDeviceId(k) === norm && typeof v === "string" && v.trim()) {
        return v.trim();
      }
    }
    return undefined;
  }

  private getWdaClient(deviceId: string, url: string): WdaHttpClient {
    const validated = assertLoopbackMobileDriverUrl(url).toString().replace(/\/+$/, "");
    const key = `${normalizeMobileCuaDeviceId(deviceId)}::${validated}`;
    let client = this.wdaClients.get(key);
    if (!client) {
      client = new WdaHttpClient({ baseUrl: validated, fetchImpl: this.fetchImpl });
      this.wdaClients.set(key, client);
    }
    return client;
  }

  private getAndroidHotClient(deviceId: string, url: string): AndroidHotHttpClient {
    const validated = assertLoopbackMobileDriverUrl(url).toString().replace(/\/+$/, "");
    const key = `${normalizeMobileCuaDeviceId(deviceId)}::${validated}`;
    let client = this.androidHotClients.get(key);
    if (!client) {
      client = new AndroidHotHttpClient({ baseUrl: validated, fetchImpl: this.fetchImpl });
      this.androidHotClients.set(key, client);
    }
    return client;
  }

  public async probeCapabilities(opts?: {
    refresh?: boolean;
    signal?: AbortSignal;
  }): Promise<MobileCuaCapabilities> {
    const policy = this.getPolicy();
    const [adbWireAvailable, iosTools, hdcAvailable] = await Promise.all([
      this.adbWire.ping({ timeoutMs: 1_500, signal: opts?.signal }),
      this.iosCli.probeAvailability({ timeoutMs: 2_500, signal: opts?.signal }),
      this.harmonyHdc.probeAvailability({ timeoutMs: 3_000, signal: opts?.signal }),
    ]);

    const hasHotDrivers = Object.keys(policy.hotDriverUrls ?? {}).length > 0;
    const androidAvailable = adbWireAvailable || hasHotDrivers;
    const iosAvailable =
      iosTools.simctlAvailable || iosTools.devicectlAvailable || iosTools.idbAvailable || hasHotDrivers;
    const harmonyAvailable = hdcAvailable;
    const available = androidAvailable || iosAvailable || harmonyAvailable;

    return {
      available,
      androidAvailable,
      iosAvailable,
      harmonyAvailable,
      adbWireAvailable,
      simctlAvailable: iosTools.simctlAvailable,
      devicectlAvailable: iosTools.devicectlAvailable,
      idbAvailable: iosTools.idbAvailable,
      hdcAvailable,
      ...(!available ? { unavailableReason: "DRIVER_UNAVAILABLE" as const } : {}),
    };
  }

  public async listDevices(opts?: {
    platform?: MobileCuaPlatform;
    includeOffline?: boolean;
    signal?: AbortSignal;
  }): Promise<MobileCuaDeviceInfo[]> {
    const policy = this.getPolicy();
    const devicesById = new Map<string, MobileCuaDeviceInfo>();
    const includeOffline = opts?.includeOffline ?? false;

    const wantAndroid = !opts?.platform || opts.platform === "android";
    const wantIos = !opts?.platform || opts.platform === "ios";
    const wantHarmony = !opts?.platform || opts.platform === "harmony";

    if (wantAndroid) {
      try {
        const adbDevices = await this.adbWire.listDevices({
          timeoutMs: 3_000,
          signal: opts?.signal,
        });
        for (const entry of adbDevices) {
          if (!includeOffline && entry.state !== "online") continue;
          const hotUrl = this.getHotDriverUrl(entry.deviceId);
          const driver: MobileCuaDriverKind = hotUrl ? "android_hot_http" : "adb_wire";
          const transport: MobileCuaDeviceTransport = inferMobileDeviceTransport({
            deviceId: entry.deviceId,
            kind: entry.kind,
            driver,
          });
          devicesById.set(normalizeMobileCuaDeviceId(entry.deviceId), {
            deviceId: entry.deviceId,
            name: entry.name,
            platform: "android",
            kind: entry.kind,
            transport,
            state: entry.state,
            ...(entry.model ? { model: entry.model } : {}),
            driver,
          });
        }
      } catch {
        // ADB server not running -> continue gracefully
      }
    }

    if (wantIos) {
      const [sims, reals] = await Promise.all([
        this.iosCli.listSimulators({ includeOffline, signal: opts?.signal }).catch(() => []),
        this.iosCli.listDevicectlDevices({ includeOffline, signal: opts?.signal }).catch(() => []),
      ]);
      for (const dev of [...sims, ...reals]) {
        const normId = normalizeMobileCuaDeviceId(dev.deviceId);
        const existing = devicesById.get(normId);
        if (existing && shouldSkipIosDeviceOverwrite(existing, dev)) {
          continue;
        }
        const hotUrl = this.getHotDriverUrl(dev.deviceId);
        const driver: MobileCuaDriverKind = hotUrl ? "ios_wda_http" : dev.driver;
        const transport =
          hotUrl
            ? "hot_http"
            : dev.transport ?? inferMobileDeviceTransport({ deviceId: dev.deviceId, kind: dev.kind, driver });
        devicesById.set(normId, {
          ...dev,
          transport,
          driver,
        });
      }
    }

    if (wantHarmony) {
      const harmonyDevices = await this.harmonyHdc
        .listDevices({ includeOffline, signal: opts?.signal })
        .catch(() => []);
      for (const dev of harmonyDevices) {
        const normId = normalizeMobileCuaDeviceId(dev.deviceId);
        if (devicesById.has(normId)) continue;
        const cachedLayoutSize = this.harmonyScreenSizeCache.get(normId);
        const transport =
          dev.transport ??
          inferMobileDeviceTransport({
            deviceId: dev.deviceId,
            kind: dev.kind,
            driver: dev.driver,
          });
        devicesById.set(normId, {
          ...dev,
          transport,
          ...(cachedLayoutSize ? { screenSize: cachedLayoutSize } : {}),
          ...(dev.foregroundApp
            ? { foregroundSensitiveCategory: classifyMobileSensitiveApp(dev.foregroundApp) }
            : {}),
        });
      }
    }

    // Also probe any explicitly configured loopback hotDriverUrls that weren't discovered via ADB/simctl
    for (const [deviceId, rawUrl] of Object.entries(policy.hotDriverUrls ?? {})) {
      const normId = normalizeMobileCuaDeviceId(deviceId);
      if (devicesById.has(normId)) continue;
      const rule = policy.allowlistDevices.find(
        (r) => normalizeMobileCuaDeviceId(r.deviceId) === normId,
      );
      const inferredPlatform =
        rule?.platform ??
        (normId.includes("ios") || normId.includes("iphone") || normId.includes("ipad")
          ? "ios"
          : "android");
      if (opts?.platform && opts.platform !== inferredPlatform) continue;
      // Validate loopback URL strictly before probing!
      assertLoopbackMobileDriverUrl(rawUrl);
      const inferredKind =
        rule?.kind ??
        (inferredPlatform === "ios"
          ? normId.includes("sim")
            ? "simulator"
            : "real"
          : normId.startsWith("emulator-")
            ? "emulator"
            : "real");
      try {
        if (inferredPlatform === "ios") {
          const wda = this.getWdaClient(deviceId, rawUrl);
          const st = await wda.status({ timeoutMs: 2_000, signal: opts?.signal });
          const appInfo = await wda.activeAppInfo({ timeoutMs: 1_500, signal: opts?.signal });
          const fg = appInfo.bundleId;
          devicesById.set(normId, {
            deviceId,
            name: rule?.label ?? st.device ?? deviceId,
            platform: "ios",
            kind: inferredKind,
            transport: "hot_http",
            state: st.ready ? "online" : "offline",
            ...(st.osVersion ? { osVersion: st.osVersion } : {}),
            ...(fg ? { foregroundApp: fg, foregroundSensitiveCategory: classifyMobileSensitiveApp(fg) } : {}),
            driver: "ios_wda_http",
          });
        } else {
          const hot = this.getAndroidHotClient(deviceId, rawUrl);
          const st = await hot.status({ timeoutMs: 2_000, signal: opts?.signal });
          const fg = st.foregroundApp;
          devicesById.set(normId, {
            deviceId,
            name: rule?.label ?? deviceId,
            platform: "android",
            kind: inferredKind,
            transport: "hot_http",
            state: st.ready ? "online" : "offline",
            ...(st.screenSize ? { screenSize: st.screenSize } : {}),
            ...(fg ? { foregroundApp: fg, foregroundSensitiveCategory: classifyMobileSensitiveApp(fg) } : {}),
            driver: "android_hot_http",
          });
        }
      } catch {
        if (includeOffline) {
          devicesById.set(normId, {
            deviceId,
            name: rule?.label ?? deviceId,
            platform: inferredPlatform,
            kind: inferredKind,
            transport: "hot_http",
            state: "offline",
            driver: inferredPlatform === "ios" ? "ios_wda_http" : "android_hot_http",
          });
        }
      }
    }

    return [...devicesById.values()];
  }

  /**
   * Targeted single-platform device probe so re-validating a known device never triggers
   * unrelated OS toolchains (e.g. probing an Android serial never spawns `simctl`/`devicectl`/`hdc`).
   */
  public async probeDevice(
    deviceId: string,
    opts?: { hint?: MobileCuaDeviceInfo; signal?: AbortSignal },
  ): Promise<MobileCuaDeviceInfo | undefined> {
    const norm = normalizeMobileCuaDeviceId(deviceId);
    let targetPlatform: MobileCuaPlatform | undefined = opts?.hint?.platform;

    if (!targetPlatform) {
      const policy = this.getPolicy();
      const allowRule = policy.allowlistDevices.find(
        (r) => normalizeMobileCuaDeviceId(r.deviceId) === norm,
      );
      if (allowRule?.platform) {
        targetPlatform = allowRule.platform;
      } else if (norm.startsWith("emulator-")) {
        targetPlatform = "android";
      } else if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(norm)) {
        targetPlatform = "ios";
      }
    }

    if (!targetPlatform) {
      return undefined;
    }

    const list = await this.listDevices({
      platform: targetPlatform,
      includeOffline: true,
      signal: opts?.signal,
    });
    return list.find((d) => normalizeMobileCuaDeviceId(d.deviceId) === norm);
  }

  private cacheIosLogicalScreenSize(
    deviceId: string,
    logical: MobileCuaScreenSize,
    rawPhysicalSize?: MobileCuaImageSize,
  ): MobileCuaScreenSize {
    const key = normalizeMobileCuaDeviceId(deviceId);
    const existing = this.iosLogicalScreenSizeCache.get(key);
    let density = logical.density ?? existing?.density;
    if (!density && rawPhysicalSize && logical.width > 0 && rawPhysicalSize.width >= logical.width) {
      const ratio = rawPhysicalSize.width / logical.width;
      const rounded = Math.round(ratio);
      if (rounded >= 1 && rounded <= 4 && Math.abs(ratio - rounded) <= 0.15) {
        density = rounded;
      }
    }
    const merged: MobileCuaScreenSize = {
      width: logical.width,
      height: logical.height,
      ...(density ? { density } : {}),
    };
    this.iosLogicalScreenSizeCache.set(key, merged);
    return merged;
  }

  private async resolveIosSimulatorLogicalScreenSize(
    device: MobileCuaDeviceInfo,
    opts?: { rawPhysicalSize?: MobileCuaImageSize; signal?: AbortSignal },
  ): Promise<MobileCuaScreenSize | undefined> {
    const key = normalizeMobileCuaDeviceId(device.deviceId);
    const cached = this.iosLogicalScreenSizeCache.get(key);
    const rawPhys = opts?.rawPhysicalSize;

    if (cached) {
      const orientationFlipped =
        rawPhys !== undefined &&
        cached.width !== cached.height &&
        rawPhys.width !== rawPhys.height &&
        (cached.width > cached.height) !== (rawPhys.width > rawPhys.height);
      if (!orientationFlipped) {
        return rawPhys ? this.cacheIosLogicalScreenSize(device.deviceId, cached, rawPhys) : cached;
      }
      // Device rotated between portrait and landscape: refresh via idb or transpose cached logical size
      if (this.iosCli.hasIdb()) {
        try {
          const idbRaw = await this.iosCli.idbDescribeAll(device.deviceId, {
            timeoutMs: 5_000,
            signal: opts?.signal,
          });
          const extracted = extractIosLogicalScreenSizeFromTree(idbRaw);
          if (extracted) {
            return this.cacheIosLogicalScreenSize(device.deviceId, extracted, rawPhys);
          }
        } catch {
          // Fall through to transposed logical dimensions
        }
      }
      return this.cacheIosLogicalScreenSize(
        device.deviceId,
        {
          width: cached.height,
          height: cached.width,
          ...(cached.density ? { density: cached.density } : {}),
        },
        rawPhys,
      );
    }

    if (this.iosCli.hasIdb()) {
      try {
        const idbRaw = await this.iosCli.idbDescribeAll(device.deviceId, {
          timeoutMs: 5_000,
          signal: opts?.signal,
        });
        const extracted = extractIosLogicalScreenSizeFromTree(idbRaw);
        if (extracted) {
          return this.cacheIosLogicalScreenSize(device.deviceId, extracted, rawPhys);
        }
      } catch {
        // Fall through to pixel-ratio inference when available
      }
    }

    if (rawPhys) {
      const inferred = inferIosLogicalScreenSizeFromPhysicalPixels(rawPhys, device.name);
      return this.cacheIosLogicalScreenSize(device.deviceId, inferred, rawPhys);
    }

    return device.screenSize;
  }

  private async resolveAndroidScreenSize(
    device: MobileCuaDeviceInfo,
    opts?: { rawImageSizePx?: MobileCuaScreenSize; signal?: AbortSignal },
  ): Promise<MobileCuaScreenSize | undefined> {
    const key = normalizeMobileCuaDeviceId(device.deviceId);
    if (opts?.rawImageSizePx && opts.rawImageSizePx.width > 0 && opts.rawImageSizePx.height > 0) {
      this.androidScreenSizeCache.set(key, opts.rawImageSizePx);
      return opts.rawImageSizePx;
    }
    const cached = this.androidScreenSizeCache.get(key);
    if (cached) return cached;
    if (device.screenSize && device.screenSize.width > 0 && device.screenSize.height > 0) {
      this.androidScreenSizeCache.set(key, device.screenSize);
      return device.screenSize;
    }
    const wmOut = await this.adbWire
      .shell(device.deviceId, "wm size", { timeoutMs: 2_000, signal: opts?.signal })
      .catch(() => "");
    const parsed = parseAndroidWmSize(wmOut);
    if (parsed) {
      this.androidScreenSizeCache.set(key, parsed);
      return parsed;
    }
    return undefined;
  }

  public async getScreenSize(
    device: MobileCuaDeviceInfo,
    opts?: { signal?: AbortSignal },
  ): Promise<MobileCuaScreenSize | undefined> {
    if (device.screenSize) return device.screenSize;
    if (device.platform === "ios") {
      const hotUrl = this.getHotDriverUrl(device.deviceId);
      if (hotUrl) {
        const wda = this.getWdaClient(device.deviceId, hotUrl);
        const size = await wda.windowSize({ signal: opts?.signal });
        if (size) {
          return this.cacheIosLogicalScreenSize(device.deviceId, size);
        }
        return undefined;
      }
      if (device.kind === "simulator") {
        return this.resolveIosSimulatorLogicalScreenSize(device, { signal: opts?.signal });
      }
    }
    if (device.platform === "android") {
      return this.resolveAndroidScreenSize(device, { signal: opts?.signal });
    }
    return undefined;
  }

  public async getForegroundApp(
    device: MobileCuaDeviceInfo,
    opts?: { signal?: AbortSignal },
  ): Promise<string | undefined> {
    const hotUrl = this.getHotDriverUrl(device.deviceId);
    if (device.platform === "harmony") {
      try {
        const live = await this.harmonyHdc.getForegroundApp(device.deviceId, {
          signal: opts?.signal,
        });
        return live ?? device.foregroundApp;
      } catch {
        return device.foregroundApp;
      }
    }
    if (device.platform === "ios") {
      if (hotUrl) {
        const wda = this.getWdaClient(device.deviceId, hotUrl);
        const info = await wda.activeAppInfo({ signal: opts?.signal });
        return info.bundleId;
      }
      return device.foregroundApp;
    }
    if (hotUrl) {
      const hot = this.getAndroidHotClient(device.deviceId, hotUrl);
      return hot.foreground({ signal: opts?.signal });
    }
    try {
      const out = await this.adbWire.shell(
        device.deviceId,
        "dumpsys window displays | grep -E 'mCurrentFocus|mFocusedApp' || dumpsys activity activities | grep -E 'mResumedActivity|topResumedActivity'",
        { timeoutMs: 5_000, signal: opts?.signal },
      );
      return parseAndroidForegroundFromDumpsys(out);
    } catch {
      return device.foregroundApp;
    }
  }

  public async captureTree(
    device: MobileCuaDeviceInfo,
    opts?: { signal?: AbortSignal },
  ): Promise<MobileCuaBackendSnapshotPayload> {
    const hotUrl = this.getHotDriverUrl(device.deviceId);
    if (device.platform === "harmony") {
      const [dumped, liveFg] = await Promise.all([
        this.harmonyHdc.dumpLayout(device.deviceId, { signal: opts?.signal }),
        this.getForegroundApp(device, opts),
      ]);
      const fg = pickPreferredHarmonyForeground(dumped.foregroundApp, liveFg);
      const layoutScreenSize = dumped.screenSize;
      if (layoutScreenSize) {
        this.harmonyScreenSizeCache.set(
          normalizeMobileCuaDeviceId(device.deviceId),
          layoutScreenSize,
        );
      }
      const effectiveScreenSize =
        layoutScreenSize ??
        this.harmonyScreenSizeCache.get(normalizeMobileCuaDeviceId(device.deviceId)) ??
        device.screenSize;
      return {
        driverUsed: "harmony_hdc",
        ...(fg ? { foregroundApp: fg } : {}),
        ...(effectiveScreenSize ? { screenSize: effectiveScreenSize } : {}),
        harmonyLayoutRaw: dumped.layout,
      };
    }
    if (device.platform === "ios") {
      if (hotUrl) {
        const wda = this.getWdaClient(device.deviceId, hotUrl);
        const [source, appInfo, screenSize] = await Promise.all([
          wda.source({ signal: opts?.signal }),
          wda.activeAppInfo({ signal: opts?.signal }),
          wda.windowSize({ signal: opts?.signal }),
        ]);
        return {
          driverUsed: "ios_wda_http",
          ...(appInfo.bundleId ? { foregroundApp: appInfo.bundleId } : {}),
          ...(screenSize ? { screenSize } : {}),
          iosTreeRaw: source,
        };
      }
      const idbRaw = await this.iosCli.idbDescribeAll(device.deviceId, { signal: opts?.signal });
      const extractedLogicalSize = extractIosLogicalScreenSizeFromTree(idbRaw);
      const cachedLogicalSize = extractedLogicalSize
        ? this.cacheIosLogicalScreenSize(device.deviceId, extractedLogicalSize)
        : this.iosLogicalScreenSizeCache.get(normalizeMobileCuaDeviceId(device.deviceId));
      return {
        driverUsed: "ios_idb",
        ...(cachedLogicalSize ? { screenSize: cachedLogicalSize } : {}),
        iosTreeRaw: idbRaw,
      };
    }

    // Android
    if (hotUrl) {
      const hot = this.getAndroidHotClient(device.deviceId, hotUrl);
      const hier = await hot.hierarchy({ signal: opts?.signal });
      return {
        driverUsed: "android_hot_http",
        ...(hier.foregroundApp ? { foregroundApp: hier.foregroundApp } : {}),
        ...(hier.xml ? { androidXml: hier.xml } : {}),
        ...(hier.nodes !== undefined ? { nodes: hier.nodes } : {}),
      };
    }

    const [xml, wmOut, fg] = await Promise.all([
      this.adbWire.dumpUiXml(device.deviceId, { signal: opts?.signal }),
      this.adbWire.shell(device.deviceId, "wm size", { timeoutMs: 3_000, signal: opts?.signal }).catch(() => ""),
      this.getForegroundApp(device, opts),
    ]);
    const screenSize = parseAndroidWmSize(wmOut) ?? device.screenSize;
    if (screenSize) {
      this.androidScreenSizeCache.set(normalizeMobileCuaDeviceId(device.deviceId), screenSize);
    }
    return {
      driverUsed: "adb_wire",
      ...(fg ? { foregroundApp: fg } : {}),
      ...(screenSize ? { screenSize } : {}),
      androidXml: xml,
    };
  }

  public async captureScreenshot(
    device: MobileCuaDeviceInfo,
    opts: {
      format: "jpeg" | "png";
      quality?: number;
      maxWidth?: number;
      inlineImage?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<MobileCuaBackendScreenshotPayload> {
    const hotUrl = this.getHotDriverUrl(device.deviceId);
    if (device.platform === "harmony") {
      const [shot, fg] = await Promise.all([
        this.harmonyHdc.screenshot(device.deviceId, {
          format: opts.format,
          maxBytes: MOBILE_CUA_MAX_SCREENSHOT_BYTES,
          signal: opts.signal,
        }),
        this.getForegroundApp(device, opts),
      ]);
      const compacted = await compactMobileScreenshotBuffer(shot.data, shot.mimeType, {
        format: opts.format,
        quality: opts.quality,
        maxWidth: opts.maxWidth,
        inlineImage: opts.inlineImage,
        signal: opts.signal,
        transcode: this.transcodeImage,
      });
      const cachedScreenSize =
        this.harmonyScreenSizeCache.get(normalizeMobileCuaDeviceId(device.deviceId)) ??
        device.screenSize;
      return {
        driverUsed: "harmony_hdc",
        ...(fg ? { foregroundApp: fg } : {}),
        mimeType: compacted.mimeType,
        data: compacted.data,
        ...(cachedScreenSize ? { screenSize: cachedScreenSize } : {}),
      };
    }
    if (device.platform === "ios") {
      if (hotUrl) {
        const wda = this.getWdaClient(device.deviceId, hotUrl);
        const [b64, appInfo, screenSize] = await Promise.all([
          wda.screenshot({ signal: opts.signal }),
          wda.activeAppInfo({ signal: opts.signal }),
          wda.windowSize({ signal: opts.signal }),
        ]);
        const compacted = await compactMobileScreenshotBuffer(
          Buffer.from(b64, "base64"),
          "image/png",
          {
            format: opts.format,
            quality: opts.quality,
            maxWidth: opts.maxWidth,
            inlineImage: opts.inlineImage,
            signal: opts.signal,
            transcode: this.transcodeImage,
          },
        );
        return {
          driverUsed: "ios_wda_http",
          ...(appInfo.bundleId ? { foregroundApp: appInfo.bundleId } : {}),
          mimeType: compacted.mimeType,
          data: compacted.data,
          ...(screenSize ? { screenSize } : {}),
        };
      }
      if (device.kind === "simulator") {
        const shot = await this.iosCli.simctlScreenshot(device.deviceId, {
          format: opts.format,
          quality: opts.quality,
          maxWidth: opts.maxWidth,
          inlineImage: opts.inlineImage,
          signal: opts.signal,
        });
        const screenSize = await this.resolveIosSimulatorLogicalScreenSize(device, {
          rawPhysicalSize: shot.rawImageSizePx,
          signal: opts.signal,
        });
        return {
          driverUsed: "ios_simctl",
          mimeType: shot.mimeType,
          data: shot.data,
          ...(screenSize ? { screenSize } : {}),
        };
      }
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `No loopback WDA hotDriverUrl configured for iOS device "${device.deviceId}"`,
      );
    }

    // Android
    if (hotUrl) {
      const hot = this.getAndroidHotClient(device.deviceId, hotUrl);
      const [shot, fg] = await Promise.all([
        hot.screenshot({ signal: opts.signal }),
        hot.foreground({ signal: opts.signal }).catch(() => undefined),
      ]);
      const compacted = await compactMobileScreenshotBuffer(
        Buffer.from(shot.base64, "base64"),
        shot.mimeType,
        {
          format: opts.format,
          quality: opts.quality,
          maxWidth: opts.maxWidth,
          inlineImage: opts.inlineImage,
          signal: opts.signal,
          transcode: this.transcodeImage,
        },
      );
      const screenSize = await this.resolveAndroidScreenSize(device, {
        rawImageSizePx: compacted.rawImageSizePx,
        signal: opts.signal,
      });
      return {
        driverUsed: "android_hot_http",
        ...(fg ? { foregroundApp: fg } : {}),
        mimeType: compacted.mimeType,
        data: compacted.data,
        ...(screenSize ? { screenSize } : {}),
      };
    }

    const [rawPng, fg] = await Promise.all([
      this.adbWire.screencapPng(device.deviceId, {
        maxBytes: MOBILE_CUA_MAX_SCREENSHOT_BYTES,
        signal: opts.signal,
      }),
      this.getForegroundApp(device, opts),
    ]);
    const compacted = await compactMobileScreenshotBuffer(rawPng, "image/png", {
      format: opts.format,
      quality: opts.quality,
      maxWidth: opts.maxWidth,
      inlineImage: opts.inlineImage,
      signal: opts.signal,
      transcode: this.transcodeImage,
    });
    const screenSize = await this.resolveAndroidScreenSize(device, {
      rawImageSizePx: compacted.rawImageSizePx,
      signal: opts.signal,
    });
    return {
      driverUsed: "adb_wire",
      ...(fg ? { foregroundApp: fg } : {}),
      mimeType: compacted.mimeType,
      data: compacted.data,
      ...(screenSize ? { screenSize } : {}),
    };
  }

  public async executeAction(
    payload: MobileCuaBackendActionPayload,
    opts?: { signal?: AbortSignal },
  ): Promise<MobileCuaBackendActionResponse> {
    const { device, action } = payload;
    const hotUrl = this.getHotDriverUrl(device.deviceId);

    if (device.platform === "harmony") {
      await this.harmonyHdc.executeAction(device.deviceId, payload, opts);
      return { driverUsed: "harmony_hdc" };
    }

    if (device.platform === "ios") {
      if (hotUrl) {
        const wda = this.getWdaClient(device.deviceId, hotUrl);
        switch (action) {
          case "tap":
            await wda.tap(payload.x ?? 0, payload.y ?? 0, opts);
            return { driverUsed: "ios_wda_http" };
          case "double_tap":
            await wda.doubleTap(payload.x ?? 0, payload.y ?? 0, opts);
            return { driverUsed: "ios_wda_http" };
          case "long_press":
            await wda.longPress(payload.x ?? 0, payload.y ?? 0, payload.durationMs ?? 800, opts);
            return { driverUsed: "ios_wda_http" };
          case "swipe":
            await wda.swipe(
              payload.x ?? 0,
              payload.y ?? 0,
              payload.endX ?? 0,
              payload.endY ?? 0,
              payload.durationMs ?? 300,
              opts,
            );
            return { driverUsed: "ios_wda_http" };
          case "type_text":
            await wda.typeText(payload.text ?? "", opts);
            return { driverUsed: "ios_wda_http" };
          case "press_key": {
            await wda.pressKey(payload.key ?? "", opts);
            return { driverUsed: "ios_wda_http" };
          }
          case "home":
            await wda.pressButton("home", opts);
            return { driverUsed: "ios_wda_http" };
          case "back": {
            // iOS edge-swipe back gesture
            const height = device.screenSize?.height ?? 844;
            const width = device.screenSize?.width ?? 390;
            await wda.swipe(5, Math.round(height / 2), Math.round(width * 0.7), Math.round(height / 2), 250, opts);
            return { driverUsed: "ios_wda_http" };
          }
          case "launch_app":
            await wda.launchApp(payload.appId!, opts);
            return { driverUsed: "ios_wda_http" };
          case "stop_app":
            await wda.terminateApp(payload.appId!, opts);
            return { driverUsed: "ios_wda_http" };
          case "open_url":
            await wda.openUrl(payload.url!, opts);
            return { driverUsed: "ios_wda_http" };
        }
      }

      // Fallback to macOS simctl for app lifecycle & open_url on simulators,
      // and `idb` (`ios_idb`) for UI interactions when no loopback WDA hotDriverUrl is configured.
      if (device.kind === "simulator") {
        if (action === "launch_app") {
          await this.iosCli.simctlLaunchApp(device.deviceId, payload.appId!, opts);
          return { driverUsed: "ios_simctl" };
        }
        if (action === "stop_app") {
          await this.iosCli.simctlTerminateApp(device.deviceId, payload.appId!, opts);
          return { driverUsed: "ios_simctl" };
        }
        if (action === "open_url") {
          await this.iosCli.simctlOpenUrl(device.deviceId, payload.url!, opts);
          return { driverUsed: "ios_simctl" };
        }

        if (this.iosCli.hasIdb()) {
          switch (action) {
            case "tap":
              await this.iosCli.idbTap(device.deviceId, payload.x ?? 0, payload.y ?? 0, opts);
              return { driverUsed: "ios_idb" };
            case "double_tap":
              await this.iosCli.idbDoubleTap(device.deviceId, payload.x ?? 0, payload.y ?? 0, opts);
              return { driverUsed: "ios_idb" };
            case "long_press": {
              const durationSec = Math.max(0.1, Math.min(5, (payload.durationMs ?? 800) / 1000));
              await this.iosCli.idbTap(device.deviceId, payload.x ?? 0, payload.y ?? 0, {
                ...opts,
                durationSec,
              });
              return { driverUsed: "ios_idb" };
            }
            case "swipe": {
              const durationSec = Math.max(0.05, Math.min(5, (payload.durationMs ?? 300) / 1000));
              await this.iosCli.idbSwipe(
                device.deviceId,
                payload.x ?? 0,
                payload.y ?? 0,
                payload.endX ?? payload.x ?? 0,
                payload.endY ?? payload.y ?? 0,
                { ...opts, durationSec },
              );
              return { driverUsed: "ios_idb" };
            }
            case "type_text":
              await this.iosCli.idbTypeText(device.deviceId, payload.text ?? "", opts);
              return { driverUsed: "ios_idb" };
            case "home":
              await this.iosCli.idbPressButton(device.deviceId, "HOME", opts);
              return { driverUsed: "ios_idb" };
            case "back": {
              // iOS edge-swipe back gesture
              const height = device.screenSize?.height ?? 844;
              const width = device.screenSize?.width ?? 390;
              await this.iosCli.idbSwipe(
                device.deviceId,
                5,
                Math.round(height / 2),
                Math.round(width * 0.7),
                Math.round(height / 2),
                { ...opts, durationSec: 0.25 },
              );
              return { driverUsed: "ios_idb" };
            }
            case "press_key": {
              const rawKey = (payload.key ?? "").trim();
              const lowerKey = rawKey.toLowerCase();
              const buttonMap: Record<string, IosIdbButton> = {
                home: "HOME",
                lock: "LOCK",
                power: "LOCK",
                side_button: "SIDE_BUTTON",
                siri: "SIRI",
                apple_pay: "APPLE_PAY",
              };
              const mappedButton = buttonMap[lowerKey];
              if (mappedButton) {
                await this.iosCli.idbPressButton(device.deviceId, mappedButton, opts);
                return { driverUsed: "ios_idb" };
              }
              const hidCode =
                IOS_IDB_HID_KEYCODES[lowerKey] ??
                (/^\d+$/.test(rawKey) ? Number.parseInt(rawKey, 10) : Number.NaN);
              if (Number.isInteger(hidCode) && hidCode > 0) {
                await this.iosCli.idbPressKey(device.deviceId, hidCode, opts);
                return { driverUsed: "ios_idb" };
              }
              if (rawKey.length === 1) {
                await this.iosCli.idbTypeText(device.deviceId, rawKey, opts);
                return { driverUsed: "ios_idb" };
              }
              throw new MobileCuaError("UNSUPPORTED_ACTION", `Unknown iOS key "${payload.key}"`);
            }
          }
        }
      }

      // Physical iOS devices without WDA: native `xcrun devicectl device process launch/terminate`
      if (device.kind === "real") {
        if (action === "launch_app") {
          await this.iosCli.devicectlLaunchApp(device.deviceId, payload.appId!, opts);
          return { driverUsed: "ios_devicectl" };
        }
        if (action === "stop_app") {
          await this.iosCli.devicectlTerminateApp(device.deviceId, payload.appId!, opts);
          return { driverUsed: "ios_devicectl" };
        }
      }

      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `Action "${action}" on iOS device "${device.deviceId}" requires a loopback WDA hotDriverUrl${device.kind === "simulator" ? " or installed idb CLI" : ""}`,
      );
    }

    // Android hot HTTP server when configured
    if (hotUrl) {
      const hot = this.getAndroidHotClient(device.deviceId, hotUrl);
      await hot.action(
        {
          action,
          ...(payload.x !== undefined ? { x: payload.x } : {}),
          ...(payload.y !== undefined ? { y: payload.y } : {}),
          ...(payload.endX !== undefined ? { endX: payload.endX } : {}),
          ...(payload.endY !== undefined ? { endY: payload.endY } : {}),
          ...(payload.durationMs !== undefined ? { durationMs: payload.durationMs } : {}),
          ...(payload.text !== undefined ? { text: payload.text } : {}),
          ...(payload.key !== undefined ? { key: payload.key } : {}),
          ...(payload.appId !== undefined ? { appId: payload.appId } : {}),
          ...(payload.url !== undefined ? { url: payload.url } : {}),
        },
        opts,
      );
      return { driverUsed: "android_hot_http" };
    }

    // Android optional binary scrcpy hot channel (`NOUS_SCRCPY_SERVER_PATH`) with
    // transparent fallback to `adb_wire` on any error or unsupported action
    const serial = device.deviceId;
    const x = Math.round(payload.x ?? 0);
    const y = Math.round(payload.y ?? 0);

    const scrcpyHandled = await this.tryExecuteViaAndroidScrcpy(device, payload, {
      x,
      y,
      signal: opts?.signal,
    });
    if (scrcpyHandled) {
      return { driverUsed: "android_scrcpy" };
    }

    // Android zero-spawn ADB wire protocol!
    switch (action) {
      case "tap":
        await this.adbWire.shell(serial, `input tap ${x} ${y}`, opts);
        return { driverUsed: "adb_wire" };
      case "double_tap":
        await this.adbWire.shell(serial, `input tap ${x} ${y} && input tap ${x} ${y}`, opts);
        return { driverUsed: "adb_wire" };
      case "long_press": {
        const dur = Math.max(200, Math.min(5_000, Math.round(payload.durationMs ?? 800)));
        await this.adbWire.shell(serial, `input swipe ${x} ${y} ${x} ${y} ${dur}`, opts);
        return { driverUsed: "adb_wire" };
      }
      case "swipe": {
        const ex = Math.round(payload.endX ?? x);
        const ey = Math.round(payload.endY ?? y);
        const dur = Math.max(50, Math.min(5_000, Math.round(payload.durationMs ?? 300)));
        await this.adbWire.shell(serial, `input swipe ${x} ${y} ${ex} ${ey} ${dur}`, opts);
        return { driverUsed: "adb_wire" };
      }
      case "type_text": {
        const escaped = escapeAdbShellSingleQuoted(escapeAdbInputText(payload.text ?? ""));
        await this.adbWire.shell(serial, `input text ${escaped}`, opts);
        return { driverUsed: "adb_wire" };
      }
      case "press_key": {
        const rawKey = (payload.key ?? "").trim().toLowerCase();
        const code = ANDROID_KEYCODES[rawKey] ?? Number.parseInt(rawKey, 10);
        if (!Number.isInteger(code) || code <= 0) {
          throw new MobileCuaError("UNSUPPORTED_ACTION", `Unknown Android key "${payload.key}"`);
        }
        await this.adbWire.shell(serial, `input keyevent ${code}`, opts);
        return { driverUsed: "adb_wire" };
      }
      case "back":
        await this.adbWire.shell(serial, "input keyevent 4", opts);
        return { driverUsed: "adb_wire" };
      case "home":
        await this.adbWire.shell(serial, "input keyevent 3", opts);
        return { driverUsed: "adb_wire" };
      case "launch_app": {
        const pkg = escapeAdbShellSingleQuoted(payload.appId!);
        await this.adbWire.shell(
          serial,
          `monkey -p ${pkg} -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1`,
          opts,
        );
        return { driverUsed: "adb_wire" };
      }
      case "stop_app": {
        const pkg = escapeAdbShellSingleQuoted(payload.appId!);
        await this.adbWire.shell(serial, `am force-stop ${pkg}`, opts);
        return { driverUsed: "adb_wire" };
      }
      case "open_url": {
        const safeUrl = assertSafeMobileOpenUrl(payload.url!);
        await this.adbWire.shell(
          serial,
          `am start -a android.intent.action.VIEW -d ${escapeAdbShellSingleQuoted(safeUrl)}`,
          opts,
        );
        return { driverUsed: "adb_wire" };
      }
    }
  }

  private async tryExecuteViaAndroidScrcpy(
    device: MobileCuaDeviceInfo,
    payload: MobileCuaBackendActionPayload,
    ctx: { x: number; y: number; signal?: AbortSignal },
  ): Promise<boolean> {
    const action = payload.action;
    if (action === "launch_app" || action === "stop_app" || action === "open_url") {
      return false;
    }

    const scrcpy = this.getAndroidScrcpyDriver(device);
    if (!scrcpy || (!scrcpy.isConnected() && !scrcpy.isAvailable())) {
      return false;
    }

    const key = normalizeMobileCuaDeviceId(device.deviceId);
    let knownSize = this.androidScreenSizeCache.get(key) ?? device.screenSize;
    if (
      !knownSize &&
      (action === "tap" || action === "double_tap" || action === "long_press" || action === "swipe")
    ) {
      const wmOut = await this.adbWire
        .shell(device.deviceId, "wm size", { timeoutMs: 2_000, signal: ctx.signal })
        .catch(() => "");
      const parsed = parseAndroidWmSize(wmOut);
      if (parsed) {
        this.androidScreenSizeCache.set(key, parsed);
        knownSize = parsed;
      }
    }
    if (knownSize) {
      scrcpy.setScreenSize(knownSize.width, knownSize.height);
    }

    const rpcOpts = { signal: ctx.signal };
    try {
      switch (action) {
        case "tap":
          await scrcpy.tap(ctx.x, ctx.y, rpcOpts);
          return true;
        case "double_tap":
          await scrcpy.doubleTap(ctx.x, ctx.y, rpcOpts);
          return true;
        case "long_press": {
          const dur = Math.max(200, Math.min(5_000, Math.round(payload.durationMs ?? 800)));
          await scrcpy.longPress(ctx.x, ctx.y, dur, rpcOpts);
          return true;
        }
        case "swipe": {
          const ex = Math.round(payload.endX ?? ctx.x);
          const ey = Math.round(payload.endY ?? ctx.y);
          const dur = Math.max(50, Math.min(5_000, Math.round(payload.durationMs ?? 300)));
          await scrcpy.swipe(ctx.x, ctx.y, ex, ey, dur, rpcOpts);
          return true;
        }
        case "type_text":
          await scrcpy.typeText(payload.text ?? "", rpcOpts);
          return true;
        case "press_key": {
          const rawKey = (payload.key ?? "").trim().toLowerCase();
          const code = ANDROID_KEYCODES[rawKey] ?? Number.parseInt(rawKey, 10);
          if (!Number.isInteger(code) || code <= 0) {
            throw new MobileCuaError("UNSUPPORTED_ACTION", `Unknown Android key "${payload.key}"`);
          }
          await scrcpy.pressKey(code, rpcOpts);
          return true;
        }
        case "back":
          await scrcpy.pressKey(ANDROID_KEYCODES.back!, rpcOpts);
          return true;
        case "home":
          await scrcpy.pressKey(ANDROID_KEYCODES.home!, rpcOpts);
          return true;
        default:
          return false;
      }
    } catch (err) {
      if (ctx.signal?.aborted) throw err;
      if (err instanceof MobileCuaError && err.code === "UNSUPPORTED_ACTION") {
        throw err;
      }
      // Transparent zero-regression fallback to `adb_wire`
      return false;
    }
  }
}

interface StoredSnapshotRecord {
  snapshotId: string;
  deviceId: string;
  tree: MobileCuaElementNode[];
  nodesByRef: Map<string, MobileCuaElementNode>;
  screenSize?: MobileCuaScreenSize;
  capturedAt: number;
  interactiveOnly: boolean;
  maxDepth: number;
  result: MobileCuaSnapshotResult;
  dirty?: boolean;
}

interface StoredScreenshotRecord {
  screenshotId: string;
  imageSizePx?: MobileCuaImageSize;
  screenSize?: MobileCuaScreenSize;
}

export interface MobileCuaBridgeOptions {
  policy?: MobileCuaPolicyInput;
  backend?: MobileCuaDriverBackend;
  adbWire?: AdbWireClient;
  iosCli?: IosCliAdapter;
  harmonyHdc?: HarmonyHdcAdapter;
  fetchImpl?: typeof fetch;
  transcodeImage?: MobileImageTranscodeFn;
  env?: NodeJS.ProcessEnv;
  scrcpyServerPath?: string | null;
  scrcpyServerVersion?: string;
  createScrcpyDriver?: (opts: {
    serial: string;
    screenSize?: MobileCuaScreenSize;
  }) => AndroidScrcpyHotDriver;
  /** TTL (ms) for discovered device metadata cache (default 12_000 ms; 0 disables). */
  deviceCacheTtlMs?: number;
  /** Short-TTL (ms) for read-only snapshot cache (`0` disables; defaults to 2_500 ms general / 4_000 ms for `harmony_hdc`). */
  snapshotCacheTtlMs?: number;
  /** Throttle interval (ms) for redundant foreground app checks on rapid actions (default 1_500 ms). */
  foregroundThrottleMs?: number;
  /** Idle eviction TTL (ms) for opt-in persistent `replSessionId` Workers (default 180_000 ms / 3 min). */
  replIdleTtlMs?: number;
  /** Maximum concurrent persistent `replSessionId` Workers pooled by this bridge (default 8). */
  replMaxWorkers?: number;
  /** Optional clock override for deterministic cache TTL tests. */
  now?: () => number;
}

const DEFAULT_DEVICE_CACHE_TTL_MS = 12_000;
const DEFAULT_SNAPSHOT_CACHE_TTL_MS = 2_500;
const HARMONY_HDC_SNAPSHOT_CACHE_TTL_MS = 4_000;
const MAX_SNAPSHOT_CACHE_ENTRIES = 64;
const DEFAULT_FOREGROUND_THROTTLE_MS = 1_500;

const APP_SWITCHING_ACTIONS = new Set<MobileCuaActionParams["action"]>([
  "launch_app",
  "stop_app",
  "open_url",
  "home",
  "back",
]);

const DEVICE_CACHE_INVALIDATING_ERRORS = new Set<MobileCuaErrorCode>([
  "DEVICE_NOT_FOUND",
  "DEVICE_OFFLINE",
  "DEVICE_UNAUTHORIZED",
  "DRIVER_UNAVAILABLE",
]);

const FATAL_SCRIPT_ERROR_CODES = new Set<MobileCuaErrorCode>([
  "MOBILE_CUA_DISABLED",
  "DEVICE_NOT_FOUND",
  "DEVICE_OFFLINE",
  "DEVICE_UNAUTHORIZED",
  "DEVICE_DENYLISTED",
  "DEVICE_NOT_ALLOWLISTED",
  "DEVICE_PROTECTED",
  "POLICY_ESCALATION_REQUIRED",
  "REAL_DEVICE_NOT_ALLOWED",
  "APP_DENYLISTED",
  "APP_NOT_ALLOWLISTED",
  "PASSWORD_FIELD_BLOCKED",
  "INSECURE_TRANSPORT_BLOCKED",
  "INSECURE_DRIVER_URL_BLOCKED",
  "SCRIPT_TIMEOUT",
  "SCRIPT_MAX_OPS_EXCEEDED",
]);

function isRecoverableFinalSnapshotError(err: unknown): boolean {
  if (err instanceof MobileCuaError) {
    if (FATAL_SCRIPT_ERROR_CODES.has(err.code)) return false;
    if (err.code === "DRIVER_UNAVAILABLE") return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /could not get idle state|idle state|timed?\s*out|timeout|uiautomator/i.test(msg);
}

function scrubSensitiveString(text: string, typedSecrets: readonly string[]): string {
  let out = redactBrowserText(text);
  const sorted = [...new Set(typedSecrets.filter((s) => s.length >= 2))].sort(
    (a, b) => b.length - a.length,
  );
  for (const secret of sorted) {
    if (out.includes(secret)) {
      out = out.split(secret).join(`[redacted text, ${secret.length} chars]`);
    }
  }
  return out;
}

export interface MobileCuaStreamCallbacks {
  onFrame: (frame: MobileCuaStreamFrameEvent) => void;
  onClosed: (event: MobileCuaStreamClosedEvent) => void;
}

interface ActiveMobileStream {
  streamId: string;
  deviceId: string;
  device: MobileCuaDeviceInfo;
  params: MobileCuaStreamStartParams;
  callbacks: MobileCuaStreamCallbacks;
  minFrameIntervalMs: number;
  lastSentSeq: number;
  lastAckedSeq: number;
  lastFrameSentAt: number;
  inFlight: boolean;
  stopped: boolean;
  pendingTimer: NodeJS.Timeout | null;
  abortController: AbortController;
  cleanupExternalAbort?: () => void;
}

interface CachedDeviceEntry {
  device: MobileCuaDeviceInfo;
  cachedAt: number;
  foregroundCheckedAt: number;
}

interface CachedSnapshotEntry {
  deviceKey: string;
  result: MobileCuaSnapshotResult;
  cachedAt: number;
  ttlMs: number;
  driverUsed: MobileCuaDriverKind;
  foregroundApp?: string;
}

function serializeSnapshotFilterKey(filter: MobileCuaSnapshotParams["filter"]): string {
  if (!filter) return "";
  return JSON.stringify({
    accessibilityId: filter.accessibilityId ?? null,
    maxNodes: filter.maxNodes ?? null,
    resourceId: filter.resourceId ?? null,
    role: filter.role ?? null,
    textContains: filter.textContains ?? null,
  });
}

function buildSnapshotCacheKey(
  deviceId: string,
  params: Pick<MobileCuaSnapshotParams, "interactiveOnly" | "maxDepth" | "filter">,
): string {
  return `${normalizeMobileCuaDeviceId(deviceId)}\0${params.interactiveOnly ? "1" : "0"}\0${params.maxDepth}\0${serializeSnapshotFilterKey(params.filter)}`;
}

function computeMobilePolicyRevision(policy: MobileCuaPolicy, generation: number): string {
  const hash = createHash("sha256")
    .update(JSON.stringify(policy))
    .digest("hex")
    .slice(0, 12);
  return `mpol_${generation}_${hash}`;
}

/**
 * Node-side Mobile CUA Bridge managing device discovery, policy enforcement,
 * per-device non-reentrant locking, `@mN` snapshot freshness, password redaction,
 * sandboxed Code-Mode `script(...)` execution, 0-LLM compiled flows, and strict
 * real-`ack` live screen streaming.
 */
export class MobileCuaBridge {
  private policy: MobileCuaPolicy;
  private policyGeneration = 1;
  private policyRevision: string;
  private readonly backend: MobileCuaDriverBackend;
  private readonly deviceLocks = new Map<string, Promise<void>>();
  private readonly snapshotsByDevice = new Map<string, StoredSnapshotRecord[]>();
  private readonly snapshotCache = new Map<string, CachedSnapshotEntry>();
  private readonly screenshotsByDevice = new Map<string, StoredScreenshotRecord[]>();
  private readonly deviceCache = new Map<string, CachedDeviceEntry>();
  private readonly trajectoryStore = new MobileCuaTrajectoryStore();
  private readonly activeStreams = new Map<string, ActiveMobileStream>();
  private readonly replPool: MobileCuaScriptReplPool;
  private readonly transcodeImage?: MobileImageTranscodeFn;
  private readonly deviceCacheTtlMs: number;
  private readonly snapshotCacheTtlMs?: number;
  private readonly foregroundThrottleMs: number;
  private readonly now: () => number;

  constructor(opts: MobileCuaBridgeOptions = {}) {
    this.policy = MobileCuaPolicySchema.parse(opts.policy ?? {});
    this.policyRevision = computeMobilePolicyRevision(this.policy, this.policyGeneration);
    this.deviceCacheTtlMs = Math.max(0, opts.deviceCacheTtlMs ?? DEFAULT_DEVICE_CACHE_TTL_MS);
    this.snapshotCacheTtlMs =
      opts.snapshotCacheTtlMs !== undefined ? Math.max(0, opts.snapshotCacheTtlMs) : undefined;
    this.foregroundThrottleMs = Math.max(
      0,
      opts.foregroundThrottleMs ?? DEFAULT_FOREGROUND_THROTTLE_MS,
    );
    this.now = opts.now ?? (() => Date.now());
    this.transcodeImage = opts.transcodeImage;
    this.replPool = new MobileCuaScriptReplPool({
      ...(opts.replIdleTtlMs !== undefined ? { idleTtlMs: opts.replIdleTtlMs } : {}),
      ...(opts.replMaxWorkers !== undefined ? { maxWorkers: opts.replMaxWorkers } : {}),
      now: this.now,
    });
    // Eagerly validate configured hotDriverUrls so misconfigured remote URLs fail closed immediately
    for (const url of Object.values(this.policy.hotDriverUrls)) {
      assertLoopbackMobileDriverUrl(url);
    }
    this.backend =
      opts.backend ??
      new DefaultMobileCuaDriverBackend(() => this.policy, {
        adbWire: opts.adbWire,
        iosCli: opts.iosCli,
        harmonyHdc: opts.harmonyHdc,
        fetchImpl: opts.fetchImpl,
        transcodeImage: opts.transcodeImage,
        env: opts.env,
        scrcpyServerPath: opts.scrcpyServerPath,
        scrcpyServerVersion: opts.scrcpyServerVersion,
        createScrcpyDriver: opts.createScrcpyDriver,
      });
  }

  public getPolicyRevision(): string {
    return this.policyRevision;
  }

  public getPolicy(): MobileCuaPolicy {
    return {
      ...this.policy,
      protectedDevices: [...this.policy.protectedDevices],
      allowlistDevices: [...this.policy.allowlistDevices],
      deviceRules: [...this.policy.deviceRules],
      denylistDevices: [...this.policy.denylistDevices],
      allowlistApps: [...this.policy.allowlistApps],
      denylistApps: [...this.policy.denylistApps],
      hotDriverUrls: { ...this.policy.hotDriverUrls },
    };
  }

  public updatePolicy(nextPolicy: MobileCuaPolicyInput): void {
    const parsed = MobileCuaPolicySchema.parse(nextPolicy);
    for (const url of Object.values(parsed.hotDriverUrls)) {
      assertLoopbackMobileDriverUrl(url);
    }
    this.policy = parsed;
    this.policyGeneration += 1;
    this.policyRevision = computeMobilePolicyRevision(this.policy, this.policyGeneration);
    this.deviceCache.clear();
    this.snapshotCache.clear();
  }

  public invalidateSnapshotCache(deviceId?: string): void {
    if (deviceId) {
      const norm = normalizeMobileCuaDeviceId(deviceId);
      for (const [key, entry] of this.snapshotCache.entries()) {
        if (entry.deviceKey === norm) {
          this.snapshotCache.delete(key);
        }
      }
    } else {
      this.snapshotCache.clear();
    }
  }

  public invalidateDeviceCache(deviceId?: string): void {
    if (deviceId) {
      this.deviceCache.delete(normalizeMobileCuaDeviceId(deviceId));
      this.invalidateSnapshotCache(deviceId);
    } else {
      this.deviceCache.clear();
      this.invalidateSnapshotCache();
    }
  }

  public getReplPoolSize(): number {
    return this.replPool.size();
  }

  /**
   * Non-reentrant per-device mutex ensuring atomic ownership across `snapshot`, `screenshot`,
   * `action`, and multi-step `script` invocations.
   */
  private async withDeviceLock<T>(deviceId: string, fn: () => Promise<T>): Promise<T> {
    const key = normalizeMobileCuaDeviceId(deviceId);
    const previous = this.deviceLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nextChain = previous.then(() => gate);
    this.deviceLocks.set(key, nextChain);

    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.deviceLocks.get(key) === nextChain) {
        this.deviceLocks.delete(key);
      }
    }
  }

  public async capabilities(
    rawParams?: MobileCuaCapabilitiesParams,
    opts?: { signal?: AbortSignal },
  ): Promise<MobileCuaCapabilities> {
    const params = MobileCuaCapabilitiesParamsSchema.parse(rawParams ?? {});
    if (!this.policy.enabled) {
      return MobileCuaCapabilitiesSchema.parse({
        available: false,
        androidAvailable: false,
        iosAvailable: false,
        harmonyAvailable: false,
        adbWireAvailable: false,
        simctlAvailable: false,
        devicectlAvailable: false,
        idbAvailable: false,
        hdcAvailable: false,
        unavailableReason: "MOBILE_CUA_DISABLED",
      });
    }
    const probed = await this.backend.probeCapabilities({
      refresh: params.refresh,
      signal: opts?.signal,
    });
    return MobileCuaCapabilitiesSchema.parse(probed);
  }

  public async devices(
    rawParams?: MobileCuaDevicesInput,
    opts?: { signal?: AbortSignal },
  ): Promise<MobileCuaDevicesResult> {
    if (!this.policy.enabled) {
      throw new MobileCuaError(
        "MOBILE_CUA_DISABLED",
        "Mobile CUA is disabled in node policy (set node.mobileCua.enabled=true to opt in)",
      );
    }
    const params = MobileCuaDevicesParamsSchema.parse(rawParams ?? {});
    const rawDevices = await this.backend.listDevices({
      platform: params.platform,
      includeOffline: params.includeOffline,
      signal: opts?.signal,
    });
    const now = this.now();
    // Explicit `devices()` refreshes live discovery and clears stale cached entries for scanned scope
    if (!params.platform) {
      this.deviceCache.clear();
    } else {
      for (const [k, entry] of this.deviceCache.entries()) {
        if (entry.device.platform === params.platform) {
          this.deviceCache.delete(k);
        }
      }
    }
    const enriched = rawDevices.map((d) => {
      const fgCat =
        d.foregroundSensitiveCategory ??
        (d.foregroundApp ? classifyMobileSensitiveApp(d.foregroundApp) : undefined);
      const info: MobileCuaDeviceInfo = {
        ...d,
        ...(fgCat ? { foregroundSensitiveCategory: fgCat } : {}),
      };
      this.deviceCache.set(normalizeMobileCuaDeviceId(info.deviceId), {
        device: info,
        cachedAt: now,
        foregroundCheckedAt: info.foregroundApp ? now : 0,
      });
      return info;
    });
    return MobileCuaDevicesResultSchema.parse({ devices: enriched });
  }

  private async refreshForegroundIfNeeded(
    device: MobileCuaDeviceInfo,
    opts?: { signal?: AbortSignal; force?: boolean },
  ): Promise<MobileCuaDeviceInfo> {
    if (!this.backend.getForegroundApp) {
      return device;
    }
    if (device.state !== "online" && device.state !== "booted") {
      return device;
    }
    const norm = normalizeMobileCuaDeviceId(device.deviceId);
    const cached = this.deviceCache.get(norm);
    const now = this.now();
    const shouldQuery =
      opts?.force === true ||
      !cached ||
      cached.foregroundCheckedAt === 0 ||
      now - cached.foregroundCheckedAt >= this.foregroundThrottleMs;

    if (!shouldQuery) {
      return cached.device;
    }

    let foregroundApp = device.foregroundApp;
    try {
      const liveFg = await this.backend.getForegroundApp(device, { signal: opts?.signal });
      if (liveFg) foregroundApp = liveFg;
    } catch {
      // Keep last known foregroundApp if live query is unsupported
    }
    const updated: MobileCuaDeviceInfo = {
      ...device,
      ...(foregroundApp
        ? {
            foregroundApp,
            foregroundSensitiveCategory: classifyMobileSensitiveApp(foregroundApp),
          }
        : {}),
    };
    this.deviceCache.set(norm, {
      device: updated,
      cachedAt: cached?.cachedAt ?? now,
      foregroundCheckedAt: now,
    });
    return updated;
  }

  private markForegroundDirty(deviceId: string): void {
    const norm = normalizeMobileCuaDeviceId(deviceId);
    const cached = this.deviceCache.get(norm);
    if (cached) {
      cached.foregroundCheckedAt = 0;
    }
  }

  private invalidateDeviceCacheOnError(err: unknown, deviceId: string): void {
    const code = extractMobileCuaErrorCodeFromUnknown(err);
    if (code && DEVICE_CACHE_INVALIDATING_ERRORS.has(code)) {
      this.deviceCache.delete(normalizeMobileCuaDeviceId(deviceId));
      this.invalidateSnapshotCache(deviceId);
    }
  }

  private async resolveDevice(
    deviceId: string,
    opts?: {
      signal?: AbortSignal;
      refreshForeground?: boolean;
      forceForeground?: boolean;
      forceRefresh?: boolean;
    },
  ): Promise<MobileCuaDeviceInfo> {
    const norm = normalizeMobileCuaDeviceId(deviceId);
    const now = this.now();
    const existing = this.deviceCache.get(norm);

    if (
      !opts?.forceRefresh &&
      this.deviceCacheTtlMs > 0 &&
      existing &&
      now - existing.cachedAt < this.deviceCacheTtlMs &&
      (existing.device.state === "online" || existing.device.state === "booted")
    ) {
      if (opts?.refreshForeground === false) {
        return existing.device;
      }
      return this.refreshForegroundIfNeeded(existing.device, {
        signal: opts?.signal,
        force: opts?.forceForeground,
      });
    }

    let found: MobileCuaDeviceInfo | undefined;
    // Try targeted single-platform probe first so known devices avoid rescanning unrelated OS toolchains
    if (this.backend.probeDevice) {
      try {
        found = await this.backend.probeDevice(deviceId, {
          hint: existing?.device,
          signal: opts?.signal,
        });
      } catch {
        found = undefined;
      }
    }

    if (!found) {
      const list = await this.backend.listDevices({ includeOffline: true, signal: opts?.signal });
      const listNow = this.now();
      for (const d of list) {
        const dNorm = normalizeMobileCuaDeviceId(d.deviceId);
        const enrichedItem: MobileCuaDeviceInfo = {
          ...d,
          ...(d.foregroundApp
            ? {
                foregroundSensitiveCategory:
                  d.foregroundSensitiveCategory ?? classifyMobileSensitiveApp(d.foregroundApp),
              }
            : {}),
        };
        this.deviceCache.set(dNorm, {
          device: enrichedItem,
          cachedAt: listNow,
          foregroundCheckedAt: enrichedItem.foregroundApp ? listNow : 0,
        });
      }
      found = this.deviceCache.get(norm)?.device;
    } else {
      const probeNow = this.now();
      const enrichedFound: MobileCuaDeviceInfo = {
        ...found,
        ...(found.foregroundApp
          ? {
              foregroundSensitiveCategory:
                found.foregroundSensitiveCategory ?? classifyMobileSensitiveApp(found.foregroundApp),
            }
          : {}),
      };
      this.deviceCache.set(norm, {
        device: enrichedFound,
        cachedAt: probeNow,
        foregroundCheckedAt: enrichedFound.foregroundApp ? probeNow : 0,
      });
      found = enrichedFound;
    }

    if (!found) {
      this.deviceCache.delete(norm);
      throw new MobileCuaError("DEVICE_NOT_FOUND", `Mobile device "${deviceId}" not found`);
    }

    if (found.state === "offline" || found.state === "unauthorized") {
      this.deviceCache.delete(norm);
      return found;
    }

    // Avoid redundant getForegroundApp() when listDevices/probeDevice JUST returned foregroundApp!
    if (opts?.refreshForeground === false) {
      return found;
    }
    if (found.foregroundApp && opts?.forceForeground !== true) {
      return found;
    }
    return this.refreshForegroundIfNeeded(found, {
      signal: opts?.signal,
      force: true,
    });
  }

  private assertOperationAllowed(
    device: MobileCuaDeviceInfo,
    operation: MobileCuaOperation,
    appId?: string,
    policyAssumedTier?: MobileCuaPolicyAssumedTier,
  ): MobileCuaPolicyEvaluation {
    const evalRes = evaluateMobileCuaPolicy(this.policy, { device, appId }, operation);
    if (!evalRes.allowed) {
      const code = evalRes.reason ?? "DEVICE_NOT_ALLOWLISTED";
      if (DEVICE_CACHE_INVALIDATING_ERRORS.has(code)) {
        this.deviceCache.delete(normalizeMobileCuaDeviceId(device.deviceId));
      }
      throw new MobileCuaError(
        code,
        `Mobile CUA ${operation} blocked for device "${device.deviceId}"${appId ? ` (app=${appId})` : ""}`,
        { deviceId: device.deviceId, ...(appId ? { appId } : {}) },
      );
    }
    // Fail-closed live escalation guard when Hub dispatched via cached allow_l1 or Soft L2 fast-path
    if (
      policyAssumedTier === "allow_l1" &&
      evalRes.policyDecision === "require_l2"
    ) {
      throw new MobileCuaError(
        "POLICY_ESCALATION_REQUIRED",
        `Mobile CUA ${operation} on device "${device.deviceId}" escalated to L2 (${evalRes.approvalRuleId ?? "policy_change"})`,
        {
          deviceId: device.deviceId,
          ...(device.foregroundApp ? { foregroundApp: device.foregroundApp } : {}),
          sensitiveCategory: evalRes.sensitiveCategory,
          ...(evalRes.approvalRuleId ? { approvalRuleId: evalRes.approvalRuleId } : {}),
          denyAllowSession: evalRes.denyAllowSession,
        },
      );
    }
    if (
      policyAssumedTier === "soft_l2" &&
      evalRes.policyDecision === "require_l2" &&
      evalRes.denyAllowSession === true
    ) {
      throw new MobileCuaError(
        "POLICY_ESCALATION_REQUIRED",
        `Mobile CUA ${operation} on device "${device.deviceId}" escalated to Hard L2 (${evalRes.approvalRuleId ?? "sensitive_app"})`,
        {
          deviceId: device.deviceId,
          ...(device.foregroundApp ? { foregroundApp: device.foregroundApp } : {}),
          sensitiveCategory: evalRes.sensitiveCategory,
          ...(evalRes.approvalRuleId ? { approvalRuleId: evalRes.approvalRuleId } : {}),
          denyAllowSession: true,
        },
      );
    }
    return evalRes;
  }

  public async preflight(
    rawParams: MobileCuaPreflightParams,
    opts?: { signal?: AbortSignal },
  ): Promise<MobileCuaPreflightResult> {
    const params = MobileCuaPreflightParamsSchema.parse(rawParams);
    if (!this.policy.enabled) {
      return MobileCuaPreflightResultSchema.parse({
        allowed: false,
        reason: "MOBILE_CUA_DISABLED",
        policyDecision: "deny",
        denyAllowSession: true,
        policyRevision: this.policyRevision,
      });
    }
    let device: MobileCuaDeviceInfo;
    try {
      device = await this.resolveDevice(params.deviceId, { signal: opts?.signal });
    } catch (err) {
      if (err instanceof MobileCuaError) {
        return MobileCuaPreflightResultSchema.parse({
          allowed: false,
          reason: err.code,
          policyDecision: "deny",
          denyAllowSession: true,
          policyRevision: this.policyRevision,
        });
      }
      throw err;
    }

    const evalRes = evaluateMobileCuaPolicy(
      this.policy,
      { device, appId: params.appId },
      params.operation,
    );
    const readEval = evaluateMobileCuaPolicy(
      this.policy,
      { device, appId: params.appId },
      "read",
    );
    const shotEval = evaluateMobileCuaPolicy(
      this.policy,
      { device, appId: params.appId },
      "screenshot",
    );
    const writeEval = evaluateMobileCuaPolicy(
      this.policy,
      { device, appId: params.appId },
      "write",
    );
    return MobileCuaPreflightResultSchema.parse({
      allowed: evalRes.allowed,
      ...(evalRes.reason ? { reason: evalRes.reason } : {}),
      policyDecision: evalRes.policyDecision,
      denyAllowSession: evalRes.denyAllowSession,
      device,
      ...(device.foregroundApp ? { foregroundApp: device.foregroundApp } : {}),
      sensitiveCategory: evalRes.sensitiveCategory,
      ...(evalRes.matchedRuleId ? { matchedRuleId: evalRes.matchedRuleId } : {}),
      ...(evalRes.approvalRuleId ? { approvalRuleId: evalRes.approvalRuleId } : {}),
      ...(evalRes.grantTtlMs !== undefined ? { grantTtlMs: evalRes.grantTtlMs } : {}),
      policyRevision: this.policyRevision,
      readDecision: readEval.policyDecision,
      screenshotDecision: shotEval.policyDecision,
      writeDecision: writeEval.policyDecision,
      readDenyAllowSession: readEval.denyAllowSession,
      writeDenyAllowSession: writeEval.denyAllowSession,
      ...(evalRes.deviceProtected ? { deviceProtected: true } : {}),
    });
  }

  private getSnapshotsForDevice(deviceId: string): StoredSnapshotRecord[] {
    const key = normalizeMobileCuaDeviceId(deviceId);
    let list = this.snapshotsByDevice.get(key);
    if (!list) {
      list = [];
      this.snapshotsByDevice.set(key, list);
    }
    return list;
  }

  private recordSnapshot(rec: StoredSnapshotRecord): void {
    const list = this.getSnapshotsForDevice(rec.deviceId);
    list.push(rec);
    while (list.length > MAX_STORED_SNAPSHOTS_PER_DEVICE) {
      list.shift();
    }
  }

  private findSnapshotRecord(
    deviceId: string,
    snapshotId?: string,
  ): StoredSnapshotRecord | undefined {
    const list = this.getSnapshotsForDevice(deviceId);
    if (list.length === 0) return undefined;
    if (!snapshotId) return list[list.length - 1];
    return list.find((s) => s.snapshotId === snapshotId);
  }

  private recordScreenshot(deviceId: string, rec: StoredScreenshotRecord): void {
    const key = normalizeMobileCuaDeviceId(deviceId);
    let list = this.screenshotsByDevice.get(key);
    if (!list) {
      list = [];
      this.screenshotsByDevice.set(key, list);
    }
    list.push(rec);
    while (list.length > MAX_STORED_SCREENSHOTS_PER_DEVICE) {
      list.shift();
    }
  }

  private findScreenshotRecord(
    deviceId: string,
    screenshotId?: string,
  ): StoredScreenshotRecord | undefined {
    const list = this.screenshotsByDevice.get(normalizeMobileCuaDeviceId(deviceId));
    if (!list || list.length === 0) return undefined;
    if (!screenshotId) return list[list.length - 1];
    return list.find((s) => s.screenshotId === screenshotId);
  }

  private resolveSnapshotCacheTtlMs(driver: MobileCuaDriverKind): number {
    if (this.snapshotCacheTtlMs !== undefined) {
      return this.snapshotCacheTtlMs;
    }
    return driver === "harmony_hdc"
      ? HARMONY_HDC_SNAPSHOT_CACHE_TTL_MS
      : DEFAULT_SNAPSHOT_CACHE_TTL_MS;
  }

  private putSnapshotCache(
    cacheKey: string,
    entry: CachedSnapshotEntry,
  ): void {
    if (entry.ttlMs <= 0) return;
    // Refresh insertion order for bounded FIFO/LRU eviction
    this.snapshotCache.delete(cacheKey);
    this.snapshotCache.set(cacheKey, entry);
    while (this.snapshotCache.size > MAX_SNAPSHOT_CACHE_ENTRIES) {
      const oldestKey = this.snapshotCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.snapshotCache.delete(oldestKey);
    }
  }

  private async snapshotUnlocked(
    params: MobileCuaSnapshotParams,
    opts?: { signal?: AbortSignal; device?: MobileCuaDeviceInfo; onDriverCall?: () => void },
  ): Promise<MobileCuaSnapshotResult> {
    const device = opts?.device ?? (await this.resolveDevice(params.deviceId, { signal: opts?.signal }));
    this.assertOperationAllowed(device, "read", undefined, params.policyAssumedTier);

    const cacheKey = buildSnapshotCacheKey(device.deviceId, params);
    const canUseCache =
      !params.delta &&
      params.refresh !== true &&
      this.snapshotCacheTtlMs !== 0;

    if (canUseCache) {
      const cached = this.snapshotCache.get(cacheKey);
      if (cached) {
        const ageMs = this.now() - cached.cachedAt;
        const fgMismatch =
          Boolean(device.foregroundApp) &&
          Boolean(cached.foregroundApp) &&
          normalizeMobileCuaAppId(device.foregroundApp!) !==
            normalizeMobileCuaAppId(cached.foregroundApp!);
        if (ageMs >= 0 && ageMs < cached.ttlMs && !fgMismatch) {
          if (cached.foregroundApp) {
            this.assertOperationAllowed(
              { ...device, foregroundApp: cached.foregroundApp },
              "read",
              undefined,
              params.policyAssumedTier,
            );
          }
          return cached.result;
        }
        this.snapshotCache.delete(cacheKey);
      }
    }

    opts?.onDriverCall?.();
    let captured: MobileCuaBackendSnapshotPayload;
    try {
      captured = await this.backend.captureTree(device, { signal: opts?.signal });
    } catch (err) {
      this.invalidateDeviceCacheOnError(err, device.deviceId);
      throw err;
    }
    const liveFg = captured.foregroundApp ?? device.foregroundApp;
    if (liveFg) {
      this.assertOperationAllowed(
        { ...device, foregroundApp: liveFg },
        "read",
        undefined,
        params.policyAssumedTier,
      );
    }
    // Keep cached device screenSize & foregroundApp fresh (e.g. HarmonyOS layout 1080x2406 overriding 720x1604)
    const cachedEntry = this.deviceCache.get(normalizeMobileCuaDeviceId(device.deviceId));
    if (cachedEntry) {
      const now = this.now();
      cachedEntry.device = {
        ...cachedEntry.device,
        ...(captured.screenSize ? { screenSize: captured.screenSize } : {}),
        ...(liveFg
          ? {
              foregroundApp: liveFg,
              foregroundSensitiveCategory: classifyMobileSensitiveApp(liveFg),
            }
          : {}),
      };
      if (liveFg) cachedEntry.foregroundCheckedAt = now;
    }

    const parseOpts = {
      maxDepth: params.maxDepth,
      interactiveOnly: params.interactiveOnly,
    };
    let parsed: MobileCuaParsedTree;
    if (captured.androidXml !== undefined) {
      parsed = parseAndroidUiAutomatorXml(captured.androidXml, parseOpts);
    } else if (captured.harmonyLayoutRaw !== undefined) {
      parsed = parseHarmonyUitestLayoutJson(captured.harmonyLayoutRaw, parseOpts);
    } else if (captured.iosTreeRaw !== undefined) {
      parsed = parseIosWdaOrIdbTree(captured.iosTreeRaw, parseOpts);
    } else if (captured.nodes !== undefined) {
      parsed = normalizeMobileElementNodes(captured.nodes, parseOpts);
    } else {
      parsed = { tree: [], redactedPasswordCount: 0, nodeCount: 0 };
    }

    const snapshotId = `msnap_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const prevRecord = params.delta
      ? this.findSnapshotRecord(device.deviceId, params.baseSnapshotId)
      : undefined;

    const nodesByRef = new Map<string, MobileCuaElementNode>();
    for (const node of flattenMobileCuaTree(parsed.tree)) {
      nodesByRef.set(node.ref, node);
    }
    const screenSize = captured.screenSize ?? device.screenSize;

    const filteredTree = params.filter
      ? applyMobileCuaSnapshotFilter(parsed.tree, params.filter)
      : parsed.tree;
    const diff = prevRecord
      ? computeMobileCuaTreeDiff(prevRecord.snapshotId, prevRecord.tree, parsed.tree)
      : undefined;

    const fullSnapshotForIndex: MobileCuaSnapshotResult = {
      snapshotId,
      deviceId: device.deviceId,
      platform: device.platform,
      ...(liveFg ? { foregroundApp: liveFg } : {}),
      ...(screenSize ? { screenSize } : {}),
      driverUsed: captured.driverUsed,
      tree: parsed.tree,
      redactedPasswordCount: parsed.redactedPasswordCount,
      nodeCount: parsed.nodeCount,
    };
    this.recordSnapshot({
      snapshotId,
      deviceId: device.deviceId,
      tree: parsed.tree,
      nodesByRef,
      screenSize,
      capturedAt: this.now(),
      interactiveOnly: params.interactiveOnly,
      maxDepth: params.maxDepth,
      result: fullSnapshotForIndex,
      dirty: false,
    });
    this.trajectoryStore.recordSnapshot(fullSnapshotForIndex);

    const snapshotResult = MobileCuaSnapshotResultSchema.parse({
      snapshotId,
      deviceId: device.deviceId,
      platform: device.platform,
      ...(liveFg ? { foregroundApp: liveFg } : {}),
      ...(screenSize ? { screenSize } : {}),
      driverUsed: captured.driverUsed,
      tree: filteredTree,
      ...(diff ? { diff } : {}),
      redactedPasswordCount: parsed.redactedPasswordCount,
      nodeCount: params.filter ? filteredTree.length : parsed.nodeCount,
    });

    if (!params.delta) {
      const ttlMs = this.resolveSnapshotCacheTtlMs(captured.driverUsed);
      if (ttlMs > 0) {
        this.putSnapshotCache(cacheKey, {
          deviceKey: normalizeMobileCuaDeviceId(device.deviceId),
          result: snapshotResult,
          cachedAt: this.now(),
          ttlMs,
          driverUsed: captured.driverUsed,
          ...(liveFg ? { foregroundApp: liveFg } : {}),
        });
      }
    }

    return snapshotResult;
  }

  public async snapshot(
    rawParams: MobileCuaSnapshotInput,
    opts?: { signal?: AbortSignal },
  ): Promise<MobileCuaSnapshotResult> {
    const params = MobileCuaSnapshotParamsSchema.parse(rawParams);
    return this.withDeviceLock(params.deviceId, () => this.snapshotUnlocked(params, opts));
  }

  private async screenshotUnlocked(
    params: MobileCuaScreenshotParams,
    opts?: { signal?: AbortSignal; device?: MobileCuaDeviceInfo; onDriverCall?: () => void },
  ): Promise<MobileCuaScreenshotResult> {
    const device = opts?.device ?? (await this.resolveDevice(params.deviceId, { signal: opts?.signal }));
    this.assertOperationAllowed(device, "screenshot", undefined, params.policyAssumedTier);

    opts?.onDriverCall?.();
    let captured: MobileCuaBackendScreenshotPayload;
    try {
      captured = await this.backend.captureScreenshot(device, {
        format: params.format,
        quality: params.quality,
        maxWidth: params.maxWidth ?? this.policy.maxScreenshotWidth,
        inlineImage: params.inlineImage,
        signal: opts?.signal,
      });
    } catch (err) {
      this.invalidateDeviceCacheOnError(err, device.deviceId);
      throw err;
    }
    const liveFg = captured.foregroundApp ?? device.foregroundApp;
    if (liveFg) {
      this.assertOperationAllowed(
        { ...device, foregroundApp: liveFg },
        "screenshot",
        undefined,
        params.policyAssumedTier,
      );
    }
    let finalData = captured.data;
    let finalMimeType = captured.mimeType;
    if (params.inlineImage === true && finalData.byteLength > 512 * 1024) {
      const compacted = await compactMobileScreenshotBuffer(finalData, finalMimeType, {
        format: params.format,
        quality: params.quality,
        maxWidth: params.maxWidth ?? this.policy.maxScreenshotWidth,
        inlineImage: true,
        maxInlineBytes: 512 * 1024,
        signal: opts?.signal,
        ...(this.transcodeImage ? { transcode: this.transcodeImage } : {}),
      });
      finalData = compacted.data;
      finalMimeType = compacted.mimeType;
    }

    if (finalData.byteLength === 0) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "Captured mobile screenshot is empty");
    }
    if (finalData.byteLength > MOBILE_CUA_MAX_SCREENSHOT_BYTES) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `Captured mobile screenshot (${finalData.byteLength} bytes) exceeds ${MOBILE_CUA_MAX_SCREENSHOT_BYTES} byte limit`,
      );
    }

    const screenshotId = `mshot_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const imageSizePx = inspectMobileImageDimensions(finalData, finalMimeType);
    const latestSnap = this.findSnapshotRecord(device.deviceId);
    const screenSize =
      captured.screenSize ?? device.screenSize ?? latestSnap?.screenSize ?? imageSizePx;
    const cachedDeviceEntry = this.deviceCache.get(normalizeMobileCuaDeviceId(device.deviceId));
    if (cachedDeviceEntry && (captured.screenSize || liveFg)) {
      cachedDeviceEntry.device = {
        ...cachedDeviceEntry.device,
        ...(captured.screenSize ? { screenSize: captured.screenSize } : {}),
        ...(liveFg ? { foregroundApp: liveFg } : {}),
      };
    }
    this.recordScreenshot(device.deviceId, {
      screenshotId,
      imageSizePx,
      screenSize,
    });

    return MobileCuaScreenshotResultSchema.parse({
      screenshotId,
      deviceId: device.deviceId,
      platform: device.platform,
      ...(liveFg ? { foregroundApp: liveFg } : {}),
      mimeType: finalMimeType,
      base64: finalData.toString("base64"),
      byteSize: finalData.byteLength,
      ...(imageSizePx ? { imageSizePx } : {}),
      ...(screenSize ? { screenSize } : {}),
      driverUsed: captured.driverUsed,
    });
  }

  public async screenshot(
    rawParams: MobileCuaScreenshotInput,
    opts?: { signal?: AbortSignal },
  ): Promise<MobileCuaScreenshotResult> {
    const params = MobileCuaScreenshotParamsSchema.parse(rawParams);
    return this.withDeviceLock(params.deviceId, () => this.screenshotUnlocked(params, opts));
  }

  private resolveTargetNode(
    deviceId: string,
    target: string,
    snapshotId?: string,
  ): { node: MobileCuaElementNode; snapshot: StoredSnapshotRecord } {
    const snap = this.findSnapshotRecord(deviceId, snapshotId);
    if (!snap) {
      throw new MobileCuaError(
        "STALE_ELEMENT_REF",
        snapshotId
          ? `Snapshot "${snapshotId}" not found or evicted for device "${deviceId}"`
          : `No snapshot cached for device "${deviceId}"; capture snapshot before targeting "${target}"`,
      );
    }
    const node = snap.nodesByRef.get(target);
    if (!node) {
      throw new MobileCuaError(
        "STALE_ELEMENT_REF",
        `Element ref "${target}" not found in snapshot "${snap.snapshotId}"`,
      );
    }
    return { node, snapshot: snap };
  }

  private async ensureScreenSizeForDevice(
    device: MobileCuaDeviceInfo,
    opts?: { screenshotId?: string; signal?: AbortSignal },
  ): Promise<MobileCuaScreenSize | undefined> {
    const snap = this.findSnapshotRecord(device.deviceId);
    const shot = this.findScreenshotRecord(device.deviceId, opts?.screenshotId);
    const existing = device.screenSize ?? snap?.screenSize ?? shot?.screenSize;
    if (existing) return existing;
    if (this.backend.getScreenSize) {
      try {
        const resolved = await this.backend.getScreenSize(device, { signal: opts?.signal });
        if (resolved) {
          const cachedEntry = this.deviceCache.get(normalizeMobileCuaDeviceId(device.deviceId));
          if (cachedEntry && !cachedEntry.device.screenSize) {
            cachedEntry.device = { ...cachedEntry.device, screenSize: resolved };
          }
        }
        return resolved;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  private resolvePointToDeviceCoords(
    device: MobileCuaDeviceInfo,
    point: MobileCuaPoint,
    resolvedScreenSize?: MobileCuaScreenSize,
  ): { x: number; y: number } {
    const shot = this.findScreenshotRecord(device.deviceId, point.screenshotId);
    const snap = this.findSnapshotRecord(device.deviceId);
    const screen =
      device.screenSize ??
      snap?.screenSize ??
      shot?.screenSize ??
      resolvedScreenSize ??
      (device.platform === "ios" ? { width: 390, height: 844 } : { width: 1080, height: 1920 });

    if (point.space === "screen_norm") {
      return {
        x: Math.round(point.x * screen.width),
        y: Math.round(point.y * screen.height),
      };
    }

    // image_px -> map proportionally to logical screenSize (handles Retina & resized screenshots)
    if (shot?.imageSizePx && shot.imageSizePx.width > 0 && shot.imageSizePx.height > 0) {
      return {
        x: Math.round((point.x / shot.imageSizePx.width) * screen.width),
        y: Math.round((point.y / shot.imageSizePx.height) * screen.height),
      };
    }
    return { x: Math.round(point.x), y: Math.round(point.y) };
  }

  private resolveSwipeVector(
    device: MobileCuaDeviceInfo,
    params: MobileCuaActionParams,
    resolvedScreenSize?: MobileCuaScreenSize,
  ): { x: number; y: number; endX: number; endY: number } {
    const snap = this.findSnapshotRecord(device.deviceId);
    const shot = this.findScreenshotRecord(device.deviceId);
    const screen =
      device.screenSize ??
      snap?.screenSize ??
      shot?.screenSize ??
      resolvedScreenSize ??
      (device.platform === "ios" ? { width: 390, height: 844 } : { width: 1080, height: 1920 });

    if (params.point && params.endPoint) {
      const start = this.resolvePointToDeviceCoords(device, params.point, screen);
      const end = this.resolvePointToDeviceCoords(device, params.endPoint, screen);
      return { x: start.x, y: start.y, endX: end.x, endY: end.y };
    }

    const dir = params.direction ?? "up";
    const cx = Math.round(screen.width * 0.5);
    const cy = Math.round(screen.height * 0.5);
    const dx = Math.round(screen.width * 0.35);
    const dy = Math.round(screen.height * 0.3);

    switch (dir) {
      case "up":
        return { x: cx, y: Math.min(screen.height - 10, cy + dy), endX: cx, endY: Math.max(10, cy - dy) };
      case "down":
        return { x: cx, y: Math.max(10, cy - dy), endX: cx, endY: Math.min(screen.height - 10, cy + dy) };
      case "left":
        return { x: Math.min(screen.width - 10, cx + dx), y: cy, endX: Math.max(10, cx - dx), endY: cy };
      case "right":
        return { x: Math.max(10, cx - dx), y: cy, endX: Math.min(screen.width - 10, cx + dx), endY: cy };
    }
  }

  private async actionUnlocked(
    params: MobileCuaActionParams,
    opts?: {
      signal?: AbortSignal;
      device?: MobileCuaDeviceInfo;
      onDriverCall?: () => void;
      onTypedText?: (text: string) => void;
      recordTrajectory?: boolean;
    },
  ): Promise<MobileCuaActionResult> {
    const isAppSwitchingOp = APP_SWITCHING_ACTIONS.has(params.action);
    let device =
      opts?.device ??
      (await this.resolveDevice(params.deviceId, {
        signal: opts?.signal,
        forceForeground: isAppSwitchingOp,
      }));
    // When caller passed an already-resolved `opts.device` (e.g. inside script/flow),
    // refresh foreground app throttled (always refreshing on app-switching ops or when dirty).
    if (opts?.device) {
      device = await this.refreshForegroundIfNeeded(device, {
        signal: opts?.signal,
        force: isAppSwitchingOp,
      });
    }
    this.assertOperationAllowed(device, "write", params.appId, params.policyAssumedTier);

    let x: number | undefined;
    let y: number | undefined;
    let endX: number | undefined;
    let endY: number | undefined;
    let targetNode: MobileCuaElementNode | undefined;

    if (params.target) {
      const resolved = this.resolveTargetNode(device.deviceId, params.target, params.snapshotId);
      targetNode = resolved.node;
      if (params.action === "type_text" && targetNode.isPassword) {
        throw new MobileCuaError(
          "PASSWORD_FIELD_BLOCKED",
          `Refusing type_text into password field "${params.target}"`,
        );
      }
      if (targetNode.bounds) {
        x = Math.round(targetNode.bounds.x + targetNode.bounds.width / 2);
        y = Math.round(targetNode.bounds.y + targetNode.bounds.height / 2);
      }
    }

    let effectiveScreenSize: MobileCuaScreenSize | undefined;

    if (params.action === "type_text") {
      if (params.text === undefined) {
        throw new MobileCuaError("UNSUPPORTED_ACTION", "type_text requires `text`");
      }
      opts?.onTypedText?.(params.text);
      // Even without explicit target, block if currently focused node in latest snapshot is a password field!
      if (!targetNode) {
        const latest = this.findSnapshotRecord(device.deviceId);
        if (latest) {
          for (const node of latest.nodesByRef.values()) {
            if (node.focused && node.isPassword) {
              throw new MobileCuaError(
                "PASSWORD_FIELD_BLOCKED",
                `Refusing type_text while password field "${node.ref}" is focused`,
              );
            }
            if (node.focused && node.bounds && x === undefined && y === undefined) {
              x = Math.round(node.bounds.x + node.bounds.width / 2);
              y = Math.round(node.bounds.y + node.bounds.height / 2);
            }
          }
        }
      }
      // If a non-password target with bounds was supplied, tap it first to focus before typing
      // (HarmonyOS `uitest uiInput inputText <x> <y> <text>` already targets coordinates directly).
      if (device.platform !== "harmony" && targetNode && x !== undefined && y !== undefined) {
        opts?.onDriverCall?.();
        await this.backend.executeAction(
          { device, action: "tap", x, y, targetNode },
          { signal: opts?.signal },
        );
      }
    } else if (
      params.action === "tap" ||
      params.action === "double_tap" ||
      params.action === "long_press"
    ) {
      if (params.point) {
        const needsScreenSize =
          params.point.space === "screen_norm" ||
          Boolean(this.findScreenshotRecord(device.deviceId, params.point.screenshotId)?.imageSizePx);
        if (needsScreenSize) {
          effectiveScreenSize = await this.ensureScreenSizeForDevice(device, {
            screenshotId: params.point.screenshotId,
            signal: opts?.signal,
          });
        }
        const pt = this.resolvePointToDeviceCoords(device, params.point, effectiveScreenSize);
        x = pt.x;
        y = pt.y;
      }
      if (x === undefined || y === undefined) {
        throw new MobileCuaError(
          "UNSUPPORTED_ACTION",
          `${params.action} requires either a target ref with bounds or a point`,
        );
      }
    } else if (params.action === "swipe") {
      effectiveScreenSize = await this.ensureScreenSizeForDevice(device, {
        screenshotId: params.point?.screenshotId ?? params.endPoint?.screenshotId,
        signal: opts?.signal,
      });
      const vec = this.resolveSwipeVector(device, params, effectiveScreenSize);
      x = vec.x;
      y = vec.y;
      endX = vec.endX;
      endY = vec.endY;
    } else if (params.action === "back" && device.platform === "ios") {
      effectiveScreenSize = await this.ensureScreenSizeForDevice(device, { signal: opts?.signal });
    } else if (params.action === "press_key") {
      if (!params.key) {
        throw new MobileCuaError("UNSUPPORTED_ACTION", "press_key requires `key`");
      }
    } else if (params.action === "launch_app" || params.action === "stop_app") {
      if (!params.appId) {
        throw new MobileCuaError("UNSUPPORTED_ACTION", `${params.action} requires \`appId\``);
      }
      this.assertOperationAllowed(device, "write", params.appId, params.policyAssumedTier);
    } else if (params.action === "open_url") {
      if (!params.url) {
        throw new MobileCuaError("UNSUPPORTED_ACTION", "open_url requires `url`");
      }
      assertSafeMobileOpenUrl(params.url);
    }

    const actionDevice: MobileCuaDeviceInfo =
      effectiveScreenSize && !device.screenSize
        ? { ...device, screenSize: effectiveScreenSize }
        : device;

    opts?.onDriverCall?.();
    let res: MobileCuaBackendActionResponse;
    try {
      res = await this.backend.executeAction(
        {
          device: actionDevice,
          action: params.action,
          ...(x !== undefined ? { x } : {}),
          ...(y !== undefined ? { y } : {}),
          ...(endX !== undefined ? { endX } : {}),
          ...(endY !== undefined ? { endY } : {}),
          ...(params.direction ? { direction: params.direction } : {}),
          ...(params.durationMs !== undefined ? { durationMs: params.durationMs } : {}),
          ...(params.text !== undefined ? { text: params.text } : {}),
          ...(params.key !== undefined ? { key: params.key } : {}),
          ...(params.appId !== undefined ? { appId: params.appId } : {}),
          ...(params.url !== undefined ? { url: params.url } : {}),
          ...(targetNode ? { targetNode } : {}),
        },
        { signal: opts?.signal },
      );
    } catch (err) {
      this.invalidateDeviceCacheOnError(err, device.deviceId);
      throw err;
    }

    // Strictly invalidate all cached snapshots for this device on every mutating action
    this.invalidateSnapshotCache(device.deviceId);
    const latestCachedSnap = this.findSnapshotRecord(device.deviceId);
    if (latestCachedSnap) {
      latestCachedSnap.dirty = true;
    }

    // Any app-switching action invalidates foreground cache so the next op re-checks immediately
    if (isAppSwitchingOp) {
      this.markForegroundDirty(device.deviceId);
    }

    if (opts?.recordTrajectory !== false) {
      this.trajectoryStore.recordAction(params);
    }

    let finalSnapshot: MobileCuaSnapshotResult | undefined;
    let finalScreenshot: MobileCuaScreenshotResult | undefined;
    let finalObserveWarning: string | undefined;

    if (params.finalObserve === "snapshot" || params.finalObserve === "delta_snapshot") {
      try {
        finalSnapshot = await this.snapshotUnlocked(
          MobileCuaSnapshotParamsSchema.parse({
            deviceId: device.deviceId,
            delta: params.finalObserve === "delta_snapshot",
            ...(params.policyAssumedTier ? { policyAssumedTier: params.policyAssumedTier } : {}),
          }),
          { signal: opts?.signal, device: actionDevice, onDriverCall: opts?.onDriverCall },
        );
      } catch (obsErr) {
        if (opts?.signal?.aborted || !isRecoverableFinalSnapshotError(obsErr)) {
          throw obsErr;
        }
        const rawReason = obsErr instanceof Error ? obsErr.message : String(obsErr);
        const safeReason = scrubSensitiveString(
          rawReason,
          params.action === "type_text" && typeof params.text === "string" ? [params.text] : [],
        );
        finalObserveWarning = `Action "${params.action}" succeeded, but finalObserve="${params.finalObserve}" snapshot failed: ${safeReason}`;
      }
    } else if (params.finalObserve === "screenshot") {
      finalScreenshot = await this.screenshotUnlocked(
        MobileCuaScreenshotParamsSchema.parse({
          deviceId: device.deviceId,
          ...(params.inlineImage !== undefined ? { inlineImage: params.inlineImage } : {}),
        }),
        { signal: opts?.signal, device: actionDevice, onDriverCall: opts?.onDriverCall },
      );
    }

    return MobileCuaActionResultSchema.parse({
      ok: true,
      action: params.action,
      deviceId: device.deviceId,
      platform: device.platform,
      driverUsed: res.driverUsed,
      ...(res.detail ? { detail: res.detail } : {}),
      ...(finalSnapshot ? { finalSnapshot } : {}),
      ...(finalScreenshot ? { finalScreenshot } : {}),
      ...(finalObserveWarning ? { finalObserveWarning } : {}),
    });
  }

  public async action(
    rawParams: MobileCuaActionInput,
    opts?: { signal?: AbortSignal },
  ): Promise<MobileCuaActionResult> {
    const params = MobileCuaActionParamsSchema.parse(rawParams);
    const typedSecrets: string[] =
      params.action === "type_text" && typeof params.text === "string" ? [params.text] : [];
    try {
      return await this.withDeviceLock(params.deviceId, () => this.actionUnlocked(params, opts));
    } catch (err) {
      if (typedSecrets.length > 0 && err instanceof Error) {
        const scrubbed = scrubSensitiveString(err.message, typedSecrets);
        if (err instanceof MobileCuaError) {
          throw new MobileCuaError(err.code, scrubbed, err.details);
        }
        throw new Error(scrubbed);
      }
      throw err;
    }
  }

  /**
   * Executes a single-device sandboxed Code-Mode script under ONE outer `withDeviceLock(deviceId)`
   * (zero deadlock), enforcing policy/password/foreground guards, redacting all typed inputs across
   * logs/results/errors, reusing cached snapshots on read-only queries, supporting up to 4 inline
   * `dev.screenshot()` keyframes, opt-in persistent `replSessionId` VMs, structured partial-failure
   * recovery output, and compact `stateSummary` + optional `finalObserve`.
   */
  public async script(
    rawParams: MobileCuaScriptInput,
    opts?: { signal?: AbortSignal },
  ): Promise<MobileCuaScriptResult> {
    const params = MobileCuaScriptParamsSchema.parse(rawParams);
    const startedAt = Date.now();
    const MAX_MOBILE_SCRIPT_KEYFRAMES = 4;
    const CACHED_SNAPSHOT_FRESH_MS = 5_000;

    return this.withDeviceLock(params.deviceId, async () => {
      const device = await this.resolveDevice(params.deviceId, { signal: opts?.signal });
      this.assertOperationAllowed(device, "write", undefined, params.policyAssumedTier);

      const typedSecrets: string[] = [];
      const keyframes: MobileCuaScriptKeyframe[] = [];
      let driverCalls = 0;
      let lastDriverUsed: MobileCuaDriverKind = device.driver;
      const priorSnap = this.findSnapshotRecord(device.deviceId);
      let lastSnapshotId: string | undefined = priorSnap?.snapshotId;
      let lastForegroundApp: string | undefined = device.foregroundApp;

      let cachedSnapshot: MobileCuaSnapshotResult | undefined =
        priorSnap && !priorSnap.dirty && this.now() - priorSnap.capturedAt <= CACHED_SNAPSHOT_FRESH_MS
          ? priorSnap.result
          : undefined;
      let cachedSnapshotMeta:
        | { interactiveOnly: boolean; maxDepth: number; capturedAt: number }
        | undefined =
        cachedSnapshot && priorSnap
          ? {
              interactiveOnly: priorSnap.interactiveOnly,
              maxDepth: priorSnap.maxDepth,
              capturedAt: priorSnap.capturedAt,
            }
          : undefined;
      let snapshotDirty = !cachedSnapshot;

      const redactText = (text: string): string => scrubSensitiveString(text, typedSecrets);

      const asObjectRecord = (val: unknown): Record<string, unknown> => {
        if (!val || typeof val !== "object" || Array.isArray(val)) return {};
        return val as Record<string, unknown>;
      };

      const takeScriptSnapshot = async (
        rawSnapOpts: unknown,
        signal: AbortSignal,
      ): Promise<MobileCuaSnapshotResult> => {
        const obj = asObjectRecord(rawSnapOpts);
        const snapParams = MobileCuaSnapshotParamsSchema.parse({
          deviceId: device.deviceId,
          maxDepth: obj.maxDepth ?? params.snapshotMaxDepth ?? 12,
          interactiveOnly: obj.interactiveOnly ?? params.snapshotInteractiveOnly ?? true,
          delta: Boolean(obj.delta),
          refresh: obj.refresh === false ? false : true,
          ...(typeof obj.baseSnapshotId === "string"
            ? { baseSnapshotId: obj.baseSnapshotId }
            : obj.delta === true && lastSnapshotId
              ? { baseSnapshotId: lastSnapshotId }
              : {}),
          ...(obj.filter !== undefined ? { filter: obj.filter } : {}),
          ...(params.policyAssumedTier ? { policyAssumedTier: params.policyAssumedTier } : {}),
        });
        const snap = await this.snapshotUnlocked(snapParams, {
          signal,
          device,
          onDriverCall: () => {
            driverCalls += 1;
          },
        });
        lastDriverUsed = snap.driverUsed;
        lastSnapshotId = snap.snapshotId;
        if (snap.foregroundApp) lastForegroundApp = snap.foregroundApp;
        if (!snapParams.filter) {
          cachedSnapshot = snap;
          cachedSnapshotMeta = {
            interactiveOnly: snapParams.interactiveOnly,
            maxDepth: snapParams.maxDepth,
            capturedAt: this.now(),
          };
          snapshotDirty = false;
        }
        return snap;
      };

      type ParsedMobileScriptQuery = MobileCuaElementQuery & {
        timeoutMs?: number;
        intervalMs?: number;
        refresh?: boolean;
        gone?: boolean;
        message?: string;
        maxDepth?: number;
      };

      const parseQuery = (raw: unknown, extraRaw?: unknown): ParsedMobileScriptQuery => {
        const extra = asObjectRecord(extraRaw);
        let base: Record<string, unknown>;
        if (typeof raw === "string") {
          base = { textContains: raw, ...extra };
        } else {
          base = { ...asObjectRecord(raw), ...extra };
        }
        const rawInterval =
          typeof base.intervalMs === "number"
            ? base.intervalMs
            : typeof base.pollMs === "number"
              ? base.pollMs
              : undefined;
        return {
          ...(typeof base.role === "string" ? { role: base.role } : {}),
          ...(typeof base.text === "string" ? { text: base.text } : {}),
          ...(typeof base.textContains === "string" ? { textContains: base.textContains } : {}),
          ...(typeof base.resourceId === "string" ? { resourceId: base.resourceId } : {}),
          ...(typeof base.accessibilityId === "string"
            ? { accessibilityId: base.accessibilityId }
            : {}),
          ...(typeof base.contentDescContains === "string"
            ? { contentDescContains: base.contentDescContains }
            : {}),
          ...(typeof base.interactiveOnly === "boolean"
            ? { interactiveOnly: base.interactiveOnly }
            : {}),
          ...(typeof base.index === "number" && Number.isInteger(base.index) && base.index >= 0
            ? { index: Math.min(199, base.index) }
            : {}),
          ...(typeof base.limit === "number" ? { limit: base.limit } : {}),
          ...(typeof base.timeoutMs === "number" ? { timeoutMs: base.timeoutMs } : {}),
          ...(rawInterval !== undefined ? { intervalMs: rawInterval } : {}),
          ...(typeof base.refresh === "boolean" ? { refresh: base.refresh } : {}),
          ...(typeof base.gone === "boolean" ? { gone: base.gone } : {}),
          ...(typeof base.message === "string" && base.message.trim().length > 0
            ? { message: base.message.trim() }
            : {}),
          ...(typeof base.maxDepth === "number" ? { maxDepth: base.maxDepth } : {}),
        };
      };

      const getSnapshotForQuery = async (
        q: ParsedMobileScriptQuery,
        signal: AbortSignal,
      ): Promise<MobileCuaSnapshotResult> => {
        const needsAllNodes =
          q.interactiveOnly === false && cachedSnapshotMeta?.interactiveOnly === true;
        const canReuse =
          q.refresh !== true &&
          !snapshotDirty &&
          cachedSnapshot !== undefined &&
          cachedSnapshotMeta !== undefined &&
          !needsAllNodes &&
          this.now() - cachedSnapshotMeta.capturedAt <= CACHED_SNAPSHOT_FRESH_MS;
        if (canReuse && cachedSnapshot) {
          return cachedSnapshot;
        }
        return takeScriptSnapshot(
          {
            ...(q.interactiveOnly !== undefined ? { interactiveOnly: q.interactiveOnly } : {}),
            ...(q.maxDepth !== undefined ? { maxDepth: q.maxDepth } : {}),
          },
          signal,
        );
      };

      const executeActionForScript = async (
        actionParams: MobileCuaActionInput,
        signal: AbortSignal,
      ): Promise<MobileCuaActionResult> => {
        const parsedAct = MobileCuaActionParamsSchema.parse({
          ...actionParams,
          deviceId: device.deviceId,
          finalObserve: "none",
          ...(params.policyAssumedTier ? { policyAssumedTier: params.policyAssumedTier } : {}),
        });
        const actRes = await this.actionUnlocked(parsedAct, {
          signal,
          device,
          onDriverCall: () => {
            driverCalls += 1;
          },
          onTypedText: (txt) => {
            if (txt.length > 0) typedSecrets.push(txt);
          },
        });
        snapshotDirty = true;
        lastDriverUsed = actRes.driverUsed;
        return actRes;
      };

      const queryLiveForegroundApp = async (signal: AbortSignal): Promise<string | null> => {
        if (this.backend.getForegroundApp) {
          driverCalls += 1;
          const fg = await this.backend.getForegroundApp(device, { signal });
          if (fg) {
            this.assertOperationAllowed(
              { ...device, foregroundApp: fg },
              "write",
              undefined,
              params.policyAssumedTier,
            );
            lastForegroundApp = fg;
          }
          return fg ?? null;
        }
        return lastForegroundApp ?? null;
      };

      const matchesAppId = (actual: string | null | undefined, expected: string): boolean => {
        const normActual = normalizeMobileCuaAppId(actual ?? "");
        const normExpected = normalizeMobileCuaAppId(expected);
        if (!normActual || !normExpected) return false;
        if (normActual === normExpected) return true;
        // Support HarmonyOS `bundleName/AbilityName` when matching against `bundleName`
        return normActual.startsWith(`${normExpected}/`);
      };

      const scriptHost = {
        redactText,
        isFatalSecurityError: (err: unknown) =>
          err instanceof MobileCuaError && FATAL_SCRIPT_ERROR_CODES.has(err.code),
        executeOp: async (
          op: Exclude<MobileCuaScriptOpName, "sleep">,
          args: unknown[],
          opCtx: { signal: AbortSignal; remainingMs: number },
        ) => {
          const first = args[0];
          const second = args[1];
          const obj = asObjectRecord(first);
          switch (op) {
            case "snapshot":
              return takeScriptSnapshot(first, opCtx.signal);

            case "lastSnapshot":
              return cachedSnapshot ?? this.findSnapshotRecord(device.deviceId)?.result ?? null;

            case "find": {
              const q = parseQuery(first, second);
              const snap = await getSnapshotForQuery(q, opCtx.signal);
              const targetLimit =
                q.index !== undefined
                  ? Math.max(q.limit ?? 25, q.index + 1)
                  : (q.limit ?? 25);
              const matches = findMobileCuaElements(snap.tree, { ...q, limit: targetLimit });
              if (q.index !== undefined) {
                return matches[q.index] ? [matches[q.index]!] : [];
              }
              return matches;
            }

            case "exists": {
              const q = parseQuery(first, second);
              const snap = await getSnapshotForQuery(q, opCtx.signal);
              const needed = (q.index ?? 0) + 1;
              const matches = findMobileCuaElements(snap.tree, { ...q, limit: needed });
              return matches.length >= needed;
            }

            case "waitFor": {
              const q = parseQuery(first, second);
              const waitMs = Math.min(
                Math.max(50, Math.trunc(q.timeoutMs ?? 3_000)),
                opCtx.remainingMs,
              );
              const pollMs = Math.max(50, Math.min(1_000, Math.trunc(q.intervalMs ?? 200)));
              const waitDeadline = Date.now() + waitMs;
              const idx = q.index ?? 0;
              while (true) {
                const snap = await takeScriptSnapshot(
                  {
                    ...(q.interactiveOnly !== undefined ? { interactiveOnly: q.interactiveOnly } : {}),
                    ...(q.maxDepth !== undefined ? { maxDepth: q.maxDepth } : {}),
                  },
                  opCtx.signal,
                );
                const matches = findMobileCuaElements(snap.tree, { ...q, limit: idx + 1 });
                if (matches[idx]) {
                  return matches[idx]!;
                }
                if (Date.now() >= waitDeadline) {
                  throw new Error(`waitFor timed out after ${waitMs}ms waiting for mobile element`);
                }
                await sleepAbortable(
                  Math.min(pollMs, Math.max(1, waitDeadline - Date.now())),
                  opCtx.signal,
                );
              }
            }

            case "waitForGone": {
              const q = parseQuery(first, second);
              const waitMs = Math.min(
                Math.max(50, Math.trunc(q.timeoutMs ?? 3_000)),
                opCtx.remainingMs,
              );
              const pollMs = Math.max(50, Math.min(1_000, Math.trunc(q.intervalMs ?? 200)));
              const waitDeadline = Date.now() + waitMs;
              while (true) {
                const snap = await takeScriptSnapshot(
                  {
                    ...(q.interactiveOnly !== undefined ? { interactiveOnly: q.interactiveOnly } : {}),
                    ...(q.maxDepth !== undefined ? { maxDepth: q.maxDepth } : {}),
                  },
                  opCtx.signal,
                );
                const matches = findMobileCuaElements(snap.tree, { ...q, limit: 1 });
                if (matches.length === 0) {
                  return { gone: true, snapshotId: snap.snapshotId };
                }
                if (Date.now() >= waitDeadline) {
                  throw new Error(
                    `waitForGone timed out after ${waitMs}ms waiting for mobile element to disappear`,
                  );
                }
                await sleepAbortable(
                  Math.min(pollMs, Math.max(1, waitDeadline - Date.now())),
                  opCtx.signal,
                );
              }
            }

            case "waitForApp": {
              const extraOpts = asObjectRecord(second);
              const appId =
                typeof first === "string"
                  ? first.trim()
                  : typeof obj.appId === "string"
                    ? obj.appId.trim()
                    : "";
              if (!appId) {
                throw new Error("INVALID_ARGUMENT: dev.waitForApp requires non-empty `appId`");
              }
              const rawTimeout =
                typeof extraOpts.timeoutMs === "number"
                  ? extraOpts.timeoutMs
                  : typeof obj.timeoutMs === "number"
                    ? obj.timeoutMs
                    : 5_000;
              const rawInterval =
                typeof extraOpts.intervalMs === "number"
                  ? extraOpts.intervalMs
                  : typeof extraOpts.pollMs === "number"
                    ? extraOpts.pollMs
                    : typeof obj.intervalMs === "number"
                      ? obj.intervalMs
                      : typeof obj.pollMs === "number"
                        ? obj.pollMs
                        : 200;
              const waitMs = Math.min(Math.max(50, Math.trunc(rawTimeout)), opCtx.remainingMs);
              const pollMs = Math.max(50, Math.min(1_000, Math.trunc(rawInterval)));
              const waitDeadline = Date.now() + waitMs;
              while (true) {
                const fg = await queryLiveForegroundApp(opCtx.signal);
                if (matchesAppId(fg, appId)) {
                  return { matched: true, foregroundApp: fg };
                }
                if (Date.now() >= waitDeadline) {
                  throw new Error(
                    `waitForApp timed out after ${waitMs}ms waiting for "${appId}" (current: "${fg ?? "unknown"}")`,
                  );
                }
                await sleepAbortable(
                  Math.min(pollMs, Math.max(1, waitDeadline - Date.now())),
                  opCtx.signal,
                );
              }
            }

            case "waitForIdle": {
              const settleMs = Math.max(
                50,
                Math.min(5_000, Math.trunc(typeof obj.settleMs === "number" ? obj.settleMs : 300)),
              );
              const pollMs = Math.max(
                50,
                Math.min(
                  1_000,
                  Math.trunc(
                    typeof obj.intervalMs === "number"
                      ? obj.intervalMs
                      : typeof obj.pollMs === "number"
                        ? obj.pollMs
                        : Math.min(200, settleMs),
                  ),
                ),
              );
              const waitMs = Math.min(
                Math.max(settleMs, Math.trunc(typeof obj.timeoutMs === "number" ? obj.timeoutMs : 5_000)),
                opCtx.remainingMs,
              );
              const waitDeadline = Date.now() + waitMs;
              let prevSnap = await takeScriptSnapshot({}, opCtx.signal);
              let stableSince = Date.now();
              while (true) {
                const leftMs = waitDeadline - Date.now();
                if (leftMs <= 0) {
                  throw new Error(`waitForIdle timed out after ${waitMs}ms waiting for UI to settle`);
                }
                await sleepAbortable(Math.min(pollMs, leftMs), opCtx.signal);
                const nextSnap = await takeScriptSnapshot({}, opCtx.signal);
                const diff = computeMobileCuaTreeDiff(prevSnap.snapshotId, prevSnap.tree, nextSnap.tree);
                const isUnchanged =
                  diff.added.length === 0 &&
                  diff.removedRefs.length === 0 &&
                  diff.changed.length === 0;
                if (isUnchanged) {
                  const settledMs = Date.now() - stableSince;
                  if (settledMs >= settleMs) {
                    return { idle: true, snapshotId: nextSnap.snapshotId, settledMs };
                  }
                } else {
                  stableSince = Date.now();
                }
                prevSnap = nextSnap;
              }
            }

            case "tapMatch": {
              const q = parseQuery(first, second);
              const snap = await getSnapshotForQuery(q, opCtx.signal);
              const idx = q.index ?? 0;
              const matches = findMobileCuaElements(snap.tree, { ...q, limit: Math.max(idx + 1, 20) });
              const matched = matches[idx];
              if (!matched) {
                throw new Error(
                  `tapMatch found ${matches.length} matching mobile element(s), none at index ${idx}`,
                );
              }
              const res = await executeActionForScript(
                {
                  deviceId: device.deviceId,
                  action: "tap",
                  target: matched.ref,
                  snapshotId: snap.snapshotId,
                },
                opCtx.signal,
              );
              return { ...res, snapshotId: snap.snapshotId, matched };
            }

            case "tap":
            case "doubleTap":
            case "longPress": {
              const actionName =
                op === "tap" ? "tap" : op === "doubleTap" ? "double_tap" : "long_press";
              const merged = typeof first === "string" ? { ...asObjectRecord(second), target: first } : obj;
              const target =
                typeof merged.target === "string" && merged.target.trim().length > 0
                  ? merged.target.trim()
                  : undefined;
              return executeActionForScript(
                {
                  deviceId: device.deviceId,
                  action: actionName,
                  ...(target ? { target } : {}),
                  ...(typeof merged.snapshotId === "string" ? { snapshotId: merged.snapshotId } : {}),
                  ...(merged.point !== undefined ? { point: merged.point as MobileCuaPoint } : {}),
                  ...(typeof merged.durationMs === "number" ? { durationMs: merged.durationMs } : {}),
                },
                opCtx.signal,
              );
            }

            case "swipe": {
              const merged =
                typeof first === "string" ? { ...asObjectRecord(second), direction: first } : obj;
              return executeActionForScript(
                {
                  deviceId: device.deviceId,
                  action: "swipe",
                  ...(merged.point !== undefined ? { point: merged.point as MobileCuaPoint } : {}),
                  ...(merged.endPoint !== undefined
                    ? { endPoint: merged.endPoint as MobileCuaPoint }
                    : {}),
                  ...(typeof merged.direction === "string"
                    ? { direction: merged.direction as MobileCuaActionParams["direction"] }
                    : {}),
                  ...(typeof merged.durationMs === "number" ? { durationMs: merged.durationMs } : {}),
                },
                opCtx.signal,
              );
            }

            case "scrollUntil": {
              const extraOpts = asObjectRecord(second);
              const merged: Record<string, unknown> =
                typeof first === "string"
                  ? { textContains: first, ...extraOpts }
                  : { ...obj, ...extraOpts };
              const q = parseQuery(merged);
              const direction =
                typeof merged.direction === "string" &&
                (merged.direction === "up" ||
                  merged.direction === "down" ||
                  merged.direction === "left" ||
                  merged.direction === "right")
                  ? merged.direction
                  : "up";
              const maxSwipes = Math.max(
                1,
                Math.min(20, Math.trunc(typeof merged.maxSwipes === "number" ? merged.maxSwipes : 6)),
              );
              const settleMs = Math.max(
                0,
                Math.min(3_000, Math.trunc(typeof merged.settleMs === "number" ? merged.settleMs : 250)),
              );
              const durationMs =
                typeof merged.durationMs === "number" ? merged.durationMs : undefined;
              const shouldTap = merged.tap === true;
              const idx = q.index ?? 0;

              let snap = await getSnapshotForQuery(q, opCtx.signal);
              for (let swipeIdx = 0; swipeIdx <= maxSwipes; swipeIdx += 1) {
                const matches = findMobileCuaElements(snap.tree, {
                  ...q,
                  limit: Math.max(idx + 1, 20),
                });
                const matched = matches[idx];
                if (matched) {
                  let tapResult: MobileCuaActionResult | undefined;
                  if (shouldTap) {
                    tapResult = await executeActionForScript(
                      {
                        deviceId: device.deviceId,
                        action: "tap",
                        target: matched.ref,
                        snapshotId: snap.snapshotId,
                      },
                      opCtx.signal,
                    );
                  }
                  return {
                    found: true,
                    swipes: swipeIdx,
                    snapshotId: snap.snapshotId,
                    node: matched,
                    ...(tapResult ? { tapResult } : {}),
                  };
                }
                if (swipeIdx >= maxSwipes) break;
                await executeActionForScript(
                  {
                    deviceId: device.deviceId,
                    action: "swipe",
                    direction,
                    ...(durationMs !== undefined ? { durationMs } : {}),
                  },
                  opCtx.signal,
                );
                if (settleMs > 0) {
                  await sleepAbortable(
                    Math.min(settleMs, Math.max(1, opCtx.remainingMs)),
                    opCtx.signal,
                  );
                }
                snap = await takeScriptSnapshot(
                  {
                    ...(q.interactiveOnly !== undefined ? { interactiveOnly: q.interactiveOnly } : {}),
                    ...(q.maxDepth !== undefined ? { maxDepth: q.maxDepth } : {}),
                  },
                  opCtx.signal,
                );
              }
              throw new Error(
                `SCROLL_UNTIL_NOT_FOUND: Mobile element not found after ${maxSwipes} ${direction} swipe(s)`,
              );
            }

            case "typeText": {
              if ((first === undefined || first === null) && typeof second === "string") {
                throw new MobileCuaError(
                  "UNSUPPORTED_ACTION",
                  "dev.typeText(target, text) received undefined `target` — note that `dev.find(q)` returns an array `node[]`, so use `nodes[0]?.ref` or pass `{ text }` to type into the currently focused field",
                );
              }
              if (Array.isArray(first) && typeof second === "string") {
                throw new MobileCuaError(
                  "UNSUPPORTED_ACTION",
                  "dev.typeText(target, text) received an array as `target` — `dev.find(q)` returns `node[]`, so pass `nodes[0]?.ref` or `{ target: nodes[0]?.ref, text }`",
                );
              }
              let merged: Record<string, unknown>;
              if (typeof first === "string") {
                if (typeof second === "string") {
                  merged = { ...asObjectRecord(args[2]), target: first, text: second };
                } else {
                  merged = { ...asObjectRecord(second), text: first };
                }
              } else {
                merged = obj;
              }
              const text = typeof merged.text === "string" ? merged.text : undefined;
              if (text === undefined) {
                throw new MobileCuaError("UNSUPPORTED_ACTION", "dev.typeText requires `text`");
              }
              return executeActionForScript(
                {
                  deviceId: device.deviceId,
                  action: "type_text",
                  text,
                  ...(typeof merged.target === "string" ? { target: merged.target } : {}),
                  ...(typeof merged.snapshotId === "string" ? { snapshotId: merged.snapshotId } : {}),
                },
                opCtx.signal,
              );
            }

            case "pressKey": {
              const key =
                typeof first === "string"
                  ? first
                  : typeof obj.key === "string"
                    ? obj.key
                    : undefined;
              if (!key) {
                throw new MobileCuaError("UNSUPPORTED_ACTION", "dev.pressKey requires `key`");
              }
              return executeActionForScript(
                { deviceId: device.deviceId, action: "press_key", key },
                opCtx.signal,
              );
            }

            case "back":
              return executeActionForScript(
                { deviceId: device.deviceId, action: "back" },
                opCtx.signal,
              );

            case "home":
              return executeActionForScript(
                { deviceId: device.deviceId, action: "home" },
                opCtx.signal,
              );

            case "launchApp": {
              const appId =
                typeof first === "string"
                  ? first.trim()
                  : typeof obj.appId === "string"
                    ? obj.appId.trim()
                    : "";
              if (!appId) {
                throw new MobileCuaError("UNSUPPORTED_ACTION", "dev.launchApp requires `appId`");
              }
              return executeActionForScript(
                { deviceId: device.deviceId, action: "launch_app", appId },
                opCtx.signal,
              );
            }

            case "stopApp": {
              const appId =
                typeof first === "string"
                  ? first.trim()
                  : typeof obj.appId === "string"
                    ? obj.appId.trim()
                    : "";
              if (!appId) {
                throw new MobileCuaError("UNSUPPORTED_ACTION", "dev.stopApp requires `appId`");
              }
              return executeActionForScript(
                { deviceId: device.deviceId, action: "stop_app", appId },
                opCtx.signal,
              );
            }

            case "openUrl": {
              const url =
                typeof first === "string"
                  ? first.trim()
                  : typeof obj.url === "string"
                    ? obj.url.trim()
                    : "";
              if (!url) {
                throw new MobileCuaError("UNSUPPORTED_ACTION", "dev.openUrl requires `url`");
              }
              return executeActionForScript(
                { deviceId: device.deviceId, action: "open_url", url },
                opCtx.signal,
              );
            }

            case "foregroundApp":
              return queryLiveForegroundApp(opCtx.signal);

            case "assert":
            case "assertVisible":
            case "assertGone": {
              const isQueryOp =
                op === "assertVisible" ||
                op === "assertGone" ||
                (first !== null && typeof first === "object" && !Array.isArray(first));
              const customMsg =
                typeof second === "string" && second.trim().length > 0
                  ? second.trim()
                  : typeof asObjectRecord(second).message === "string"
                    ? String(asObjectRecord(second).message).trim()
                    : undefined;

              if (!isQueryOp) {
                if (!first) {
                  throw new Error(
                    `ASSERTION_FAILED: ${customMsg || "Condition evaluated to falsy"}`,
                  );
                }
                return { ok: true };
              }

              const q = parseQuery(first, typeof second === "object" ? second : undefined);
              const wantGone = op === "assertGone" || (op === "assert" && q.gone === true);
              const rawTimeoutMs =
                typeof q.timeoutMs === "number" && Number.isFinite(q.timeoutMs)
                  ? Math.max(0, Math.trunc(q.timeoutMs))
                  : 0;
              const effectiveTimeoutMs = Math.min(rawTimeoutMs, opCtx.remainingMs);
              const pollMs = Math.max(50, Math.min(1_000, Math.trunc(q.intervalMs ?? 150)));
              const assertDeadline = Date.now() + effectiveTimeoutMs;
              const idx = q.index ?? 0;
              let attempt = 0;

              while (true) {
                const snap =
                  attempt === 0 && effectiveTimeoutMs === 0
                    ? await getSnapshotForQuery(q, opCtx.signal)
                    : await takeScriptSnapshot(
                        {
                          ...(q.interactiveOnly !== undefined
                            ? { interactiveOnly: q.interactiveOnly }
                            : {}),
                          ...(q.maxDepth !== undefined ? { maxDepth: q.maxDepth } : {}),
                        },
                        opCtx.signal,
                      );
                attempt += 1;
                const matches = findMobileCuaElements(snap.tree, { ...q, limit: idx + 1 });
                const satisfied = wantGone ? matches.length === 0 : Boolean(matches[idx]);
                if (satisfied) {
                  return {
                    ok: true,
                    snapshotId: snap.snapshotId,
                    ...(!wantGone && matches[idx] ? { node: matches[idx] } : {}),
                  };
                }
                const leftMs = assertDeadline - Date.now();
                if (leftMs <= 0) {
                  throw new Error(
                    `ASSERTION_FAILED: ${customMsg || q.message || `Expected mobile element ${wantGone ? "to be gone" : "to be visible"}`}`,
                  );
                }
                await sleepAbortable(Math.min(pollMs, leftMs), opCtx.signal);
              }
            }

            case "assertForegroundApp": {
              const extraOpts = asObjectRecord(second);
              const expectedApp =
                typeof first === "string"
                  ? first.trim()
                  : typeof obj.appId === "string"
                    ? obj.appId.trim()
                    : "";
              if (!expectedApp) {
                throw new Error(
                  "INVALID_ARGUMENT: dev.assertForegroundApp requires non-empty `appId`",
                );
              }
              const customMsg =
                typeof second === "string" && second.trim().length > 0
                  ? second.trim()
                  : typeof extraOpts.message === "string" && extraOpts.message.trim().length > 0
                    ? extraOpts.message.trim()
                    : typeof obj.message === "string" && obj.message.trim().length > 0
                      ? obj.message.trim()
                      : undefined;
              const rawTimeoutMs =
                typeof extraOpts.timeoutMs === "number"
                  ? extraOpts.timeoutMs
                  : typeof obj.timeoutMs === "number"
                    ? obj.timeoutMs
                    : 0;
              const effectiveTimeoutMs = Math.max(0, Math.min(Math.trunc(rawTimeoutMs), opCtx.remainingMs));
              const pollMs = Math.max(
                50,
                Math.min(
                  1_000,
                  Math.trunc(
                    typeof extraOpts.intervalMs === "number"
                      ? extraOpts.intervalMs
                      : typeof obj.intervalMs === "number"
                        ? obj.intervalMs
                        : 150,
                  ),
                ),
              );
              const assertDeadline = Date.now() + effectiveTimeoutMs;
              while (true) {
                const fg = await queryLiveForegroundApp(opCtx.signal);
                if (matchesAppId(fg, expectedApp)) {
                  return { ok: true, foregroundApp: fg };
                }
                const leftMs = assertDeadline - Date.now();
                if (leftMs <= 0) {
                  throw new Error(
                    `ASSERTION_FAILED: ${customMsg || `Expected foreground app "${expectedApp}", got "${fg ?? "unknown"}"`}`,
                  );
                }
                await sleepAbortable(Math.min(pollMs, leftMs), opCtx.signal);
              }
            }

            case "screenshot": {
              if (keyframes.length >= MAX_MOBILE_SCRIPT_KEYFRAMES) {
                throw new Error(
                  `MOBILE_CUA_SCRIPT_KEYFRAME_LIMIT: dev.screenshot() is capped at ${MAX_MOBILE_SCRIPT_KEYFRAMES} keyframes per script`,
                );
              }
              const label =
                typeof obj.label === "string" && obj.label.trim().length > 0
                  ? redactText(obj.label.trim()).slice(0, 120)
                  : undefined;
              const shotParams = MobileCuaScreenshotParamsSchema.parse({
                deviceId: device.deviceId,
                format: obj.format === "png" ? "png" : (params.screenshotFormat ?? "jpeg"),
                quality:
                  typeof obj.quality === "number"
                    ? obj.quality
                    : (params.screenshotQuality ?? 75),
                ...(typeof obj.maxWidth === "number"
                  ? { maxWidth: obj.maxWidth }
                  : params.screenshotMaxWidth !== undefined
                    ? { maxWidth: params.screenshotMaxWidth }
                    : {}),
                inlineImage: true,
                ...(params.policyAssumedTier ? { policyAssumedTier: params.policyAssumedTier } : {}),
              });
              const shot = await this.screenshotUnlocked(shotParams, {
                signal: opCtx.signal,
                device,
                onDriverCall: () => {
                  driverCalls += 1;
                },
              });
              lastDriverUsed = shot.driverUsed;
              if (shot.foregroundApp) lastForegroundApp = shot.foregroundApp;
              keyframes.push({
                ...(label ? { label } : {}),
                screenshot: shot,
              });
              return {
                screenshotId: shot.screenshotId,
                ...(label ? { label } : {}),
                mimeType: shot.mimeType,
                byteSize: shot.byteSize,
                ...(shot.imageSizePx ? { imageSizePx: shot.imageSizePx } : {}),
                ...(shot.screenSize ? { screenSize: shot.screenSize } : {}),
                driverUsed: shot.driverUsed,
              };
            }
          }
        },
      };

      const replPoolKey = params.replSessionId
        ? `${normalizeMobileCuaDeviceId(device.deviceId)}::${params.replSessionId}`
        : undefined;
      let replReused: boolean | undefined;

      try {
        const runResult = replPoolKey
          ? await this.replPool.run(replPoolKey, scriptHost, {
              script: params.script,
              maxOps: params.maxOps,
              timeoutMs: params.timeoutMs,
              signal: opts?.signal,
              reset: params.resetRepl === true,
            })
          : await runSandboxedMobileCuaScript(scriptHost, {
              script: params.script,
              maxOps: params.maxOps,
              timeoutMs: params.timeoutMs,
              signal: opts?.signal,
            });
        if ("replReused" in runResult && typeof runResult.replReused === "boolean") {
          replReused = runResult.replReused;
        }

        let finalSnapshot: MobileCuaSnapshotResult | undefined;
        let finalScreenshot: MobileCuaScreenshotResult | undefined;
        let finalObserveWarning: string | undefined;

        if (params.finalObserve === "snapshot" || params.finalObserve === "delta_snapshot") {
          try {
            finalSnapshot = await this.snapshotUnlocked(
              MobileCuaSnapshotParamsSchema.parse({
                deviceId: device.deviceId,
                maxDepth: params.snapshotMaxDepth ?? 12,
                interactiveOnly: params.snapshotInteractiveOnly ?? true,
                delta: params.finalObserve === "delta_snapshot",
                ...(params.policyAssumedTier ? { policyAssumedTier: params.policyAssumedTier } : {}),
              }),
              {
                signal: opts?.signal,
                device,
                onDriverCall: () => {
                  driverCalls += 1;
                },
              },
            );
            lastDriverUsed = finalSnapshot.driverUsed;
            lastSnapshotId = finalSnapshot.snapshotId;
            if (finalSnapshot.foregroundApp) lastForegroundApp = finalSnapshot.foregroundApp;
          } catch (obsErr) {
            if (opts?.signal?.aborted || !isRecoverableFinalSnapshotError(obsErr)) {
              throw obsErr;
            }
            const safeReason = redactText(
              obsErr instanceof Error ? obsErr.message : String(obsErr),
            );
            finalObserveWarning = `Script completed (opsExecuted=${runResult.opsExecuted}), but finalObserve="${params.finalObserve}" snapshot failed: ${safeReason}`;
          }
        } else if (params.finalObserve === "screenshot") {
          finalScreenshot = await this.screenshotUnlocked(
            MobileCuaScreenshotParamsSchema.parse({
              deviceId: device.deviceId,
              format: params.screenshotFormat ?? "png",
              ...(params.screenshotQuality !== undefined ? { quality: params.screenshotQuality } : {}),
              ...(params.screenshotMaxWidth !== undefined
                ? { maxWidth: params.screenshotMaxWidth }
                : {}),
              ...(params.inlineImage !== undefined ? { inlineImage: params.inlineImage } : {}),
              ...(params.policyAssumedTier ? { policyAssumedTier: params.policyAssumedTier } : {}),
            }),
            {
              signal: opts?.signal,
              device,
              onDriverCall: () => {
                driverCalls += 1;
              },
            },
          );
          lastDriverUsed = finalScreenshot.driverUsed;
          if (finalScreenshot.foregroundApp) lastForegroundApp = finalScreenshot.foregroundApp;
        }

        return MobileCuaScriptResultSchema.parse({
          ok: true,
          deviceId: device.deviceId,
          platform: device.platform,
          kind: device.kind,
          ...(runResult.hasResult ? { result: runResult.result } : {}),
          logs: runResult.logs,
          opsExecuted: runResult.opsExecuted,
          ...(lastSnapshotId ? { lastSnapshotId } : {}),
          stateSummary: {
            deviceId: device.deviceId,
            platform: device.platform,
            kind: device.kind,
            ...(lastForegroundApp ? { foregroundApp: lastForegroundApp } : {}),
            driverUsed: lastDriverUsed,
            opsExecuted: runResult.opsExecuted,
            driverCalls,
            durationMs: Math.max(0, Date.now() - startedAt),
            ...(lastSnapshotId ? { lastSnapshotId } : {}),
          },
          ...(keyframes.length > 0 ? { keyframes } : {}),
          ...(finalSnapshot ? { finalSnapshot } : {}),
          ...(finalScreenshot ? { finalScreenshot } : {}),
          ...(finalObserveWarning ? { finalObserveWarning } : {}),
          ...(params.replSessionId ? { replSessionId: params.replSessionId } : {}),
          ...(replReused !== undefined ? { replReused } : {}),
        });
      } catch (err) {
        if (err instanceof MobileCuaScriptExecutionError && !opts?.signal?.aborted) {
          let finalSnapshot: MobileCuaSnapshotResult | undefined;
          let finalScreenshot: MobileCuaScreenshotResult | undefined;
          try {
            if (params.finalObserve === "screenshot") {
              finalScreenshot = await this.screenshotUnlocked(
                MobileCuaScreenshotParamsSchema.parse({
                  deviceId: device.deviceId,
                  format: params.screenshotFormat ?? "jpeg",
                  quality: params.screenshotQuality ?? 75,
                  ...(params.screenshotMaxWidth !== undefined
                    ? { maxWidth: params.screenshotMaxWidth }
                    : {}),
                  inlineImage: params.inlineImage ?? true,
                  ...(params.policyAssumedTier ? { policyAssumedTier: params.policyAssumedTier } : {}),
                }),
                {
                  signal: opts?.signal,
                  device,
                  onDriverCall: () => {
                    driverCalls += 1;
                  },
                },
              );
              lastDriverUsed = finalScreenshot.driverUsed;
              if (finalScreenshot.foregroundApp) lastForegroundApp = finalScreenshot.foregroundApp;
            } else if (params.finalObserve !== "none") {
              finalSnapshot = await this.snapshotUnlocked(
                MobileCuaSnapshotParamsSchema.parse({
                  deviceId: device.deviceId,
                  maxDepth: params.snapshotMaxDepth ?? 12,
                  interactiveOnly: params.snapshotInteractiveOnly ?? true,
                  delta: false,
                  ...(params.policyAssumedTier ? { policyAssumedTier: params.policyAssumedTier } : {}),
                }),
                {
                  signal: opts?.signal,
                  device,
                  onDriverCall: () => {
                    driverCalls += 1;
                  },
                },
              );
              lastDriverUsed = finalSnapshot.driverUsed;
              lastSnapshotId = finalSnapshot.snapshotId;
              if (finalSnapshot.foregroundApp) lastForegroundApp = finalSnapshot.foregroundApp;
            }
          } catch (obsErr) {
            if (obsErr instanceof MobileCuaError && FATAL_SCRIPT_ERROR_CODES.has(obsErr.code)) {
              throw obsErr;
            }
          }

          return MobileCuaScriptResultSchema.parse({
            ok: false,
            error: redactText(err.errorMessage),
            ...(err.failedOp ? { failedOp: err.failedOp } : {}),
            deviceId: device.deviceId,
            platform: device.platform,
            kind: device.kind,
            logs: err.logs.map(redactText),
            opsExecuted: err.opsExecuted,
            ...(lastSnapshotId ? { lastSnapshotId } : {}),
            stateSummary: {
              deviceId: device.deviceId,
              platform: device.platform,
              kind: device.kind,
              ...(lastForegroundApp ? { foregroundApp: lastForegroundApp } : {}),
              driverUsed: lastDriverUsed,
              opsExecuted: err.opsExecuted,
              driverCalls,
              durationMs: Math.max(0, Date.now() - startedAt),
              ...(lastSnapshotId ? { lastSnapshotId } : {}),
            },
            ...(keyframes.length > 0 ? { keyframes } : {}),
            ...(finalSnapshot ? { finalSnapshot, recoverySnapshot: finalSnapshot } : {}),
            ...(finalScreenshot ? { finalScreenshot } : {}),
            ...(params.replSessionId ? { replSessionId: params.replSessionId } : {}),
            ...(replReused !== undefined ? { replReused } : {}),
          });
        }
        if (typedSecrets.length > 0 && err instanceof Error) {
          const scrubbed = redactText(err.message);
          if (scrubbed !== err.message) {
            if (err instanceof MobileCuaError) {
              throw new MobileCuaError(err.code, scrubbed, err.details);
            }
            throw new Error(scrubbed);
          }
        }
        throw err;
      } finally {
        this.invalidateSnapshotCache(device.deviceId);
      }
    });
  }

  /**
   * Returns recent secret-free recorded mobile actions for a device.
   */
  public getTrajectory(deviceId: string, maxEntries?: number): MobileCuaTrajectoryEntry[] {
    return this.trajectoryStore.getTrajectory(deviceId, maxEntries);
  }

  /**
   * Compiles the recent secret-free trajectory for a device into a parameterized, validated
   * `MobileCuaFlow` with ranked stable locators and zero `@mN` references.
   */
  public async compileFlow(
    rawParams: MobileCuaFlowCompileInput,
    opts?: { signal?: AbortSignal },
  ): Promise<MobileCuaFlow> {
    const params = MobileCuaFlowCompileParamsSchema.parse(rawParams);
    return this.withDeviceLock(params.deviceId, async () => {
      const device = await this.resolveDevice(params.deviceId, { signal: opts?.signal });
      this.assertOperationAllowed(device, "read");
      const trajectory = this.trajectoryStore.getTrajectory(
        device.deviceId,
        params.maxTrajectoryEntries,
      );
      return compileMobileCuaFlow(params, {
        platform: device.platform,
        foregroundApp: device.foregroundApp,
        trajectory,
      });
    });
  }

  /**
   * Executes a compiled `MobileCuaFlow` with 0 LLM turns and 0 Worker spawns inside ONE
   * outer `withDeviceLock(deviceId)` (zero re-entrant deadlock).
   */
  public async runFlow(
    rawParams: MobileCuaFlowRunInput,
    opts?: { signal?: AbortSignal },
  ): Promise<MobileCuaFlowRunResult> {
    const params = MobileCuaFlowRunParamsSchema.parse(rawParams);
    return this.withDeviceLock(params.deviceId, async () => {
      const device = await this.resolveDevice(params.deviceId, { signal: opts?.signal });
      this.assertOperationAllowed(device, "write", undefined, params.policyAssumedTier);
      this.invalidateSnapshotCache(device.deviceId);

      let driverCalls = 0;
      let lastDriverUsed: MobileCuaDriverKind = device.driver;

      const redactWithSecrets = (text: string, extraSecrets: ReadonlySet<string>): string =>
        scrubSensitiveString(text, [...extraSecrets]);

      const scrubFlowError = (err: unknown, extraSecrets: ReadonlySet<string>): Error => {
        if (err instanceof MobileCuaError) {
          const safeMsg = redactWithSecrets(err.message, extraSecrets);
          return safeMsg === err.message ? err : new MobileCuaError(err.code, safeMsg, err.details);
        }
        if (err instanceof Error) {
          const safeMsg = redactWithSecrets(err.message, extraSecrets);
          if (safeMsg === err.message) return err;
          const wrapped = new Error(safeMsg);
          wrapped.name = err.name;
          return wrapped;
        }
        return new Error(redactWithSecrets(String(err), extraSecrets));
      };

      try {
        return await executeMobileCuaFlow(
          params,
          device,
          {
            takeSnapshot: async (snapParams) => {
              const snap = await this.snapshotUnlocked(
                {
                  ...snapParams,
                  refresh: true,
                  ...(params.policyAssumedTier ? { policyAssumedTier: params.policyAssumedTier } : {}),
                },
                {
                  signal: opts?.signal,
                  device,
                  onDriverCall: () => {
                    driverCalls += 1;
                  },
                },
              );
              lastDriverUsed = snap.driverUsed;
              return snap;
            },
            takeScreenshot: async (shotParams) => {
              const shot = await this.screenshotUnlocked(
                {
                  ...shotParams,
                  ...(params.policyAssumedTier ? { policyAssumedTier: params.policyAssumedTier } : {}),
                },
                {
                  signal: opts?.signal,
                  device,
                  onDriverCall: () => {
                    driverCalls += 1;
                  },
                },
              );
              lastDriverUsed = shot.driverUsed;
              return shot;
            },
            executeAction: async (actParams) => {
              const res = await this.actionUnlocked(
                {
                  ...actParams,
                  ...(params.policyAssumedTier ? { policyAssumedTier: params.policyAssumedTier } : {}),
                },
                {
                  signal: opts?.signal,
                  device,
                  recordTrajectory: false,
                  onDriverCall: () => {
                    driverCalls += 1;
                  },
                },
              );
              lastDriverUsed = res.driverUsed;
              return res;
            },
            getForegroundApp: async () => {
              if (!this.backend.getForegroundApp) {
                return device.foregroundApp;
              }
              driverCalls += 1;
              const fg = await this.backend
                .getForegroundApp(device, { signal: opts?.signal })
                .catch(() => device.foregroundApp);
              if (fg) {
                this.assertOperationAllowed(
                  { ...device, foregroundApp: fg },
                  "write",
                  undefined,
                  params.policyAssumedTier,
                );
              }
              return fg;
            },
            getDriverCallCount: () => driverCalls,
            getLastDriverUsed: () => lastDriverUsed,
            redactText: redactWithSecrets,
            scrubError: scrubFlowError,
            extractErrorCode: extractMobileCuaErrorCodeFromUnknown,
          },
          { signal: opts?.signal },
        );
      } finally {
        this.invalidateSnapshotCache(device.deviceId);
      }
    });
  }

  // ---------- Strict Real-`ack` Live Mobile Screen Streaming ----------

  /**
   * Starts a strict real-`ack` paced live screen stream for a single viewer (`streamId`).
   * Emits frame `seq = 1` immediately upon start, then STRICTLY WAITS for matching real
   * `ackStream(streamId, seq)` before capturing and emitting `seq + 1` (ZERO synthetic acks!).
   */
  public async startStream(
    rawParams: MobileCuaStreamStartInput,
    callbacks: MobileCuaStreamCallbacks,
    opts?: { signal?: AbortSignal },
  ): Promise<{ streamId: string; deviceId: string; maxFps: number; format: "jpeg" | "png" }> {
    const params = MobileCuaStreamStartParamsSchema.parse(rawParams);
    if (this.activeStreams.has(params.streamId)) {
      this.stopStream(params.streamId, "replaced");
    }

    const device = await this.resolveDevice(params.deviceId, { signal: opts?.signal });
    this.assertOperationAllowed(device, "screenshot");

    const abortController = new AbortController();
    let cleanupExternalAbort: (() => void) | undefined;
    if (opts?.signal) {
      const onExternalAbort = () => {
        this.stopStream(params.streamId, "aborted");
      };
      if (opts.signal.aborted) {
        abortController.abort();
        throw new Error("Mobile stream start aborted");
      }
      opts.signal.addEventListener("abort", onExternalAbort, { once: true });
      cleanupExternalAbort = () => opts.signal?.removeEventListener("abort", onExternalAbort);
    }

    const stream: ActiveMobileStream = {
      streamId: params.streamId,
      deviceId: device.deviceId,
      device,
      params,
      callbacks,
      minFrameIntervalMs: Math.max(1, Math.floor(1000 / params.maxFps)),
      lastSentSeq: 0,
      lastAckedSeq: 0,
      lastFrameSentAt: 0,
      inFlight: false,
      stopped: false,
      pendingTimer: null,
      abortController,
      cleanupExternalAbort,
    };
    this.activeStreams.set(params.streamId, stream);

    // Emit frame seq=1 immediately; subsequent frames ONLY fire after real ackStream(streamId, seq).
    await this.captureAndEmitStreamFrame(stream);

    return {
      streamId: params.streamId,
      deviceId: device.deviceId,
      maxFps: params.maxFps,
      format: params.format,
    };
  }

  /**
   * Delivers a genuine client `ack` for `seq`. ONLY when `seq === stream.lastSentSeq` (and not
   * previously acked) schedules capture of frame `seq + 1` respecting `1000 / maxFps`.
   */
  public ackStream(streamId: string, seq: number): boolean {
    const stream = this.activeStreams.get(streamId);
    if (!stream || stream.stopped) return false;
    if (!Number.isInteger(seq) || seq < 1) return false;
    if (seq !== stream.lastSentSeq || stream.lastAckedSeq >= seq) {
      return false;
    }
    stream.lastAckedSeq = seq;
    if (stream.pendingTimer || stream.inFlight) {
      return true;
    }

    const elapsed = Date.now() - stream.lastFrameSentAt;
    const delayMs = Math.max(0, stream.minFrameIntervalMs - elapsed);
    if (delayMs === 0) {
      queueMicrotask(() => {
        void this.captureAndEmitStreamFrame(stream);
      });
    } else {
      stream.pendingTimer = setTimeout(() => {
        stream.pendingTimer = null;
        void this.captureAndEmitStreamFrame(stream);
      }, delayMs);
      stream.pendingTimer.unref?.();
    }
    return true;
  }

  public stopStream(streamId: string, reason = "stopped"): boolean {
    const stream = this.activeStreams.get(streamId);
    if (!stream) return false;
    return this.terminateStream(stream, reason, true);
  }

  public hasActiveStream(streamId: string): boolean {
    const stream = this.activeStreams.get(streamId);
    return Boolean(stream && !stream.stopped);
  }

  public stopAllStreams(reason = "stopped"): void {
    for (const stream of [...this.activeStreams.values()]) {
      this.terminateStream(stream, reason, true);
    }
  }

  private terminateStream(
    stream: ActiveMobileStream,
    reason: string,
    emitClosed: boolean,
  ): boolean {
    if (stream.stopped) return false;
    stream.stopped = true;
    this.activeStreams.delete(stream.streamId);
    if (stream.pendingTimer) {
      clearTimeout(stream.pendingTimer);
      stream.pendingTimer = null;
    }
    stream.cleanupExternalAbort?.();
    stream.cleanupExternalAbort = undefined;
    try {
      stream.abortController.abort();
    } catch {
      // ignore
    }
    if (emitClosed) {
      try {
        stream.callbacks.onClosed(
          MobileCuaStreamClosedEventSchema.parse({
            streamId: stream.streamId,
            deviceId: stream.deviceId,
            reason,
          }),
        );
      } catch {
        // ignore callback errors
      }
    }
    return true;
  }

  private async captureAndEmitStreamFrame(stream: ActiveMobileStream): Promise<void> {
    if (stream.stopped || stream.inFlight) return;
    stream.inFlight = true;
    try {
      await this.withDeviceLock(stream.deviceId, async () => {
        if (stream.stopped) return;
        // Reuse the stream's resolved device directly (ZERO full 3-OS `listDevices()` per frame!)
        // and run only a lightweight foreground app probe for hard-denylist cutoff.
        let device = stream.device;
        if (this.backend.getForegroundApp) {
          const liveFg = await this.backend
            .getForegroundApp(device, { signal: stream.abortController.signal })
            .catch(() => undefined);
          if (liveFg) {
            device = {
              ...device,
              foregroundApp: liveFg,
              foregroundSensitiveCategory: classifyMobileSensitiveApp(liveFg),
            };
            stream.device = device;
          }
        }
        if (stream.stopped) return;

        // Fail-closed foreground password-manager / authenticator & policy cutoff before every frame!
        const evalRes = evaluateMobileCuaPolicy(this.policy, { device }, "screenshot");
        if (!evalRes.allowed) {
          const closeReason =
            evalRes.reason === "APP_DENYLISTED"
              ? "app_denylisted"
              : (evalRes.reason ?? "policy_denied").toLowerCase();
          this.terminateStream(stream, closeReason, true);
          return;
        }

        const shot = await this.screenshotUnlocked(
          MobileCuaScreenshotParamsSchema.parse({
            deviceId: device.deviceId,
            format: stream.params.format,
            quality: stream.params.quality,
            maxWidth: stream.params.maxWidth,
          }),
          {
            signal: stream.abortController.signal,
            device,
          },
        );
        if (stream.stopped) return;

        // Double-check foregroundApp returned by driver alongside the frame
        if (shot.foregroundApp) {
          stream.device = {
            ...stream.device,
            foregroundApp: shot.foregroundApp,
            foregroundSensitiveCategory: classifyMobileSensitiveApp(shot.foregroundApp),
          };
          if (isHardDenylistedMobileApp(shot.foregroundApp)) {
            this.terminateStream(stream, "app_denylisted", true);
            return;
          }
        }

        stream.lastSentSeq += 1;
        stream.lastFrameSentAt = Date.now();
        const width = shot.imageSizePx?.width ?? shot.screenSize?.width ?? stream.params.maxWidth;
        const height =
          shot.imageSizePx?.height ??
          shot.screenSize?.height ??
          Math.max(1, Math.round((width * 16) / 9));

        const frameEvent = MobileCuaStreamFrameEventSchema.parse({
          streamId: stream.streamId,
          deviceId: shot.deviceId,
          seq: stream.lastSentSeq,
          mimeType: shot.mimeType,
          dataBase64: shot.base64,
          width,
          height,
          timestampMs: stream.lastFrameSentAt,
        });
        stream.callbacks.onFrame(frameEvent);
      });
    } catch (err) {
      if (!stream.stopped) {
        const code = extractMobileCuaErrorCodeFromUnknown(err);
        const closeReason =
          code === "APP_DENYLISTED"
            ? "app_denylisted"
            : code
              ? code.toLowerCase()
              : "capture_error";
        this.terminateStream(stream, closeReason, true);
      }
    } finally {
      stream.inFlight = false;
    }
  }

  public async dispose(): Promise<void> {
    this.stopAllStreams("bridge_disposed");
    await this.replPool.dispose();
    await this.backend.dispose?.();
    this.trajectoryStore.clearAll();
    this.snapshotsByDevice.clear();
    this.snapshotCache.clear();
    this.screenshotsByDevice.clear();
    this.deviceCache.clear();
  }
}
