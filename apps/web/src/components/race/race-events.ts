import { useCallback, useEffect, useState } from "react";
import {
  fetchRace,
  fetchRaces,
  type SessionRaceLaneRecord,
  type SessionRaceRecord,
} from "../../lib/api.js";

export const RACE_UPDATED_EVENT = "nous:race-updated";
export const OPEN_RACE_ARENA_EVENT = "nous:open-race-arena";

export interface RaceUpdatedEventDetail {
  action?: string;
  raceId: string;
  parentSessionId?: string | null;
  workstreamId?: string | null;
  laneId?: string | null;
  race?: SessionRaceRecord;
}

export interface OpenRaceArenaDetail {
  raceId: string;
  primarySessionId?: string;
  splitSessionId?: string | null;
  viewMode?: "live" | "overview";
}

export interface RaceSessionContext {
  race: SessionRaceRecord;
  lane: SessionRaceLaneRecord;
  blindHidden: boolean;
  laneBadge: string;
  cleanTitle: string;
}

export function dispatchRaceUpdatedEvent(detail: RaceUpdatedEventDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<RaceUpdatedEventDetail>(RACE_UPDATED_EVENT, { detail }));
}

export function dispatchOpenRaceArena(detail: OpenRaceArenaDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<OpenRaceArenaDetail>(OPEN_RACE_ARENA_EVENT, { detail }));
}

export function isRaceBlindHidden(
  race: Pick<SessionRaceRecord, "blindMode" | "blindRevealedAt">,
): boolean {
  return Boolean(race.blindMode && !race.blindRevealedAt);
}

/**
 * Strips legacy bracketed `[Race] `, `[赛马] `, or `[对比] ` prefixes (and any legacy
 * trailing ` · <bot> (<provider>/<model>)` suffix when `stripLegacySuffix` is set).
 */
export function stripLegacyRaceTitlePrefix(rawTitle: string): string {
  const stripped = rawTitle.trim().replace(/^\[(?:Race|赛马|对比)\]\s*/i, "");
  return stripped.trim();
}

export function getRaceLaneDisplayName(
  race: Pick<SessionRaceRecord, "blindMode" | "blindRevealedAt">,
  lane: Pick<SessionRaceLaneRecord, "label" | "blindAlias">,
): string {
  if (isRaceBlindHidden(race)) {
    return lane.blindAlias;
  }
  return lane.label;
}

/**
 * Formats a compact, distinct badge for a race lane.
 * Strictly masks provider/model/effort to `Candidate A/B/...` whenever Blind Mode is active and unrevealed.
 */
export function formatRaceLaneBadge(
  race: Pick<SessionRaceRecord, "blindMode" | "blindRevealedAt" | "lanes">,
  lane: Pick<
    SessionRaceLaneRecord,
    "laneId" | "laneIndex" | "label" | "blindAlias" | "botId" | "botName" | "provider" | "model" | "effort"
  >,
  opts?: { includeBotName?: boolean },
): string {
  if (isRaceBlindHidden(race)) {
    return lane.blindAlias;
  }
  const uniqueProviders = new Set(race.lanes.map((l) => l.provider));
  const uniqueBots = new Set(race.lanes.map((l) => l.botId));
  const configKey = (l: Pick<SessionRaceLaneRecord, "botId" | "provider" | "model" | "effort">) =>
    `${l.botId}|${l.provider}|${l.model}|${l.effort}`;
  const sameConfigLanes = race.lanes.filter((l) => configKey(l) === configKey(lane));
  const dupIdx =
    sameConfigLanes.length > 1
      ? sameConfigLanes.findIndex((l) => l.laneId === lane.laneId) + 1
      : 0;

  const modelPart =
    uniqueProviders.size > 1 ? `${lane.provider}/${lane.model}` : lane.model;
  const effortPart = lane.effort ? ` · ${lane.effort}` : "";
  const botPrefix =
    opts?.includeBotName && uniqueBots.size > 1 && lane.botName ? `${lane.botName} · ` : "";
  const dupSuffix = dupIdx > 0 ? ` #${dupIdx}` : "";
  return `${botPrefix}${modelPart}${effortPart}${dupSuffix}`;
}

export function buildRaceSessionContext(
  race: SessionRaceRecord | null | undefined,
  sessionId: string | null | undefined,
): RaceSessionContext | null {
  if (!race || !sessionId) return null;
  const lane = race.lanes.find((l) => l.sessionId === sessionId);
  if (!lane) return null;
  const blindHidden = isRaceBlindHidden(race);
  return {
    race,
    lane,
    blindHidden,
    laneBadge: formatRaceLaneBadge(race, lane, { includeBotName: true }),
    cleanTitle: stripLegacyRaceTitlePrefix(race.title) || "多路赛马",
  };
}

