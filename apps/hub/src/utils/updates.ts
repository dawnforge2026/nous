import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { GuardrailError } from "@nous/core-engine";
import {
  isAlwaysBlockedSsrfIp,
  isLoopbackIp,
  isMetadataHostname,
} from "./outbound-url.js";

export const HUB_VERSION = "0.9.0";

export const DEFAULT_UPDATE_MANIFEST_URL =
  "https://github.com/dawnforge2026/nous/releases/latest/download/latest.json";
export const DEFAULT_RELEASE_PAGE_URL = "https://github.com/dawnforge2026/nous/releases/latest";
const UPDATE_CACHE_TTL_MS = 10 * 60_000;
const UPDATE_CACHE_MAX_ENTRIES = 16;
const UPDATE_MAX_REDIRECTS = 3;

export interface CachedLatestUpdate {
  version: string;
  notes?: string;
  pub_date?: string;
  platforms?: Record<string, unknown>;
  releaseUrl: string;
  fetchedAt: number;
}

export function isDisallowedUpdateIp(rawIp: string): boolean {
  return isAlwaysBlockedSsrfIp(rawIp) || isLoopbackIp(rawIp);
}

export function isDisallowedUpdateHostname(rawHostname: string): boolean {
  const host = rawHostname
    .trim()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  return isMetadataHostname(host);
}

