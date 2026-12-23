import {
  createContext,
  useCallback,
  useContext,
  useRef,
  useState,
  type ReactNode,
} from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { AlertTriangle, HelpCircle, X } from "lucide-react";

export interface ConfirmOptions {
  title: string;
  description?: string;
  /** Optional monospace detail block (e.g. file path, worktree path, or commit OID). */
  detail?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  variant?: "danger" | "default";
}

export type ConfirmFn = (options: ConfirmOptions) => Promise<boolean>;

interface PendingConfirm {
  options: ConfirmOptions;
  resolve: (accepted: boolean) => void;
}

const ConfirmContext = createContext<ConfirmFn | null>(null);

/**
 * Global Radix Dialog confirmation provider replacing all native `window.confirm()` calls
 * (which silently return `false` in macOS WKWebView and expose ugly `tauri.localhost` dialogs on Windows).
 */
export function ConfirmProvider({ children }: { children: ReactNode }) {
  const queueRef = useRef<PendingConfirm[]>([]);
  const [active, setActive] = useState<PendingConfirm | null>(null);

  const advanceQueue = useCallback(() => {
    const next = queueRef.current.shift() ?? null;
    setActive(next);
  }, []);

  const confirm = useCallback<ConfirmFn>((options) => {
    return new Promise<boolean>((resolve) => {
      const entry: PendingConfirm = { options, resolve };
      setActive((current) => {
        if (!current) return entry;
        queueRef.current.push(entry);
        return current;
      });
    });
  }, []);

  const settle = useCallback(
    (accepted: boolean) => {
      if (!active) return;
      const resolver = active.resolve;
      advanceQueue();
      resolver(accepted);
    },
    [active, advanceQueue],
  );

  const isDanger = active?.options.variant === "danger";

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      <Dialog.Root
        open={Boolean(active)}
        onOpenChange={(open) => {
          if (!open) settle(false);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="radix-overlay" style={{ zIndex: 90 }} />
          <Dialog.Content
            className="radix-content"
            style={{ zIndex: 91, width: "min(440px, calc(100vw - 24px))", padding: 20 }}
            aria-describedby={active?.options.description ? "nous-confirm-desc" : undefined}
          >
            {active && (
              <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                    <div
                      style={{
                        width: 32,
                        height: 32,
                        borderRadius: 9,
                        flexShrink: 0,
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        background: isDanger ? "var(--status-danger-bg)" : "var(--accent-soft)",
                        color: isDanger ? "var(--status-danger)" : "var(--accent-primary)",
                      }}
                    >
                      {isDanger ? <AlertTriangle size={17} /> : <HelpCircle size={17} />}
                    </div>
                    <Dialog.Title style={{ margin: 0, fontSize: 15.5, fontWeight: 650, lineHeight: 1.35 }}>
                      {active.options.title}
                    </Dialog.Title>
                  </div>
                  <Dialog.Close asChild>
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      aria-label="关闭确认框"
                      onClick={() => settle(false)}
                    >
                      <X size={15} />
                    </button>
                  </Dialog.Close>
                </div>

                {active.options.description && (
                  <Dialog.Description
                    id="nous-confirm-desc"
                    style={{
                      margin: 0,
                      fontSize: 13,
                      lineHeight: 1.6,
                      color: "var(--text-secondary)",
                      whiteSpace: "pre-line",
                    }}
                  >
                    {active.options.description}
                  </Dialog.Description>
                )}

                {active.options.detail && (
                  <div
                    className="mono"
                    style={{
                      padding: "8px 10px",
                      borderRadius: 8,
                      border: "1px solid var(--border-hairline)",
                      background: "var(--bg-subtle)",
                      fontSize: 12,
                      color: "var(--text-primary)",
                      wordBreak: "break-all",
                    }}
                  >
                    {active.options.detail}
                  </div>
                )}

                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
                  <button
                    type="button"
                    className="ui-btn ui-btn-sm"
                    onClick={() => settle(false)}
                  >
                    {active.options.cancelLabel ?? "取消"}
                  </button>
                  <button
                    type="button"
                    autoFocus
                    className={`ui-btn ui-btn-sm ${isDanger ? "ui-btn-danger-solid" : "ui-btn-primary"}`}
                    onClick={() => settle(true)}
                  >
                    {active.options.confirmLabel ?? (isDanger ? "确认删除" : "确认")}
                  </button>
                </div>
              </div>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </ConfirmContext.Provider>
  );
}

/**
 * Returns the global Radix Dialog confirmation function (`Promise<boolean>`).
 */
export function useConfirm(): ConfirmFn {
  const ctx = useContext(ConfirmContext);
  if (!ctx) {
    throw new Error("useConfirm() must be used inside <ConfirmProvider>");
  }
  return ctx;
}
