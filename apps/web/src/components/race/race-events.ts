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

export function dispatchRaceUpdatedEvent(detail: RaceUpdatedEventDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<RaceUpdatedEventDetail>(RACE_UPDATED_EVENT, { detail }));
}

export function dispatchOpenRaceArena(detail: OpenRaceArenaDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<OpenRaceArenaDetail>(OPEN_RACE_ARENA_EVENT, { detail }));
}

export function isRaceBlindHidden(race: Pick<SessionRaceRecord, "blindMode" | "blindRevealedAt">): boolean {
  return Boolean(race.blindMode && !race.blindRevealedAt);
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
