import type { HeatFeedback, NormalizedSignal } from "./schema.js";

export const RING4_WINDOW_MS = 48 * 60 * 60 * 1000;

const MENTION_TYPES = new Set(["rival_name_burst", "cross_channel_echo"]);

export interface WatchState {
  entityId: string;
  ring: 1 | 2 | 3 | 4;
  watchStartedAt: string | null;
  watchExpiresAt: string | null;
  reason: string;
}

export interface RingTracker {
  watches: ReadonlyMap<string, WatchState>;
}

export function emptyTracker(): RingTracker {
  return { watches: new Map() };
}

export function trackerFromAssignments(
  assignments: readonly { entityId: string; ring: 1 | 2 | 3 }[],
): RingTracker {
  const watches = new Map<string, WatchState>();
  for (const assignment of assignments) {
    watches.set(assignment.entityId, {
      entityId: assignment.entityId,
      ring: assignment.ring,
      watchStartedAt: null,
      watchExpiresAt: null,
      reason: "seed",
    });
  }
  return { watches };
}

export function isWatchActive(watch: WatchState, now: Date): boolean {
  if (watch.ring !== 4) return true;
  if (!watch.watchExpiresAt) return false;
  return Date.parse(watch.watchExpiresAt) > now.getTime();
}

export function activeRing4(tracker: RingTracker, now: Date): WatchState[] {
  return [...tracker.watches.values()]
    .filter((watch) => watch.ring === 4 && isWatchActive(watch, now))
    .sort((a, b) => a.entityId.localeCompare(b.entityId));
}

export function expireWatches(
  tracker: RingTracker,
  now: Date,
): { tracker: RingTracker; expired: WatchState[] } {
  const watches = new Map<string, WatchState>();
  const expired: WatchState[] = [];
  for (const watch of tracker.watches.values()) {
    if (watch.ring === 4 && !isWatchActive(watch, now)) {
      expired.push(watch);
      continue;
    }
    watches.set(watch.entityId, watch);
  }
  return { tracker: { watches }, expired };
}

function clone(tracker: RingTracker): Map<string, WatchState> {
  return new Map(tracker.watches);
}

/**
 * An unwatched entity named in a rival burst or a cross-channel echo enters
 * Ring 4. The window is fixed at 48 hours from the first qualifying mention
 * and is not extended by later mentions. Permanent rings are left alone.
 * An expired Ring 4 row still sitting in the map is replaced with a new window.
 */
export function applySignalsToRings(
  tracker: RingTracker,
  signals: readonly NormalizedSignal[],
  now: Date,
): RingTracker {
  const watches = clone(tracker);
  for (const signal of signals) {
    if (!MENTION_TYPES.has(signal.signal_type)) continue;
    for (const entityId of signal.entity_ids) {
      const current = watches.get(entityId);
      if (current && current.ring !== 4) continue;
      if (current && current.ring === 4 && isWatchActive(current, now)) continue;
      const started = now.toISOString();
      watches.set(entityId, {
        entityId,
        ring: 4,
        watchStartedAt: started,
        watchExpiresAt: new Date(now.getTime() + RING4_WINDOW_MS).toISOString(),
        reason: signal.signal_type,
      });
    }
  }
  return { watches };
}

export function applyTriggerToRings(
  tracker: RingTracker,
  pair: { entityA: string; entityB: string },
  now: Date,
): RingTracker {
  const watches = clone(tracker);
  for (const entityId of [pair.entityA, pair.entityB]) {
    const current = watches.get(entityId);
    if (!current || current.ring !== 4 || !isWatchActive(current, now)) continue;
    watches.set(entityId, {
      ...current,
      ring: 3,
      watchExpiresAt: null,
      reason: "heat_trigger",
    });
  }
  return { watches };
}

export function applyFeedbackToRings(
  tracker: RingTracker,
  pair: { entityA: string; entityB: string },
  feedback: HeatFeedback,
): RingTracker {
  const watches = clone(tracker);
  for (const entityId of [pair.entityA, pair.entityB]) {
    const current = watches.get(entityId);
    if (!current || current.ring !== 3) continue;
    if (feedback === "looks_real") {
      watches.set(entityId, {
        ...current,
        ring: 2,
        watchExpiresAt: null,
        reason: "looks_real",
      });
      continue;
    }
    if (current.reason === "heat_trigger") {
      watches.delete(entityId);
    }
  }
  return { watches };
}
