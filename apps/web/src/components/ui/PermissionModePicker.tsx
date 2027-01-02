import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Check, ChevronDown, Lock, Shield } from "lucide-react";
import {
  SESSION_PERMISSION_MODE_META,
  SESSION_PERMISSION_MODE_RANK,
  SESSION_PERMISSION_MODES,
  type SessionPermissionMode,
} from "../../lib/api.js";

export interface PermissionModePickerProps {
  /** Selected explicit permission mode, or `null` when inheriting parent's effective mode (backward compat). */
  value: SessionPermissionMode | null;
  /** Effective permission mode after parent cap or non-owner lock resolution. */
  effectiveMode: SessionPermissionMode;
  /** Called when the user selects a concrete permission mode. */
  onChange: (next: SessionPermissionMode) => void;
  /**
   * @deprecated SideChat no longer renders a separate "Follow Parent" option;
   * `value: null` displays and highlights the concrete `effectiveMode` directly.
   */
  allowInherit?: boolean;
  /** Parent session effective mode used for monotonic cap gating. */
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
  /** Prefix for option `data-testid` attributes (`${prefix}-${mode}`). */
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
  key: SessionPermissionMode;
  value: SessionPermissionMode;
  testId: string;
  title: string;
  description: string;
  selected: boolean;
  disabled: boolean;
  exceedsParent: boolean;
}

export function buildPermissionModePickerItems(params: {
  value: SessionPermissionMode | null;
  effectiveMode: SessionPermissionMode;
  /** @deprecated Ignored; picker always renders the 4 concrete modes directly. */
  allowInherit?: boolean;
  parentEffectiveMode?: SessionPermissionMode;
  lockedReadOnly?: boolean;
  optionTestIdPrefix?: string;
}): PermissionModePickerItemModel[] {
  const {
    effectiveMode,
    parentEffectiveMode,
    lockedReadOnly = false,
    optionTestIdPrefix = "composer-permission-option",
  } = params;
  const items: PermissionModePickerItemModel[] = [];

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
      selected: effectiveMode === mode,
      disabled: Boolean(lockedReadOnly || exceedsParent),
      exceedsParent,
    });
  }

  return items;
}

export function PermissionModePicker({
  value,
  effectiveMode,
  onChange,
  parentEffectiveMode,
  lockedReadOnly = false,
  lockedBehavior = "badge",
  disabled = false,
  awaitingApproval = false,
  menuHeader,
  title,
  ariaLabel,
  triggerClassName,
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
  const effectiveMeta = SESSION_PERMISSION_MODE_META[effectiveMode];
  const parentMeta = parentEffectiveMode
    ? SESSION_PERMISSION_MODE_META[parentEffectiveMode]
    : undefined;

  const resolvedTitle =
    title ??
    (lockedReadOnly
      ? "Read Only（访客锁定）：非 Owner 外部会话已强制锁定为只读，无法切换写权限"
      : parentMeta
        ? `${effectiveMeta.label}（受主会话权限上限 ${parentMeta.shortLabel} 约束）`
        : `${effectiveMeta.label} — ${effectiveMeta.description}`);

  const resolvedAriaLabel =
    ariaLabel ??
    (lockedReadOnly
      ? "只读（访客锁定）"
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
  const menuItems = buildPermissionModePickerItems({
    value,
    effectiveMode,
    parentEffectiveMode,
    lockedReadOnly,
    optionTestIdPrefix,
  });

  return (
    <DropdownMenu.Root open={open} onOpenChange={onOpenChange}>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          data-testid={triggerTestId}
          data-permission-mode={effectiveMode}
          data-effective-permission-mode={effectiveMode}
          className={triggerClasses}
          disabled={triggerDisabled}
          title={resolvedTitle}
          aria-label={resolvedAriaLabel}
          {...triggerDataAttributes}
        >
          <Shield size={13} color={shieldColor} style={{ flexShrink: 0 }} />
          <span className="nous-composer-permission-label">
            <span>{effectiveMeta.shortLabel}</span>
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
          {menuItems.map((item) => (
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
