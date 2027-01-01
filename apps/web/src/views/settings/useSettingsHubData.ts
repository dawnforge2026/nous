import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  createDevicePairingTicket,
  fetchClientDevices,
  fetchHubHookRuns,
  fetchHubHooks,
  fetchProviderQuotaPolicy,
  fetchRelayPeers,
  fetchRelayStatus,
  getHubApiToken,
  pairRelayPeer,
  revokeClientDevice,
  revokeRelayPeer,
  updateClientDevice,
  updateProviderQuotaPolicy,
  updateRelayPeer,
  type ClientDeviceRecord,
  type HubHookRecord,
  type HubHookRunRecord,
  type PairingTicketResponse,
  type RelayPeerRecord,
  type RelayStatusResponse,
} from "../../lib/api.js";
import {
  getAutostartEnabled,
  getDesktopGlobalShortcut,
  getWebBundleStatus,
  resetWebBundleToBuiltin,
  setAutostartEnabled,
  setDesktopGlobalShortcut,
  setWebBundleFollowHub,
  syncHubWebBundle,
  type GlobalShortcutStatus,
  type WebBundleStatus,
} from "../../lib/tauri-bridge.js";
import { useConfirm } from "../../components/ConfirmDialog.js";
import {
  computeToggledAdminScopes,
  detectNewlyPairedDevice,
  formatGlobalShortcutLabel,
  formatKeyboardEventToShortcutSpec,
  shouldFetchSettingsSectionData,
  type SettingsSectionId,
} from "./helpers.js";

export interface UseSettingsHubDataOptions {
  hubUrl: string;
  activeSection: SettingsSectionId;
  isDesktop: boolean;
  pollingIntervalMs: number;
  webBundleStatusProp?: WebBundleStatus | null;
  onWebBundleStatusChange?: (status: WebBundleStatus | null) => void;
  initialHooksData?: { hooks: HubHookRecord[]; runs: HubHookRunRecord[] };
  initialRelayStatus?: RelayStatusResponse | null;
  initialRelayPeers?: RelayPeerRecord[];
  initialClientDevices?: ClientDeviceRecord[];
}