export function formatRaceElapsed(ms?: number): string {
  if (!ms || ms <= 0) return "0s";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${min}m${rem}s`;
}

export function formatRaceCompactTokens(n?: number): string {
  if (!n || n <= 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function useRaceRecord(
  hubUrl: string,
  raceId: string | null | undefined,
): {
  race: SessionRaceRecord | null;
  loading: boolean;
  refresh: () => Promise<void>;
} {
  const [race, setRace] = useState<SessionRaceRecord | null>(null);
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    if (!hubUrl || !raceId) {
      setRace(null);
      return;
    }
    setLoading(true);
    try {
      const rec = await fetchRace(hubUrl, raceId);
      setRace(rec);
    } catch {
      // ignore transient error
    } finally {
      setLoading(false);
    }
  }, [hubUrl, raceId]);

  useEffect(() => {
    if (!hubUrl || !raceId) {
      setRace(null);
      return;
    }
    const ctrl = new AbortController();
    setLoading(true);
    void fetchRace(hubUrl, raceId, ctrl.signal)
      .then((rec) => {
        if (!ctrl.signal.aborted) setRace(rec);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [hubUrl, raceId]);

  useEffect(() => {
    if (typeof window === "undefined" || !raceId) return undefined;
    const handler = (evt: Event) => {
      const detail = (evt as CustomEvent<RaceUpdatedEventDetail>).detail;
      if (!detail || detail.raceId !== raceId) return;
      if (detail.race) {
        setRace(detail.race);
      } else {
        void refresh();
      }
    };
    window.addEventListener(RACE_UPDATED_EVENT, handler);
    return () => window.removeEventListener(RACE_UPDATED_EVENT, handler);
  }, [raceId, refresh]);

  return { race, loading, refresh };
}

/**
 * Lightweight live map of recent races indexed by `raceId`, kept synchronized via
 * `RACE_UPDATED_EVENT` so Sidebar rows (Recent & Fleet/Bot tabs) can display crisp
 * lane badges and strictly enforce Blind Mode masking without leaking real models.
 */
export function useRacesById(
  hubUrl: string,
  raceIdsSignature: string,
): Map<string, SessionRaceRecord> {
  const [racesById, setRacesById] = useState<Map<string, SessionRaceRecord>>(() => new Map());

  useEffect(() => {
    if (!hubUrl || !raceIdsSignature) {
      return;
    }
    const ctrl = new AbortController();
    void fetchRaces(hubUrl, { limit: 100, signal: ctrl.signal })
      .then((list) => {
        if (ctrl.signal.aborted) return;
        const map = new Map<string, SessionRaceRecord>();
        for (const r of list) {
          map.set(r.id, r);
        }
        setRacesById(map);
      })
      .catch(() => undefined);
    return () => ctrl.abort();
  }, [hubUrl, raceIdsSignature]);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const handler = (evt: Event) => {
      const detail = (evt as CustomEvent<RaceUpdatedEventDetail>).detail;
      if (!detail || !detail.raceId) return;
      if (detail.race) {
        const updated = detail.race;
        setRacesById((prev) => {
          const next = new Map(prev);
          next.set(updated.id, updated);
          return next;
        });
      } else if (hubUrl) {
        void fetchRace(hubUrl, detail.raceId)
          .then((rec) => {
            setRacesById((prev) => {
              const next = new Map(prev);
              next.set(rec.id, rec);
              return next;
            });
          })
          .catch(() => undefined);
      }
    };
    window.addEventListener(RACE_UPDATED_EVENT, handler);
    return () => window.removeEventListener(RACE_UPDATED_EVENT, handler);
  }, [hubUrl]);

  return racesById;
}

export function useParentSessionRaces(
  hubUrl: string,
  parentSessionId: string | null | undefined,
): {
  races: SessionRaceRecord[];
  refresh: () => Promise<void>;
} {
  const [races, setRaces] = useState<SessionRaceRecord[]>([]);

  const refresh = useCallback(async () => {
    if (!hubUrl || !parentSessionId) {
      setRaces([]);
      return;
    }
    try {
      const list = await fetchRaces(hubUrl, { parentSessionId, limit: 20 });
      setRaces(list);
    } catch {
      // ignore transient error
    }
  }, [hubUrl, parentSessionId]);

  useEffect(() => {
    if (!hubUrl || !parentSessionId) {
      setRaces([]);
      return;
    }
    const ctrl = new AbortController();
    void fetchRaces(hubUrl, { parentSessionId, limit: 20, signal: ctrl.signal })
      .then((list) => {
        if (!ctrl.signal.aborted) setRaces(list);
      })
      .catch(() => undefined);
    return () => ctrl.abort();
  }, [hubUrl, parentSessionId]);

  useEffect(() => {
    if (typeof window === "undefined" || !parentSessionId) return undefined;
    const handler = (evt: Event) => {
      const detail = (evt as CustomEvent<RaceUpdatedEventDetail>).detail;
      if (!detail) return;
      if (detail.parentSessionId !== parentSessionId) return;
      if (detail.race) {
        const nextRace = detail.race;
        setRaces((prev) => {
          const exists = prev.some((r) => r.id === nextRace.id);
          if (exists) {
            return prev.map((r) => (r.id === nextRace.id ? nextRace : r));
          }
          return [nextRace, ...prev];
        });
      } else {
        void refresh();
      }
    };
    window.addEventListener(RACE_UPDATED_EVENT, handler);
    return () => window.removeEventListener(RACE_UPDATED_EVENT, handler);
  }, [parentSessionId, refresh]);

  return { races, refresh };
}