export function assertSafeHookWebhookUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new GuardrailError(
      "INVALID_WEBHOOK_URL",
      "webhookUrl must be a valid http(s) URL",
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new GuardrailError(
      "INVALID_WEBHOOK_URL",
      `Unsupported webhook protocol "${parsed.protocol}"; only http: and https: are allowed`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new GuardrailError(
      "INVALID_WEBHOOK_URL",
      "webhookUrl must not embed credentials",
    );
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  if (isDisallowedUpdateHostname(hostname)) {
    throw new GuardrailError(
      "INVALID_WEBHOOK_URL",
      `Webhook host "${parsed.hostname}" is disallowed (loopback/metadata SSRF protection)`,
    );
  }
  if (isIP(hostname) !== 0 && isDisallowedUpdateIp(hostname)) {
    throw new GuardrailError(
      "INVALID_WEBHOOK_URL",
      `Webhook IP "${hostname}" is disallowed (loopback/link-local/metadata SSRF protection)`,
    );
  }
  return parsed.toString();
}

export function parseSafeUpdateEndpointUrl(raw?: string): string | null {
  if (!raw || !raw.trim()) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new GuardrailError(
      "INVALID_UPDATER_ENDPOINT",
      "endpoint query parameter must be a valid http(s) URL",
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new GuardrailError(
      "INVALID_UPDATER_ENDPOINT",
      `Unsupported updater endpoint protocol "${parsed.protocol}"; only http: and https: are allowed`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new GuardrailError(
      "INVALID_UPDATER_ENDPOINT",
      "Updater endpoint URL must not embed credentials",
    );
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  if (isDisallowedUpdateHostname(hostname)) {
    throw new GuardrailError(
      "INVALID_UPDATER_ENDPOINT",
      `Updater endpoint host "${parsed.hostname}" is disallowed (loopback/metadata SSRF protection)`,
    );
  }
  if (isIP(hostname) !== 0 && isDisallowedUpdateIp(hostname)) {
    throw new GuardrailError(
      "INVALID_UPDATER_ENDPOINT",
      `Updater endpoint IP "${hostname}" is disallowed (loopback/link-local/unspecified SSRF protection)`,
    );
  }
  return parsed.toString();
}

export function compareSemver(a: string, b: string): number {
  const parse = (raw: string): { core: [number, number, number]; pre: string[] } => {
    const clean = raw.trim().replace(/^v/i, "").split("+")[0] ?? "";
    const dashIdx = clean.indexOf("-");
    const corePart = dashIdx >= 0 ? clean.slice(0, dashIdx) : clean;
    const prePart = dashIdx >= 0 ? clean.slice(dashIdx + 1) : "";
    const nums = corePart.split(".").map((seg) => {
      const m = /^\d+/.exec(seg.trim());
      return m ? Number(m[0]) : 0;
    });
    return {
      core: [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0],
      pre: prePart ? prePart.split(".").filter(Boolean) : [],
    };
  };

  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa.core[i]! !== pb.core[i]!) {
      return pa.core[i]! > pb.core[i]! ? 1 : -1;
    }
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i += 1) {
    const ia = pa.pre[i];
    const ib = pb.pre[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    const na = /^\d+$/.test(ia) ? Number(ia) : null;
    const nb = /^\d+$/.test(ib) ? Number(ib) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na > nb ? 1 : -1;
    } else if (na !== null) {
      return -1;
    } else if (nb !== null) {
      return 1;
    } else if (ia !== ib) {
      return ia > ib ? 1 : -1;
    }
  }
  return 0;
}

export interface UpdaterManifestServiceOptions {
  updateManifestUrl?: string;
  updateDnsLookup?: (hostname: string) => Promise<Array<{ address: string; family?: number }>>;
  updateFetch?: typeof fetch;
}

/**
 * SSRF-hardened updater manifest fetcher with bounded LRU cache and in-flight deduplication.
 */
export class UpdaterManifestService {
  private readonly updateManifestUrl: string;
  private readonly configuredLoopbackUpdateUrl: string | null;
  private readonly updateDnsLookup: (
    hostname: string,
  ) => Promise<Array<{ address: string; family?: number }>>;
  private readonly updateFetch: typeof fetch;
  private readonly cachedLatestUpdates = new Map<string, CachedLatestUpdate>();
  private readonly inFlightUpdateFetches = new Map<string, Promise<CachedLatestUpdate>>();

  constructor(opts: UpdaterManifestServiceOptions = {}) {
    this.updateManifestUrl =
      opts.updateManifestUrl?.trim() ||
      process.env.NOUS_UPDATER_ENDPOINT?.trim() ||
      DEFAULT_UPDATE_MANIFEST_URL;
    this.configuredLoopbackUpdateUrl = (() => {
      const explicit = opts.updateManifestUrl?.trim();
      if (!explicit) return null;
      try {
        const parsed = new URL(explicit);
        if (
          (parsed.protocol === "http:" || parsed.protocol === "https:") &&
          !parsed.username &&
          !parsed.password
        ) {
          const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
          if (host === "127.0.0.1" || host === "::1" || host === "localhost") {
            return parsed.toString();
          }
        }
      } catch {
        // Invalid URL handled at fetch time
      }
      return null;
    })();
    this.updateDnsLookup =
      opts.updateDnsLookup ??
      (async (hostname: string) => {
        const res = await dnsLookup(hostname, { all: true, verbatim: true });
        return res.map((r) => ({ address: r.address, family: r.family }));
      });
    this.updateFetch = opts.updateFetch ?? fetch;
  }

  public getUpdateCacheSize(): number {
    return this.cachedLatestUpdates.size;
  }

  public async assertSafeUpdateEndpointUrl(rawUrl: string): Promise<string> {
    const safeUrl = parseSafeUpdateEndpointUrl(rawUrl);
    if (!safeUrl) {
      throw new GuardrailError(
        "INVALID_UPDATER_ENDPOINT",
        "Updater endpoint URL must be a valid http(s) URL",
      );
    }
    const parsed = new URL(safeUrl);
    const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
    if (isIP(hostname) === 0) {
      let records: Array<{ address: string; family?: number }>;
      try {
        records = await this.updateDnsLookup(hostname);
      } catch (err) {
        // Offline / unresolvable DNS degrades to offline_or_unreachable instead of 400
        throw new Error(
          `Failed to resolve updater host "${hostname}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (records.length === 0) {
        throw new Error(`Updater host "${hostname}" resolved to no IP addresses`);
      }
      for (const rec of records) {
        if (isDisallowedUpdateIp(rec.address)) {
          throw new GuardrailError(
            "INVALID_UPDATER_ENDPOINT",
            `Updater endpoint host "${hostname}" resolved to disallowed IP "${rec.address}" (SSRF protection)`,
          );
        }
      }
    }
    return safeUrl;
  }

  public async fetchLatestUpdateManifest(
    force = false,
    overrideUrl?: string | null,
  ): Promise<CachedLatestUpdate & { cached: boolean }> {
    const targetUrl = overrideUrl?.trim() || this.updateManifestUrl;
    const now = Date.now();
    const cached = this.cachedLatestUpdates.get(targetUrl);
    if (!force && cached && now - cached.fetchedAt < UPDATE_CACHE_TTL_MS) {
      // Refresh LRU recency on hit
      this.cachedLatestUpdates.delete(targetUrl);
      this.cachedLatestUpdates.set(targetUrl, cached);
      return { ...cached, cached: true };
    }

    let inFlight = this.inFlightUpdateFetches.get(targetUrl);
    if (!inFlight) {
      inFlight = (async () => {
        const isExplicitConfiguredLoopback =
          !overrideUrl?.trim() &&
          this.configuredLoopbackUpdateUrl !== null &&
          targetUrl === this.configuredLoopbackUpdateUrl;
        let currentUrl = isExplicitConfiguredLoopback
          ? targetUrl
          : await this.assertSafeUpdateEndpointUrl(targetUrl);
        let res: Response | null = null;
        for (let hop = 0; hop <= UPDATE_MAX_REDIRECTS; hop += 1) {
          res = await this.updateFetch(currentUrl, {
            headers: { accept: "application/json" },
            redirect: "manual",
            signal: AbortSignal.timeout(8_000),
          });
          if (res.status >= 300 && res.status < 400) {
            const location = res.headers.get("location")?.trim();
            if (!location) {
              throw new Error(
                `Updater manifest returned redirect HTTP ${res.status} without Location header`,
              );
            }
            if (hop >= UPDATE_MAX_REDIRECTS) {
              throw new Error(
                `Updater manifest exceeded maximum redirects (${UPDATE_MAX_REDIRECTS})`,
              );
            }
            let nextUrl: string;
            try {
              nextUrl = new URL(location, currentUrl).toString();
            } catch {
              throw new GuardrailError(
                "INVALID_UPDATER_ENDPOINT",
                `Updater redirect Location "${location}" is not a valid URL`,
              );
            }
            currentUrl = await this.assertSafeUpdateEndpointUrl(nextUrl);
            continue;
          }
          break;
        }
        if (!res || !res.ok) {
          throw new Error(`Updater manifest returned HTTP ${res?.status ?? "unknown"}`);
        }
        const raw = (await res.json()) as {
          version?: unknown;
          notes?: unknown;
          pub_date?: unknown;
          platforms?: unknown;
          releaseUrl?: unknown;
        };
        const version = typeof raw.version === "string" ? raw.version.trim() : "";
        if (!version) {
          throw new Error("Updater manifest is missing a valid version field");
        }
        const entry: CachedLatestUpdate = {
          version,
          ...(typeof raw.notes === "string" ? { notes: raw.notes } : {}),
          ...(typeof raw.pub_date === "string" ? { pub_date: raw.pub_date } : {}),
          ...(raw.platforms && typeof raw.platforms === "object" && !Array.isArray(raw.platforms)
            ? { platforms: raw.platforms as Record<string, unknown> }
            : {}),
          releaseUrl:
            typeof raw.releaseUrl === "string" && raw.releaseUrl.trim()
              ? raw.releaseUrl.trim()
              : DEFAULT_RELEASE_PAGE_URL,
          fetchedAt: Date.now(),
        };
        if (this.cachedLatestUpdates.has(targetUrl)) {
          this.cachedLatestUpdates.delete(targetUrl);
        } else {
          while (this.cachedLatestUpdates.size >= UPDATE_CACHE_MAX_ENTRIES) {
            const oldestKey = this.cachedLatestUpdates.keys().next().value;
            if (oldestKey === undefined) break;
            this.cachedLatestUpdates.delete(oldestKey);
          }
        }
        this.cachedLatestUpdates.set(targetUrl, entry);
        return entry;
      })().finally(() => {
        this.inFlightUpdateFetches.delete(targetUrl);
      });
      this.inFlightUpdateFetches.set(targetUrl, inFlight);
    }

    const fresh = await inFlight;
    return { ...fresh, cached: false };
  }
}