export function useSettingsHubData({
  hubUrl,
  activeSection,
  isDesktop,
  pollingIntervalMs,
  webBundleStatusProp,
  onWebBundleStatusChange,
  initialHooksData,
  initialRelayStatus,
  initialRelayPeers,
  initialClientDevices,
}: UseSettingsHubDataOptions) {
  const confirm = useConfirm();

  const [autostart, setAutostart] = useState<boolean | null>(null);
  const [autostartBusy, setAutostartBusy] = useState(false);

  const [globalShortcutStatus, setGlobalShortcutStatus] = useState<GlobalShortcutStatus>({
    shortcut: null,
    active: false,
    error: null,
  });
  const [globalShortcutBusy, setGlobalShortcutBusy] = useState(false);
  const [recordingGlobalShortcut, setRecordingGlobalShortcut] = useState(false);

  const [bundleStatus, setBundleStatus] = useState<WebBundleStatus | null>(
    () => webBundleStatusProp ?? null,
  );
  const [bundleSyncBusy, setBundleSyncBusy] = useState(false);
  const [bundleFollowBusy, setBundleFollowBusy] = useState(false);
  const [bundleResetBusy, setBundleResetBusy] = useState(false);

  const [hooksList, setHooksList] = useState<HubHookRecord[]>(() => initialHooksData?.hooks ?? []);
  const [hookRuns, setHookRuns] = useState<HubHookRunRecord[]>(() => initialHooksData?.runs ?? []);
  const [hooksLoading, setHooksLoading] = useState(false);

  const [claudeOAuthManualCheckEnabled, setClaudeOAuthManualCheckEnabled] = useState(false);
  const [quotaPolicyLoading, setQuotaPolicyLoading] = useState(false);
  const [quotaPolicySaving, setQuotaPolicySaving] = useState(false);

  const [relayStatus, setRelayStatus] = useState<RelayStatusResponse | null>(
    () => initialRelayStatus ?? null,
  );
  const [relayPeers, setRelayPeers] = useState<RelayPeerRecord[]>(() => initialRelayPeers ?? []);
  const [relayLoading, setRelayLoading] = useState(false);
  const [relayRevokingId, setRelayRevokingId] = useState<string | null>(null);
  const [relayUpdatingAdminId, setRelayUpdatingAdminId] = useState<string | null>(null);
  const [showPairPeerForm, setShowPairPeerForm] = useState(false);
  const [pairLabelDraft, setPairLabelDraft] = useState("");
  const [pairKeyDraft, setPairKeyDraft] = useState("");
  const [pairingPeer, setPairingPeer] = useState(false);

  const [clientDevices, setClientDevices] = useState<ClientDeviceRecord[]>(
    () => initialClientDevices ?? [],
  );
  const [devicesLoading, setDevicesLoading] = useState(false);
  const [deviceRevokingId, setDeviceRevokingId] = useState<string | null>(null);
  const [deviceUpdatingAdminId, setDeviceUpdatingAdminId] = useState<string | null>(null);
  const [pairingGrantAdmin, setPairingGrantAdmin] = useState(false);
  const [pairingTicket, setPairingTicket] = useState<PairingTicketResponse | null>(null);
  const [pairingTicketBusy, setPairingTicketBusy] = useState(false);
  const [pairingSecondsLeft, setPairingSecondsLeft] = useState<number>(0);
  const [pairingUriCopied, setPairingUriCopied] = useState(false);
  const pairingBaselineDeviceIdsRef = useRef<Set<string>>(new Set());
  const clientDevicesRef = useRef<ClientDeviceRecord[]>(clientDevices);
  clientDevicesRef.current = clientDevices;

  // Cross-Hub isolation & per-section AbortController + monotonic sequence fencing
  const hubUrlRef = useRef(hubUrl);
  hubUrlRef.current = hubUrl;
  const prevHubUrlRef = useRef(hubUrl);
  const hooksCtrlRef = useRef<AbortController | null>(null);
  const hooksSeqRef = useRef(0);
  const relayCtrlRef = useRef<AbortController | null>(null);
  const relaySeqRef = useRef(0);
  const devicesCtrlRef = useRef<AbortController | null>(null);
  const devicesSeqRef = useRef(0);
  const quotaPolicyCtrlRef = useRef<AbortController | null>(null);
  const quotaPolicySeqRef = useRef(0);
  const pairingTicketSeqRef = useRef(0);

  // Immediately wipe all Hub-scoped state & abort in-flight requests when switching Hub URLs
  useEffect(() => {
    if (prevHubUrlRef.current === hubUrl) return;
    prevHubUrlRef.current = hubUrl;

    hooksCtrlRef.current?.abort();
    hooksCtrlRef.current = null;
    hooksSeqRef.current += 1;

    relayCtrlRef.current?.abort();
    relayCtrlRef.current = null;
    relaySeqRef.current += 1;

    devicesCtrlRef.current?.abort();
    devicesCtrlRef.current = null;
    devicesSeqRef.current += 1;

    quotaPolicyCtrlRef.current?.abort();
    quotaPolicyCtrlRef.current = null;
    quotaPolicySeqRef.current += 1;

    pairingTicketSeqRef.current += 1;

    setPairingTicket(null);
    setPairingSecondsLeft(0);
    setPairingUriCopied(false);
    setPairingTicketBusy(false);
    setPairingGrantAdmin(false);
    pairingBaselineDeviceIdsRef.current = new Set();

    setClientDevices([]);
    setDevicesLoading(false);
    setDeviceRevokingId(null);
    setDeviceUpdatingAdminId(null);

    setHooksList([]);
    setHookRuns([]);
    setHooksLoading(false);

    setRelayStatus(null);
    setRelayPeers([]);
    setRelayLoading(false);
    setRelayRevokingId(null);
    setRelayUpdatingAdminId(null);
    setShowPairPeerForm(false);
    setPairLabelDraft("");
    setPairKeyDraft("");

    setClaudeOAuthManualCheckEnabled(false);
    setQuotaPolicyLoading(false);
    setQuotaPolicySaving(false);
  }, [hubUrl]);

  useEffect(() => {
    return () => {
      hooksCtrlRef.current?.abort();
      relayCtrlRef.current?.abort();
      devicesCtrlRef.current?.abort();
      quotaPolicyCtrlRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (webBundleStatusProp !== undefined) {
      setBundleStatus(webBundleStatusProp);
    }
  }, [webBundleStatusProp]);

  useEffect(() => {
    if (!isDesktop) return;
    let cancelled = false;
    void getAutostartEnabled()
      .then((enabled) => {
        if (!cancelled) setAutostart(enabled);
      })
      .catch(() => {
        if (!cancelled) setAutostart(false);
      });
    void getDesktopGlobalShortcut()
      .then((status) => {
        if (!cancelled && status) {
          setGlobalShortcutStatus(status);
        }
      })
      .catch(() => undefined);
    void getWebBundleStatus()
      .then((status) => {
        if (!cancelled && status) {
          setBundleStatus(status);
          onWebBundleStatusChange?.(status);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [isDesktop, onWebBundleStatusChange]);

  async function refreshHooksAndAudit(externalSignal?: AbortSignal) {
    const targetHubUrl = hubUrl;
    if (!targetHubUrl) return;
    hooksCtrlRef.current?.abort();
    const ctrl = new AbortController();
    hooksCtrlRef.current = ctrl;
    const onExternalAbort = () => ctrl.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        ctrl.abort();
        return;
      }
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const seq = ++hooksSeqRef.current;
    setHooksLoading(true);
    try {
      const [hooksRes, runsRes] = await Promise.all([
        fetchHubHooks(targetHubUrl, ctrl.signal),
        fetchHubHookRuns(targetHubUrl, { limit: 50, signal: ctrl.signal }),
      ]);
      if (ctrl.signal.aborted || seq !== hooksSeqRef.current || hubUrlRef.current !== targetHubUrl) {
        return;
      }
      setHooksList(hooksRes.hooks ?? []);
      setHookRuns(runsRes.runs ?? []);
    } catch {
      // Ignore transient fetch errors during hub switch
    } finally {
      externalSignal?.removeEventListener("abort", onExternalAbort);
      if (!ctrl.signal.aborted && seq === hooksSeqRef.current && hubUrlRef.current === targetHubUrl) {
        setHooksLoading(false);
      }
    }
  }

  async function refreshRelayState(externalSignal?: AbortSignal) {
    const targetHubUrl = hubUrl;
    if (!targetHubUrl) return;
    relayCtrlRef.current?.abort();
    const ctrl = new AbortController();
    relayCtrlRef.current = ctrl;
    const onExternalAbort = () => ctrl.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        ctrl.abort();
        return;
      }
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const seq = ++relaySeqRef.current;
    setRelayLoading(true);
    try {
      const status = await fetchRelayStatus(targetHubUrl, ctrl.signal);
      if (ctrl.signal.aborted || seq !== relaySeqRef.current || hubUrlRef.current !== targetHubUrl) {
        return;
      }
      setRelayStatus(status);
      if (status.allowed === true) {
        const peersRes = await fetchRelayPeers(targetHubUrl, ctrl.signal);
        if (!ctrl.signal.aborted && seq === relaySeqRef.current && hubUrlRef.current === targetHubUrl) {
          setRelayPeers(peersRes.peers ?? []);
        }
      } else {
        setRelayPeers([]);
      }
    } catch {
      if (!ctrl.signal.aborted && seq === relaySeqRef.current && hubUrlRef.current === targetHubUrl) {
        setRelayStatus(null);
        setRelayPeers([]);
      }
    } finally {
      externalSignal?.removeEventListener("abort", onExternalAbort);
      if (!ctrl.signal.aborted && seq === relaySeqRef.current && hubUrlRef.current === targetHubUrl) {
        setRelayLoading(false);
      }
    }
  }

  async function refreshClientDevices(externalSignal?: AbortSignal) {
    const targetHubUrl = hubUrl;
    if (!targetHubUrl) return;
    devicesCtrlRef.current?.abort();
    const ctrl = new AbortController();
    devicesCtrlRef.current = ctrl;
    const onExternalAbort = () => ctrl.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        ctrl.abort();
        return;
      }
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const seq = ++devicesSeqRef.current;
    setDevicesLoading(true);
    try {
      const res = await fetchClientDevices(targetHubUrl, ctrl.signal);
      if (!ctrl.signal.aborted && seq === devicesSeqRef.current && hubUrlRef.current === targetHubUrl) {
        setClientDevices(res.devices ?? []);
      }
    } catch {
      // Ignore transient fetch errors during hub switch
    } finally {
      externalSignal?.removeEventListener("abort", onExternalAbort);
      if (!ctrl.signal.aborted && seq === devicesSeqRef.current && hubUrlRef.current === targetHubUrl) {
        setDevicesLoading(false);
      }
    }
  }

  useEffect(() => {
    const targetHubUrl = hubUrl;
    if (!targetHubUrl) return;
    const policy = shouldFetchSettingsSectionData(activeSection);
    if (!policy.fetchClientDevices && !policy.fetchHooksAndRelay) {
      return;
    }
    const ctrl = new AbortController();
    if (policy.fetchClientDevices) {
      void refreshClientDevices(ctrl.signal);
    }
    if (policy.fetchHooksAndRelay) {
      void refreshHooksAndAudit(ctrl.signal);
      void refreshRelayState(ctrl.signal);
      quotaPolicyCtrlRef.current?.abort();
      const quotaCtrl = new AbortController();
      quotaPolicyCtrlRef.current = quotaCtrl;
      const quotaSeq = ++quotaPolicySeqRef.current;
      ctrl.signal.addEventListener("abort", () => quotaCtrl.abort(), { once: true });
      setQuotaPolicyLoading(true);
      void fetchProviderQuotaPolicy(targetHubUrl, quotaCtrl.signal)
        .then((res) => {
          if (
            !quotaCtrl.signal.aborted &&
            quotaSeq === quotaPolicySeqRef.current &&
            hubUrlRef.current === targetHubUrl
          ) {
            setClaudeOAuthManualCheckEnabled(Boolean(res.policy.claudeOAuthManualCheckEnabled));
          }
        })
        .catch(() => {
          // Non-blocking fallback
        })
        .finally(() => {
          if (
            !quotaCtrl.signal.aborted &&
            quotaSeq === quotaPolicySeqRef.current &&
            hubUrlRef.current === targetHubUrl
          ) {
            setQuotaPolicyLoading(false);
          }
        });
    }
    return () => {
      ctrl.abort();
    };
  }, [hubUrl, activeSection]);

  useEffect(() => {
    if (!pairingTicket) {
      setPairingSecondsLeft(0);
      return;
    }
    const updateRemaining = () => {
      const secs = Math.max(0, Math.ceil((pairingTicket.expiresAt - Date.now()) / 1000));
      setPairingSecondsLeft(secs);
    };
    updateRemaining();
    const timer = window.setInterval(updateRemaining, 500);
    return () => {
      window.clearInterval(timer);
    };
  }, [pairingTicket]);

  // Poll paired devices while an unexpired pairing QR is visible; auto-close on match
  useEffect(() => {
    const targetHubUrl = hubUrl;
    if (!targetHubUrl || !pairingTicket || pairingSecondsLeft <= 0 || activeSection !== "hub") {
      return;
    }
    let cancelled = false;
    let activeCtrl: AbortController | null = null;
    const poll = async () => {
      if (cancelled || Date.now() >= pairingTicket.expiresAt || hubUrlRef.current !== targetHubUrl) return;
      activeCtrl?.abort();
      const ctrl = new AbortController();
      activeCtrl = ctrl;
      try {
        const res = await fetchClientDevices(targetHubUrl, ctrl.signal);
        if (cancelled || ctrl.signal.aborted || hubUrlRef.current !== targetHubUrl) return;
        const nextList = res.devices ?? [];
        setClientDevices(nextList);
        const newlyPaired = detectNewlyPairedDevice(pairingBaselineDeviceIdsRef.current, nextList);
        if (newlyPaired) {
          setPairingTicket(null);
          toast.success(`移动端设备「${newlyPaired.label}」配对成功`);
        }
      } catch {
        // Ignore transient polling errors
      }
    };
    const timer = window.setInterval(() => {
      void poll();
    }, pollingIntervalMs);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      activeCtrl?.abort();
    };
  }, [hubUrl, pairingTicket, pairingSecondsLeft > 0, activeSection, pollingIntervalMs]);

  async function handleGeneratePairingTicket() {
    const targetHubUrl = hubUrl;
    if (!targetHubUrl) return;
    const seq = ++pairingTicketSeqRef.current;
    setPairingTicketBusy(true);
    setPairingUriCopied(false);
    try {
      const baseline = new Set(
        clientDevicesRef.current.filter((d) => d.status === "active").map((d) => d.deviceId),
      );
      const scopes = pairingGrantAdmin ? ["full", "admin"] : ["full"];
      const ticketRes = await createDevicePairingTicket(targetHubUrl, { ttlSec: 60, scopes });
      if (seq !== pairingTicketSeqRef.current || hubUrlRef.current !== targetHubUrl) return;
      pairingBaselineDeviceIdsRef.current = baseline;
      setPairingTicket(ticketRes);
    } catch (err) {
      if (seq !== pairingTicketSeqRef.current || hubUrlRef.current !== targetHubUrl) return;
      toast.error(err instanceof Error ? err.message : "生成移动端配对二维码失败");
    } finally {
      if (seq === pairingTicketSeqRef.current && hubUrlRef.current === targetHubUrl) {
        setPairingTicketBusy(false);
      }
    }
  }

  async function handleToggleClientDeviceAdmin(device: ClientDeviceRecord) {
    const targetHubUrl = hubUrl;
    const { hasAdmin, nextScopes } = computeToggledAdminScopes(device.scopes);
    const ok = await confirm({
      title: hasAdmin
        ? `撤销设备「${device.label}」的 Admin 权限？`
        : `授予设备「${device.label}」Admin 权限？`,
      description: hasAdmin
        ? "撤销后该设备将无法执行 CLI 升级、配对管理或 Hub 生命周期操作，仅保留常规会话权限。"
        : "授予 Admin 权限后，该设备可执行 CLI 升级、配对管理与 Hub 生命周期操作，请仅对受信任的本人设备开启。",
      detail: `${device.deviceId} · scopes: ${nextScopes.join(", ")}`,
      confirmLabel: hasAdmin ? "确认撤销 (Revoke Admin)" : "确认授予 (Grant Admin)",
      variant: hasAdmin ? "default" : "danger",
    });
    if (!ok || hubUrlRef.current !== targetHubUrl) return;
    setDeviceUpdatingAdminId(device.deviceId);
    try {
      const res = await updateClientDevice(targetHubUrl, device.deviceId, { scopes: nextScopes });
      if (hubUrlRef.current !== targetHubUrl) return;
      setClientDevices((prev) =>
        prev.map((d) => (d.deviceId === res.device.deviceId ? res.device : d)),
      );
      toast.success(
        hasAdmin
          ? `已撤销设备「${device.label}」的 Admin 权限`
          : `已授予设备「${device.label}」Admin 权限`,
      );
      await refreshClientDevices();
    } catch (err) {
      if (hubUrlRef.current !== targetHubUrl) return;
      toast.error(err instanceof Error ? err.message : "更新设备权限失败");
    } finally {
      if (hubUrlRef.current === targetHubUrl) {
        setDeviceUpdatingAdminId(null);
      }
    }
  }

  async function handleRevokeClientDevice(device: ClientDeviceRecord) {
    const targetHubUrl = hubUrl;
    const ok = await confirm({
      title: `吊销移动端设备「${device.label}」？`,
      description:
        "吊销后将立即断开该设备的 /ws/ui 实时会话与 E2EE 中继隧道，并停用推送通知。",
      detail: `${device.deviceId} · ${device.platform} · ${device.fingerprint}`,
      confirmLabel: "确认吊销设备",
      variant: "danger",
    });
    if (!ok || hubUrlRef.current !== targetHubUrl) return;
    setDeviceRevokingId(device.deviceId);
    try {
      await revokeClientDevice(targetHubUrl, device.deviceId);
      if (hubUrlRef.current !== targetHubUrl) return;
      toast.success(`已吊销设备「${device.label}」`);
      await Promise.all([refreshClientDevices(), refreshRelayState()]);
    } catch (err) {
      if (hubUrlRef.current !== targetHubUrl) return;
      toast.error(err instanceof Error ? err.message : "吊销移动端设备失败");
    } finally {
      if (hubUrlRef.current === targetHubUrl) {
        setDeviceRevokingId(null);
      }
    }
  }

  async function handlePairRelayPeer(e: React.FormEvent) {
    e.preventDefault();
    const targetHubUrl = hubUrl;
    const label = pairLabelDraft.trim();
    const publicKeyPem = pairKeyDraft.trim();
    if (!label || !publicKeyPem) {
      toast.error("请输入设备名称和 Ed25519 公钥 PEM");
      return;
    }
    setPairingPeer(true);
    try {
      const res = await pairRelayPeer(targetHubUrl, { label, publicKeyPem });
      if (hubUrlRef.current !== targetHubUrl) return;
      toast.success(`已配对远端设备 "${res.peer.label}" (${res.fingerprint.slice(0, 12)}…)`);
      setPairLabelDraft("");
      setPairKeyDraft("");
      setShowPairPeerForm(false);
      await refreshRelayState();
    } catch (err) {
      if (hubUrlRef.current !== targetHubUrl) return;
      toast.error(err instanceof Error ? err.message : "配对远端设备失败");
    } finally {
      if (hubUrlRef.current === targetHubUrl) {
        setPairingPeer(false);
      }
    }
  }

  async function handleToggleRelayPeerAdmin(peer: RelayPeerRecord) {
    const targetHubUrl = hubUrl;
    const { hasAdmin, nextScopes } = computeToggledAdminScopes(peer.scopes);
    const ok = await confirm({
      title: hasAdmin
        ? `撤销远端设备「${peer.label}」的 Admin 权限？`
        : `授予远端设备「${peer.label}」Admin 权限？`,
      description: hasAdmin
        ? "撤销后该 E2EE 中继节点将无法执行 CLI 升级、配对管理或 Hub 生命周期操作。"
        : "授予 Admin 权限后，该 E2EE 中继节点可执行 CLI 升级、配对管理与 Hub 生命周期操作，请仅对受信任的本人设备开启。",
      detail: `${peer.peerId} · scopes: ${nextScopes.join(", ")}`,
      confirmLabel: hasAdmin ? "确认撤销 (Revoke Admin)" : "确认授予 (Grant Admin)",
      variant: hasAdmin ? "default" : "danger",
    });
    if (!ok || hubUrlRef.current !== targetHubUrl) return;
    setRelayUpdatingAdminId(peer.peerId);
    try {
      const res = await updateRelayPeer(targetHubUrl, peer.peerId, { scopes: nextScopes });
      if (hubUrlRef.current !== targetHubUrl) return;
      setRelayPeers((prev) =>
        prev.map((p) => (p.peerId === res.peer.peerId ? res.peer : p)),
      );
      toast.success(
        hasAdmin
          ? `已撤销远端设备 "${peer.label}" 的 Admin 权限`
          : `已授予远端设备 "${peer.label}" Admin 权限`,
      );
    } catch (err) {
      if (hubUrlRef.current !== targetHubUrl) return;
      toast.error(err instanceof Error ? err.message : "更新远端设备权限失败");
    } finally {
      if (hubUrlRef.current === targetHubUrl) {
        setRelayUpdatingAdminId(null);
      }
    }
  }

  async function handleRevokeRelayPeer(peer: RelayPeerRecord) {
    const targetHubUrl = hubUrl;
    const ok = await confirm({
      title: `吊销远端设备「${peer.label}」？`,
      description: "吊销后将立即断开其加密隧道并拒绝后续重连。",
      detail: `${peer.peerId} · ${peer.fingerprint}`,
      confirmLabel: "确认吊销 (Revoke)",
      variant: "danger",
    });
    if (!ok || hubUrlRef.current !== targetHubUrl) return;
    setRelayRevokingId(peer.peerId);
    try {
      await revokeRelayPeer(targetHubUrl, peer.peerId);
      if (hubUrlRef.current !== targetHubUrl) return;
      toast.success(`已吊销设备 "${peer.label}"`);
      await refreshRelayState();
    } catch (err) {
      if (hubUrlRef.current !== targetHubUrl) return;
      toast.error(err instanceof Error ? err.message : "吊销设备失败");
    } finally {
      if (hubUrlRef.current === targetHubUrl) {
        setRelayRevokingId(null);
      }
    }
  }

  async function handleToggleClaudeOAuthManualCheck() {
    const targetHubUrl = hubUrl;
    const nextValue = !claudeOAuthManualCheckEnabled;
    const seq = ++quotaPolicySeqRef.current;
    setQuotaPolicySaving(true);
    try {
      const res = await updateProviderQuotaPolicy(targetHubUrl, {
        claudeOAuthManualCheckEnabled: nextValue,
      });
      if (seq !== quotaPolicySeqRef.current || hubUrlRef.current !== targetHubUrl) {
        return;
      }
      setClaudeOAuthManualCheckEnabled(Boolean(res.policy.claudeOAuthManualCheckEnabled));
      toast.success(
        nextValue
          ? "已开启 Claude 手动 OAuth 配额查询（仅手动点击触发，永不后台轮询）"
          : "已关闭 Claude 手动 OAuth 配额查询，恢复纯被动会话模式",
      );
    } catch (err) {
      if (seq !== quotaPolicySeqRef.current || hubUrlRef.current !== targetHubUrl) {
        return;
      }
      toast.error(err instanceof Error ? err.message : "保存配额安全策略失败");
    } finally {
      if (seq === quotaPolicySeqRef.current && hubUrlRef.current === targetHubUrl) {
        setQuotaPolicySaving(false);
      }
    }
  }

  async function handleToggleAutostart() {
    if (autostart === null) return;
    setAutostartBusy(true);
    try {
      const next = !autostart;
      const res = await setAutostartEnabled(next);
      if (res.ok && res.enabled === next) {
        setAutostart(res.enabled);
        toast.success(next ? "已开启开机自启动" : "已关闭开机自启动");
      } else {
        if (res.ok) {
          setAutostart(res.enabled);
        }
        toast.error(res.error || "无法更改开机自启设置，请检查系统权限");
      }
    } finally {
      setAutostartBusy(false);
    }
  }

  async function handleApplyGlobalShortcut(nextShortcut: string | null) {
    setRecordingGlobalShortcut(false);
    if (!isDesktop) {
      setGlobalShortcutStatus({ shortcut: nextShortcut, active: false, error: null });
      toast.info("全局系统级快捷键仅在 Nous 桌面端生效，可点击下方按钮预览 Spotlight HUD");
      return;
    }
    setGlobalShortcutBusy(true);
    try {
      const res = await setDesktopGlobalShortcut(nextShortcut);
      if (res) {
        setGlobalShortcutStatus(res);
        if (res.error) {
          toast.error(res.error);
        } else if (res.shortcut) {
          toast.success(`已启用全局快捷键 ${formatGlobalShortcutLabel(res.shortcut)}`);
        } else {
          toast.success("已禁用全局 Spotlight 快捷键");
        }
      }
    } finally {
      setGlobalShortcutBusy(false);
    }
  }

  useEffect(() => {
    if (!recordingGlobalShortcut) return;
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        setRecordingGlobalShortcut(false);
        return;
      }
      const spec = formatKeyboardEventToShortcutSpec(e);
      if (spec) {
        void handleApplyGlobalShortcut(spec);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [recordingGlobalShortcut, isDesktop]);

  async function handleToggleWebBundleFollow() {
    if (bundleFollowBusy) return;
    setBundleFollowBusy(true);
    try {
      const next = !Boolean(bundleStatus?.followHub);
      const updated = await setWebBundleFollowHub(next);
      if (updated) {
        setBundleStatus(updated);
        onWebBundleStatusChange?.(updated);
        toast.success(
          next
            ? "已开启跟随 Hub 自动热载，启动或切换 Hub 时将自动同步最新前端"
            : "已关闭跟随 Hub 自动热载",
        );
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "更改前端自动热载开关失败");
    } finally {
      setBundleFollowBusy(false);
    }
  }

  async function handleSyncHubWebBundle() {
    if (bundleSyncBusy) return;
    setBundleSyncBusy(true);
    try {
      const res = await syncHubWebBundle(hubUrl, getHubApiToken(), true);
      if (res.bundleStatus) {
        setBundleStatus(res.bundleStatus);
        onWebBundleStatusChange?.(res.bundleStatus);
      }
      if (res.status === "unavailable") {
        toast.info(res.message);
      } else {
        toast.success(res.message);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "同步 Hub 前端失败");
    } finally {
      setBundleSyncBusy(false);
    }
  }

  async function handleResetWebBundle() {
    if (bundleResetBusy) return;
    setBundleResetBusy(true);
    try {
      const updated = await resetWebBundleToBuiltin();
      if (updated) {
        setBundleStatus(updated);
        onWebBundleStatusChange?.(updated);
      }
      toast.success("正在恢复内置前端界面...");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "回退内置前端失败");
    } finally {
      setBundleResetBusy(false);
    }
  }

  return {
    autostart,
    autostartBusy,
    globalShortcutStatus,
    globalShortcutBusy,
    recordingGlobalShortcut,
    setRecordingGlobalShortcut,
    bundleStatus,
    bundleSyncBusy,
    bundleFollowBusy,
    bundleResetBusy,
    hooksList,
    hookRuns,
    hooksLoading,
    claudeOAuthManualCheckEnabled,
    quotaPolicyLoading,
    quotaPolicySaving,
    relayStatus,
    relayPeers,
    relayLoading,
    relayRevokingId,
    relayUpdatingAdminId,
    showPairPeerForm,
    setShowPairPeerForm,
    pairLabelDraft,
    setPairLabelDraft,
    pairKeyDraft,
    setPairKeyDraft,
    pairingPeer,
    clientDevices,
    devicesLoading,
    deviceRevokingId,
    deviceUpdatingAdminId,
    pairingGrantAdmin,
    setPairingGrantAdmin,
    pairingTicket,
    setPairingTicket,
    pairingTicketBusy,
    pairingSecondsLeft,
    pairingUriCopied,
    setPairingUriCopied,
    refreshHooksAndAudit,
    refreshRelayState,
    refreshClientDevices,
    handleGeneratePairingTicket,
    handleToggleClientDeviceAdmin,
    handleRevokeClientDevice,
    handlePairRelayPeer,
    handleToggleRelayPeerAdmin,
    handleRevokeRelayPeer,
    handleToggleClaudeOAuthManualCheck,
    handleToggleAutostart,
    handleApplyGlobalShortcut,
    handleToggleWebBundleFollow,
    handleSyncHubWebBundle,
    handleResetWebBundle,
  };
}
