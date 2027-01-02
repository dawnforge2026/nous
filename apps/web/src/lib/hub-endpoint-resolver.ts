export type HubTransportKind = "lan" | "relay";

export interface DualEndpointBookmarkLike {
  hubUrl: string;
  lanUrl?: string;
  fallbackUrl?: string;
  hubFingerprint?: string;
}

export interface LanProbeResult {
  reachable: boolean;
  verified: boolean;
  hubFingerprint?: string | null;
  proxyTransport?: HubTransportKind | null;
  reason: "ok" | "unreachable" | "timeout" | "fingerprint_mismatch" | "http_error";
}

export interface ResolvedHubEndpoint {
  url: string;
  transport: HubTransportKind;
  probedLan: boolean;
  lanReachable: boolean;
  hubFingerprint?: string | null;
  reason: string;
}

export const DEFAULT_LAN_PROBE_TIMEOUT_MS = 800;

export function normalizeOptionalHubUrl(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().replace(/\/+$/, "");
  if (!trimmed) return undefined;
  if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) return undefined;
  return trimmed;
}

export function normalizeComparableHubUrl(value: string | null | undefined): string {
  if (typeof value !== "string") return "";
  return value.trim().replace(/\/+$/, "").toLowerCase();
}

export function parseProxyTransportHeader(
  headerValue: string | null | undefined,
): HubTransportKind | null {
  if (typeof headerValue !== "string") return null;
  const normalized = headerValue.trim().toLowerCase();
  if (normalized === "direct" || normalized === "lan") return "lan";
  if (normalized === "relay") return "relay";
  return null;
}

export function isDualEndpointBookmark(
  bookmark: DualEndpointBookmarkLike | null | undefined,
): boolean {
  if (!bookmark) return false;
  const lan = normalizeComparableHubUrl(bookmark.lanUrl);
  if (!lan) return false;
  const fallback = normalizeComparableHubUrl(bookmark.fallbackUrl);
  const primary = normalizeComparableHubUrl(bookmark.hubUrl);
  return Boolean((fallback && fallback !== lan) || (primary && primary !== lan));
}

export function bookmarkMatchesHubUrl(
  bookmark: DualEndpointBookmarkLike | null | undefined,
  url: string,
): boolean {
  const target = normalizeComparableHubUrl(url);
  if (!bookmark || !target) return false;
  return (
    normalizeComparableHubUrl(bookmark.hubUrl) === target ||
    normalizeComparableHubUrl(bookmark.lanUrl) === target ||
    normalizeComparableHubUrl(bookmark.fallbackUrl) === target
  );
}

/**
 * Probes a direct LAN Hub endpoint with a fast timeout (~800ms).
 * When `token` or `expectedFingerprint` is provided, probes `/api/v1/bootstrap`
 * and enforces `hubFingerprint` matching when `expectedFingerprint` is known.
 * Otherwise probes `/health`.
 */
