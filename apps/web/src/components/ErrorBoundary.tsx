import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, RefreshCw, RotateCcw, X } from "lucide-react";

const SECRET_PATTERNS: ReadonlyArray<{ re: RegExp; replacement: string }> = [
  { re: /Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, replacement: "Bearer [REDACTED]" },
  { re: /\b(?:sk|pk|tok|ghp|gho|ghu|ghs|xoxb|xoxp|cli|pat)[_-][A-Za-z0-9._-]{8,}/gi, replacement: "[REDACTED]" },
  {
    re: /(\b(?:api[_-]?key|token|secret|password|passwd|cookie|authorization|access[_-]?token)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&]+)/gi,
    replacement: "$1[REDACTED]",
  },
];

/**
 * Sanitizes an error message before rendering in fallback UI so tokens, API keys,
 * cookies, or sensitive headers are never leaked on screen.
 */
export function sanitizeErrorMessage(err: unknown, maxLength = 220): string {
  const raw =
    err instanceof Error
      ? err.message || err.name || "发生未知渲染错误"
      : typeof err === "string"
        ? err
        : "发生未知渲染错误";
  let cleaned = raw.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  for (const { re, replacement } of SECRET_PATTERNS) {
    cleaned = cleaned.replace(re, replacement);
  }
  if (!cleaned) return "发生未知渲染错误";
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 1)}…` : cleaned;
}

export interface ErrorBoundaryProps {
  children: ReactNode;
  scope?: "app" | "modal" | "panel";
  title?: string;
  /** When any entry changes (shallow `Object.is` comparison), resets captured error state automatically. */
  resetKeys?: readonly unknown[];
  onReset?: () => void;
  onClose?: () => void;
  testId?: string;
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

function areResetKeysEqual(
  prev?: readonly unknown[],
  next?: readonly unknown[],
): boolean {
  if (prev === next) return true;
  if (!prev || !next || prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return false;
  }
  return true;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = {
    hasError: false,
    errorMessage: "",
  };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: sanitizeErrorMessage(error),
    };
  }

  override componentDidCatch(error: Error, _info: ErrorInfo): void {
    // Log sanitized summary only; never emit raw secrets.
    if (typeof console !== "undefined" && typeof console.error === "function") {
      console.error(`[Nous ErrorBoundary:${this.props.scope ?? "panel"}]`, sanitizeErrorMessage(error));
    }
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (
      this.state.hasError &&
      this.props.resetKeys &&
      !areResetKeysEqual(prevProps.resetKeys, this.props.resetKeys)
    ) {
      this.setState({ hasError: false, errorMessage: "" });
    }
  }

  handleRetry = (): void => {
    this.setState({ hasError: false, errorMessage: "" });
    this.props.onReset?.();
  };

  handleClose = (): void => {
    this.setState({ hasError: false, errorMessage: "" });
    this.props.onClose?.();
  };

  handleReload = (): void => {
    if (typeof window !== "undefined" && typeof window.location?.reload === "function") {
      window.location.reload();
    }
  };

  override render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const scope = this.props.scope ?? "panel";
    const defaultTitle =
      scope === "app"
        ? "界面出现意外错误"
        : scope === "modal"
          ? "弹窗渲染异常"
          : "面板渲染异常";
    const heading = this.props.title ?? defaultTitle;
    const testId =
      this.props.testId ??
      (scope === "app"
        ? "app-error-boundary-fallback"
        : scope === "modal"
          ? "modal-error-boundary-fallback"
          : "panel-error-boundary-fallback");

    const card = (
      <div
        role="alert"
        data-testid={testId}
        style={{
          width: "100%",
          maxWidth: scope === "app" ? 460 : 400,
          borderRadius: 12,
          border: "1px solid var(--border-strong, #d1d5db)",
          background: "var(--bg-surface, #ffffff)",
          color: "var(--text-primary, #111827)",
          boxShadow: "var(--shadow-md, 0 8px 24px rgba(0, 0, 0, 0.14))",
          padding: scope === "app" ? "22px 24px" : "18px 20px",
          display: "flex",
          flexDirection: "column",
          gap: 12,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
          <span
            style={{
              width: 30,
              height: 30,
              borderRadius: 8,
              background: "var(--status-danger-bg, rgba(239, 68, 68, 0.12))",
              color: "var(--status-danger, #dc2626)",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <AlertTriangle size={16} />
          </span>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ fontSize: 14.5, fontWeight: 650, lineHeight: 1.3 }}>{heading}</div>
            <div style={{ fontSize: 12, color: "var(--text-muted, #6b7280)", marginTop: 2 }}>
              {scope === "app"
                ? "当前视图捕获到未预期异常，可尝试恢复或重新加载页面。"
                : "该区域出现局部异常，当前会话与其他视图不受影响。"}
            </div>
          </div>
          {this.props.onClose && (
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              data-testid="error-boundary-close-icon-btn"
              onClick={this.handleClose}
              aria-label="关闭"
            >
              <X size={14} />
            </button>
          )}
        </div>

        {this.state.errorMessage && (
          <div
            data-testid="error-boundary-message"
            className="mono"
            style={{
              fontSize: 11.5,
              lineHeight: 1.5,
              padding: "8px 10px",
              borderRadius: 8,
              border: "1px solid var(--border-hairline, #e5e7eb)",
              background: "var(--bg-subtle, #f9fafb)",
              color: "var(--text-secondary, #374151)",
              wordBreak: "break-word",
            }}
          >
            {this.state.errorMessage}
          </div>
        )}

        <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 8 }}>
          {this.props.onClose && (
            <button
              type="button"
              className="ui-btn ui-btn-sm"
              data-testid="error-boundary-close-btn"
              onClick={this.handleClose}
            >
              关闭
            </button>
          )}
          <button
            type="button"
            className={scope === "app" ? "ui-btn ui-btn-sm" : "ui-btn ui-btn-primary ui-btn-sm"}
            data-testid="error-boundary-retry-btn"
            onClick={this.handleRetry}
          >
            <RotateCcw size={13} />
            <span>{scope === "app" ? "尝试恢复" : "重试"}</span>
          </button>
          {scope === "app" && (
            <button
              type="button"
              className="ui-btn ui-btn-primary ui-btn-sm"
              data-testid="error-boundary-reload-btn"
              onClick={this.handleReload}
            >
              <RefreshCw size={13} />
              <span>重新加载页面</span>
            </button>
          )}
        </div>
      </div>
    );

    if (scope === "app") {
      return (
        <div
          style={{
            height: "100vh",
            width: "100vw",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 20,
            background: "var(--bg-canvas, #f8fafc)",
          }}
        >
          {card}
        </div>
      );
    }

    if (scope === "modal") {
      return (
        <div
          className="cmdk-overlay"
          onClick={(e) => {
            if (e.target === e.currentTarget) this.handleClose();
          }}
        >
          {card}
        </div>
      );
    }

    return (
      <div
        style={{
          height: "100%",
          width: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 18,
          background: "var(--bg-canvas, #f8fafc)",
        }}
      >
        {card}
      </div>
    );
  }
}
