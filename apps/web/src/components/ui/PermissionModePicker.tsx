import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Check, ChevronDown, Lock, Shield } from "lucide-react";
import {
  SESSION_PERMISSION_INHERIT_META,
  SESSION_PERMISSION_MODE_META,
  SESSION_PERMISSION_MODE_RANK,
  SESSION_PERMISSION_MODES,
  type SessionPermissionMode,
} from "../../lib/api.js";

export interface PermissionModePickerProps {
  /** Selected explicit permission mode, or `null` when inheriting from parent (`allowInherit`). */
  value: SessionPermissionMode | null;
  /** Effective permission mode after parent cap or non-owner lock resolution. */
  effectiveMode: SessionPermissionMode;
  /** Called when the user selects a mode (`null` for Follow Parent). */
  onChange: (next: SessionPermissionMode | null) => void;
  /** Show the leading "Follow Parent · <effective>" item (used in SideChat). */
  allowInherit?: boolean;
  /** Parent session effective mode used for Follow Parent label and monotonic cap gating. */
  parentEffectiveMode?: SessionPermissionMode;
  /** Whether the session is locked to read-only by non-owner policy. */
  lockedReadOnly?: boolean;
  /**
   * How `lockedReadOnly` renders:
   * - `"badge"`: non-interactive Lock badge (Main composer)
   * - `"disabled"`: disabled trigger button preserving trigger testid (SideChat)
   */
  lockedBehavior?: "badge" | "disabled";
  /** Disable opening/changing the picker. */
  disabled?: boolean;
  /** Highlights the Shield icon with warning color when awaiting approval. */
  awaitingApproval?: boolean;
  /** Optional header caption inside the dropdown menu. */
  menuHeader?: string;
  /** Trigger tooltip override. */
  title?: string;
  /** Trigger aria-label override. */
  ariaLabel?: string;
  /** Additional classes appended to the shared `nous-composer-pill` trigger. */
  triggerClassName?: string;
  /** Additional classes appended to `.nous-composer-permission-desc` inside the trigger. */
  descClassName?: string;
  /** `data-testid` on the trigger button. */
  triggerTestId?: string;
  /** `data-testid` on the locked read-only badge when `lockedBehavior="badge"`. */
  lockedTestId?: string;
  /** `data-testid` on the dropdown menu content. */
  menuTestId?: string;
  /** Prefix for option `data-testid` attributes (`${prefix}-${mode}` and `${prefix}-inherit`). */
  optionTestIdPrefix?: string;
  /** Extra `data-*` attributes forwarded onto the trigger button. */
  triggerDataAttributes?: Record<string, string | undefined>;
  side?: "top" | "bottom";
  align?: "start" | "end";
  sideOffset?: number;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export interface PermissionModePickerItemModel {
  key: "inherit" | SessionPermissionMode;
  value: SessionPermissionMode | null;
  testId: string;
  title: string;
  description: string;
  selected: boolean;
  disabled: boolean;
  exceedsParent: boolean;
  isInherit: boolean;
}

export function buildPermissionModePickerItems(params: {
  value: SessionPermissionMode | null;
  effectiveMode: SessionPermissionMode;
  allowInherit?: boolean;
  parentEffectiveMode?: SessionPermissionMode;
  lockedReadOnly?: boolean;
  optionTestIdPrefix?: string;
}): PermissionModePickerItemModel[] {
  const {
    value,
    effectiveMode,
    allowInherit = false,
    parentEffectiveMode,
    lockedReadOnly = false,
    optionTestIdPrefix = "composer-permission-option",
  } = params;
  const isInherit = allowInherit && value === null;
  const items: PermissionModePickerItemModel[] = [];

  if (allowInherit && parentEffectiveMode) {
    const parentMeta = SESSION_PERMISSION_MODE_META[parentEffectiveMode];
    items.push({
      key: "inherit",
      value: null,
      testId: `${optionTestIdPrefix}-inherit`,
      title: `跟随主会话 · ${parentMeta.shortLabel}`,
      description: SESSION_PERMISSION_INHERIT_META.description,
      selected: isInherit,
      disabled: Boolean(lockedReadOnly),
      exceedsParent: false,
      isInherit: true,
    });
  }

  for (const mode of SESSION_PERMISSION_MODES) {
    const meta = SESSION_PERMISSION_MODE_META[mode];
    const exceedsParent = Boolean(
      parentEffectiveMode &&
        SESSION_PERMISSION_MODE_RANK[mode] > SESSION_PERMISSION_MODE_RANK[parentEffectiveMode],
    );
    items.push({
      key: mode,
      value: mode,
      testId: `${optionTestIdPrefix}-${mode}`,
      title: meta.label,
      description: meta.description,
      selected: !isInherit && (value ?? effectiveMode) === mode,
      disabled: Boolean(lockedReadOnly || exceedsParent),
      exceedsParent,
      isInherit: false,
    });
  }

  return items;
}

export function PermissionModePicker({
  value,
  effectiveMode,
  onChange,
  allowInherit = false,
  parentEffectiveMode,
  lockedReadOnly = false,
  lockedBehavior = "badge",
  disabled = false,
  awaitingApproval = false,
  menuHeader,
  title,
  ariaLabel,
  triggerClassName,
  descClassName,
  triggerTestId = "composer-permission-trigger",
  lockedTestId = "session-permission-locked-readonly",
  menuTestId = "session-permission-mode-select",
  optionTestIdPrefix = "composer-permission-option",
  triggerDataAttributes,
  side = "top",
  align = "start",
  sideOffset = 6,
  open,
  onOpenChange,
}: PermissionModePickerProps) {
  const isInherit = allowInherit && value === null;
  const effectiveMeta = SESSION_PERMISSION_MODE_META[effectiveMode];
  const parentMeta = parentEffectiveMode
    ? SESSION_PERMISSION_MODE_META[parentEffectiveMode]
    : undefined;

  const resolvedTitle =
    title ??
    (lockedReadOnly
      ? "Read Only（访客锁定）：非 Owner 外部会话已强制锁定为只读，无法切换写权限"
      : isInherit
        ? `${SESSION_PERMISSION_INHERIT_META.label} · 当前生效 ${effectiveMeta.shortLabel}`
        : parentMeta
          ? `${effectiveMeta.label}（受主会话权限上限 ${parentMeta.shortLabel} 约束）`
          : `${effectiveMeta.label} — ${effectiveMeta.description}`);

  const resolvedAriaLabel =
    ariaLabel ??
    (lockedReadOnly
      ? "只读（访客锁定）"
      : isInherit
        ? `切换权限模式 (${SESSION_PERMISSION_INHERIT_META.label} · ${effectiveMeta.shortLabel})`
        : `切换会话权限模式 (${effectiveMeta.shortLabel})`);

  if (lockedReadOnly && lockedBehavior === "badge") {
    return (
      <span
        data-testid={lockedTestId}
        data-permission-mode="read_only"
        data-locked="true"
        className="nous-composer-pill nous-composer-permission-locked"
        title={resolvedTitle}
        aria-label={resolvedAriaLabel}
      >
        <Lock size={12} style={{ flexShrink: 0 }} />
        <span className="nous-composer-permission-label">
          <span>{SESSION_PERMISSION_MODE_META.read_only.shortLabel}</span>
          <span className="nous-composer-permission-desc"> · 已锁定</span>
        </span>
      </span>
    );
  }

  const shieldColor = awaitingApproval
    ? "var(--status-warn)"
    : effectiveMode === "read_only"
      ? "var(--text-muted)"
      : "var(--accent-teal)";

  const triggerDisabled = Boolean(disabled || lockedReadOnly);
  const triggerClasses = ["nous-composer-pill", "nous-composer-permission-pill", triggerClassName]
    .filter(Boolean)
    .join(" ");
  const descClasses = ["nous-composer-permission-desc", descClassName].filter(Boolean).join(" ");
  const menuItems = buildPermissionModePickerItems({
    value,
    effectiveMode,
    allowInherit,
    parentEffectiveMode,
    lockedReadOnly,
    optionTestIdPrefix,
  });
  const inheritItem = menuItems.find((item) => item.isInherit) ?? null;
  const modeItems = menuItems.filter((item) => !item.isInherit);

  return (
    <DropdownMenu.Root open={open} onOpenChange={onOpenChange}>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          data-testid={triggerTestId}
          data-permission-mode={isInherit ? "inherit" : effectiveMode}
          data-effective-permission-mode={effectiveMode}
          className={triggerClasses}
          disabled={triggerDisabled}
          title={resolvedTitle}
          aria-label={resolvedAriaLabel}
          {...triggerDataAttributes}
        >
          <Shield size={13} color={shieldColor} style={{ flexShrink: 0 }} />
          <span className="nous-composer-permission-label">
            <span>
              {isInherit ? SESSION_PERMISSION_INHERIT_META.shortLabel : effectiveMeta.shortLabel}
            </span>
            {isInherit && <span className={descClasses}> · {effectiveMeta.shortLabel}</span>}
          </span>
          <ChevronDown size={12} className="nous-composer-pill-chevron" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          data-testid={menuTestId}
          className="radix-menu nous-permission-menu"
          side={side}
          align={align}
          sideOffset={sideOffset}
          collisionPadding={12}
        >
          {menuHeader && <div className="nous-permission-menu-header">{menuHeader}</div>}
          {inheritItem && (
            <>
              <DropdownMenu.Item
                data-testid={inheritItem.testId}
                data-selected={inheritItem.selected ? "true" : "false"}
                className="radix-menu-item nous-permission-menu-item"
                disabled={inheritItem.disabled}
                onSelect={() => {
                  if (!inheritItem.disabled) onChange(null);
                }}
              >
                <span className="nous-permission-menu-main">
                  <span className="nous-permission-menu-title-row">
                    <span className="nous-permission-menu-title">{inheritItem.title}</span>
                  </span>
                  <span className="nous-permission-menu-desc">{inheritItem.description}</span>
                </span>
                {inheritItem.selected && (
                  <Check
                    size={13}
                    color="var(--accent-primary)"
                    className="nous-permission-menu-check"
                  />
                )}
              </DropdownMenu.Item>
              <DropdownMenu.Separator className="nous-permission-menu-sep" />
            </>
          )}
          {modeItems.map((item) => (
            <DropdownMenu.Item
              key={item.key}
              data-testid={item.testId}
              data-selected={item.selected ? "true" : "false"}
              data-exceeds-parent={item.exceedsParent ? "true" : "false"}
              disabled={item.disabled}
              className="radix-menu-item nous-permission-menu-item"
              onSelect={() => {
                if (!item.disabled) onChange(item.value);
              }}
            >
              <span className="nous-permission-menu-main">
                <span className="nous-permission-menu-title-row">
                  <span className="nous-permission-menu-title">{item.title}</span>
                  {item.exceedsParent && (
                    <span className="nous-permission-menu-cap-tag">(超出主会话上限)</span>
                  )}
                </span>
                <span className="nous-permission-menu-desc">{item.description}</span>
              </span>
              {item.selected && (
                <Check
                  size={13}
                  color="var(--accent-primary)"
                  className="nous-permission-menu-check"
                />
              )}
            </DropdownMenu.Item>
          ))}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