export async function probeLanHubEndpoint(
  lanUrl: string,
  opts?: {
    token?: string | null;
    expectedFingerprint?: string | null;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  },
): Promise<LanProbeResult> {
  const cleanUrl = normalizeOptionalHubUrl(lanUrl);
  if (!cleanUrl) {
    return { reachable: false, verified: false, reason: "unreachable" };
  }

  const fetchFn = opts?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    return { reachable: false, verified: false, reason: "unreachable" };
  }

  const timeoutMs = Math.max(100, Math.trunc(opts?.timeoutMs ?? DEFAULT_LAN_PROBE_TIMEOUT_MS));
  const token = opts?.token?.trim() || null;
  const expectedFp = opts?.expectedFingerprint?.trim().toLowerCase() || null;

  const probeOnce = async (
    path: string,
    includeAuth: boolean,
  ): Promise<{ ok: true; res: Response } | { ok: false; reason: "timeout" | "unreachable" }> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = { accept: "application/json" };
      if (includeAuth && token) {
        headers.authorization = `Bearer ${token}`;
      }
      const res = await fetchFn(`${cleanUrl}${path}`, {
        method: "GET",
        credentials: "include",
        headers,
        signal: controller.signal,
      });
      return { ok: true, res };
    } catch (err) {
      const isAbort =
        controller.signal.aborted ||
        (err instanceof Error && (err.name === "AbortError" || /abort|timeout/i.test(err.message)));
      return { ok: false, reason: isAbort ? "timeout" : "unreachable" };
    } finally {
      clearTimeout(timer);
    }
  };

  // Prefer `/api/v1/bootstrap` whenever token or expected fingerprint is available
  if (token || expectedFp) {
    const bootAttempt = await probeOnce("/api/v1/bootstrap", true);
    if (!bootAttempt.ok) {
      return { reachable: false, verified: false, reason: bootAttempt.reason };
    }
    const { res } = bootAttempt;
    const proxyTransport = parseProxyTransportHeader(
      typeof res.headers?.get === "function" ? res.headers.get("x-nous-proxy-transport") : null,
    );

    if (res.ok) {
      let body: Record<string, unknown> | null = null;
      try {
        const parsed = (await res.json()) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>;
        }
      } catch {
        body = null;
      }
      const observedFp =
        body && typeof body.hubFingerprint === "string" && body.hubFingerprint.trim()
          ? body.hubFingerprint.trim()
          : null;

      if (expectedFp) {
        if (!observedFp || observedFp.toLowerCase() !== expectedFp) {
          return {
            reachable: true,
            verified: false,
            hubFingerprint: observedFp,
            proxyTransport,
            reason: "fingerprint_mismatch",
          };
        }
      }

      return {
        reachable: true,
        verified: true,
        hubFingerprint: observedFp,
        proxyTransport,
        reason: "ok",
      };
    }

    // If fingerprint verification is required, 401/403/5xx MUST NOT switch to LAN
    if (expectedFp) {
      return {
        reachable: res.status === 401 || res.status === 403,
        verified: false,
        proxyTransport,
        reason: "http_error",
      };
    }

    // Without a pinned fingerprint, a 401 on /bootstrap still means Hub may be live on LAN -> verify /health
    if (res.status === 401) {
      const healthFallback = await probeOnce("/health", false);
      if (healthFallback.ok && healthFallback.res.ok) {
        const healthTransport = parseProxyTransportHeader(
          typeof healthFallback.res.headers?.get === "function"
            ? healthFallback.res.headers.get("x-nous-proxy-transport")
            : null,
        );
        return {
          reachable: true,
          verified: true,
          proxyTransport: healthTransport ?? proxyTransport,
          reason: "ok",
        };
      }
    }

    return { reachable: false, verified: false, proxyTransport, reason: "http_error" };
  }

  // Fast unauthenticated LAN health probe
  const healthAttempt = await probeOnce("/health", false);
  if (!healthAttempt.ok) {
    return { reachable: false, verified: false, reason: healthAttempt.reason };
  }
  const { res } = healthAttempt;
  const proxyTransport = parseProxyTransportHeader(
    typeof res.headers?.get === "function" ? res.headers.get("x-nous-proxy-transport") : null,
  );
  if (res.ok) {
    return {
      reachable: true,
      verified: true,
      proxyTransport,
      reason: "ok",
    };
  }
  return { reachable: false, verified: false, proxyTransport, reason: "http_error" };
}

/**
 * Resolves the best endpoint for a Hub bookmark:
 * - Probes `lanUrl` first (when configured) with fast timeout (~800ms) & fingerprint verification.
 * - Uses `lanUrl` (`transport: "lan"`) when reachable and verified.
 * - Otherwise falls back cleanly to `fallbackUrl ?? hubUrl` (`transport: "relay"`).
 */
export async function resolveBestHubEndpoint(
  bookmark: DualEndpointBookmarkLike,
  opts?: {
    token?: string | null;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  },
): Promise<ResolvedHubEndpoint> {
  const lanUrl = normalizeOptionalHubUrl(bookmark.lanUrl);
  const fallbackUrl = normalizeOptionalHubUrl(bookmark.fallbackUrl);
  const hubUrl = normalizeOptionalHubUrl(bookmark.hubUrl) ?? bookmark.hubUrl.trim().replace(/\/+$/, "");

  if (!lanUrl) {
    const target = hubUrl || fallbackUrl || "";
    const isFallbackOnly = Boolean(fallbackUrl && normalizeComparableHubUrl(target) === normalizeComparableHubUrl(fallbackUrl));
    return {
      url: target,
      transport: isFallbackOnly ? "relay" : "lan",
      probedLan: false,
      lanReachable: false,
      hubFingerprint: bookmark.hubFingerprint ?? null,
      reason: "single_endpoint",
    };
  }

  const effectiveFallback =
    fallbackUrl ??
    (hubUrl && normalizeComparableHubUrl(hubUrl) !== normalizeComparableHubUrl(lanUrl)
      ? hubUrl
      : undefined);

  const probe = await probeLanHubEndpoint(lanUrl, {
    token: opts?.token,
    expectedFingerprint: bookmark.hubFingerprint,
    timeoutMs: opts?.timeoutMs,
    fetchImpl: opts?.fetchImpl,
  });

  if (probe.reachable && probe.verified) {
    return {
      url: lanUrl,
      transport: probe.proxyTransport ?? "lan",
      probedLan: true,
      lanReachable: true,
      hubFingerprint: probe.hubFingerprint ?? bookmark.hubFingerprint ?? null,
      reason: "lan_verified",
    };
  }

  if (effectiveFallback) {
    return {
      url: effectiveFallback,
      transport: "relay",
      probedLan: true,
      lanReachable: false,
      hubFingerprint: bookmark.hubFingerprint ?? null,
      reason: probe.reason,
    };
  }

  return {
    url: lanUrl,
    transport: "lan",
    probedLan: true,
    lanReachable: false,
    hubFingerprint: bookmark.hubFingerprint ?? null,
    reason: probe.reason,
  };
}
