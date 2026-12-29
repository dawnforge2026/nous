import {
  createContext,
  useCallback,
  useContext,
  useEffect,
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
  id: number;
  options: ConfirmOptions;
  resolve: (accepted: boolean) => void;
  settled: boolean;
}

/**
 * Pure FIFO confirmation queue controller with strict single-settle idempotency.
 * Ensures closing a dialog (e.g. via Escape, overlay click, Cancel, or Dialog.Close)
 * can NEVER double-settle or accidentally dismiss the next queued confirmation dialog.
 */
export class ConfirmQueueController<TOptions = ConfirmOptions> {
  private nextId = 0;
  private queue: Array<{
    id: number;
    options: TOptions;
    resolve: (accepted: boolean) => void;
    settled: boolean;
  }> = [];
  private current: {
    id: number;
    options: TOptions;
    resolve: (accepted: boolean) => void;
    settled: boolean;
  } | null = null;

  get active() {
    return this.current;
  }

  enqueue(options: TOptions): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const entry = {
        id: ++this.nextId,
        options,
        resolve,
        settled: false,
      };
      if (!this.current) {
        this.current = entry;
      } else {
        this.queue.push(entry);
      }
    });
  }

  settle(accepted: boolean, expectedId?: number): boolean {
    const entry = this.current;
    if (!entry || entry.settled) return false;
    if (expectedId !== undefined && entry.id !== expectedId) return false;
    entry.settled = true;
    this.current = this.queue.shift() ?? null;
    entry.resolve(accepted);
    return true;
  }
}

const ConfirmContext = createContext<ConfirmFn | null>(null);

/**
 * Global Radix Dialog confirmation provider replacing all native `window.confirm()` calls
 * (which silently return `false` in macOS WKWebView and expose ugly `tauri.localhost` dialogs on Windows).
 */
export function ConfirmProvider({ children }: { children: ReactNode }) {
  const controllerRef = useRef<ConfirmQueueController<ConfirmOptions> | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new ConfirmQueueController<ConfirmOptions>();
  }
  const [active, setActive] = useState<PendingConfirm | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const confirmBtnRef = useRef<HTMLButtonElement | null>(null);

  const confirm = useCallback<ConfirmFn>((options) => {
    const ctrl = controllerRef.current!;
    const promise = ctrl.enqueue(options);
    setActive(ctrl.active);
    return promise;
  }, []);

  const settle = useCallback((accepted: boolean, expectedId?: number) => {
    const ctrl = controllerRef.current!;
    if (ctrl.settle(accepted, expectedId)) {
      setActive(ctrl.active);
    }
  }, []);

  const isDanger = active?.options.variant === "danger";

  // Keep safe button focus whenever the active confirmation changes (including queued advances):
  // danger confirmations MUST default focus to Cancel, never the red destructive button (PR-A-P2 #4).
  useEffect(() => {
    if (!active) return;
    const frame = window.requestAnimationFrame(() => {
      if (active.options.variant === "danger") {
        cancelBtnRef.current?.focus();
      } else {
        confirmBtnRef.current?.focus();
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [active]);

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      <Dialog.Root
        open={Boolean(active)}
        onOpenChange={(open) => {
          if (!open && active) settle(false, active.id);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="radix-overlay radix-overlay-confirm" />
          <Dialog.Content
            className="radix-content radix-content-confirm"
            style={{ width: "min(440px, calc(100vw - 24px))", padding: 20 }}
            aria-describedby={active?.options.description ? "nous-confirm-desc" : undefined}
            onOpenAutoFocus={(e) => {
              e.preventDefault();
              if (isDanger) {
                cancelBtnRef.current?.focus();
              } else {
                confirmBtnRef.current?.focus();
              }
            }}
            onCloseAutoFocus={(e) => {
              // Prevent Radix Dialog from returning focus back onto an inactive Tabs.Trigger
              // and re-triggering dirty-state confirmation dialogs (PR-A-P0-2).
              e.preventDefault();
            }}
          >
            {active && (
              <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                    <div
                      style={{
                        width: 32,
                        height: 32,
                        borderRadius: "var(--radius-md)",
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
                    <Dialog.Title style={{ margin: 0, fontSize: 15, fontWeight: 650, lineHeight: 1.35 }}>
                      {active.options.title}
                    </Dialog.Title>
                  </div>
                  <Dialog.Close asChild>
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      aria-label="关闭确认框"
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
                      borderRadius: "var(--radius-sm)",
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
                    ref={cancelBtnRef}
                    type="button"
                    data-testid="confirm-dialog-cancel-btn"
                    autoFocus={isDanger}
                    className="ui-btn ui-btn-sm"
                    onClick={() => settle(false, active.id)}
                  >
                    {active.options.cancelLabel ?? "取消"}
                  </button>
                  <button
                    ref={confirmBtnRef}
                    type="button"
                    data-testid="confirm-dialog-confirm-btn"
                    autoFocus={!isDanger}
                    className={`ui-btn ui-btn-sm ${isDanger ? "ui-btn-danger-solid" : "ui-btn-primary"}`}
                    onClick={() => settle(true, active.id)}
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
 * Returns the global Radix Dialog confirmation function (`Promise<boolean>`), or `null`
 * when rendered in an isolated unit test without `<ConfirmProvider>`.
 */
export function useOptionalConfirm(): ConfirmFn | null {
  return useContext(ConfirmContext);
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
