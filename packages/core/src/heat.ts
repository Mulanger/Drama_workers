import {
  SIGNAL_TYPES,
  type HeatFeedback,
  type HeatScoreDraft,
  type NormalizedSignal,
  type SignalType,
} from "./schema.js";
import { splitPairKey } from "./signals.js";
import {
  applyFeedbackToRings,
  applySignalsToRings,
  applyTriggerToRings,
  expireWatches,
  trackerFromAssignments,
  type RingTracker,
} from "./rings.js";

export const TRIGGER_THRESHOLD = 60;

/** Default Twitch weights. A single rule cannot reach 60; combinations can. */
export const DEFAULT_TWITCH_WEIGHTS: Record<SignalType, number> = {
  chat_message_sample: 0,
  chat_spike: 15,
  rival_name_burst: 25,
  title_change: 20,
  category_change: 8,
  stream_online: 2,
  stream_offline: 1,
  clip_created: 5,
  clip_fast_rising: 30,
  chat_mode_change: 12,
  cross_channel_echo: 18,
};

export const PER_TYPE_CAP_MULTIPLIER = 2;
export const DEFAULT_RIVAL_MULTIPLIER = 1.15;
export const DEFAULT_WINDOW_MS = 2 * 60 * 60 * 1000;
export const WEIGHT_FLOOR_RATIO = 0.5;
export const WEIGHT_CEILING_RATIO = 1.5;
export const FALSE_ALARM_FACTOR = 0.9;
export const LOOKS_REAL_FACTOR = 1.05;

const CHANNEL_LOCAL = new Set<SignalType>([
  "chat_message_sample",
  "chat_spike",
  "title_change",
  "category_change",
  "stream_online",
  "stream_offline",
  "clip_created",
  "clip_fast_rising",
  "chat_mode_change",
]);

export interface HeatConfig {
  weights: Record<SignalType, number>;
  defaults: Record<SignalType, number>;
  threshold: number;
  windowMs: number;
  perTypeCapMultiplier: number;
  rivalMultiplier: number;
}

export function defaultHeatConfig(
  overrides: Partial<HeatConfig> = {},
): HeatConfig {
  return {
    weights: { ...DEFAULT_TWITCH_WEIGHTS },
    defaults: { ...DEFAULT_TWITCH_WEIGHTS },
    threshold: TRIGGER_THRESHOLD,
    windowMs: DEFAULT_WINDOW_MS,
    perTypeCapMultiplier: PER_TYPE_CAP_MULTIPLIER,
    rivalMultiplier: DEFAULT_RIVAL_MULTIPLIER,
    ...overrides,
  };
}

export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function tuneWeights(
  weights: Record<SignalType, number>,
  defaults: Record<SignalType, number>,
  components: Partial<Record<SignalType, number>>,
  feedback: HeatFeedback,
): Record<SignalType, number> {
  const factor = feedback === "false_alarm" ? FALSE_ALARM_FACTOR : LOOKS_REAL_FACTOR;
  const next = { ...weights };
  for (const type of SIGNAL_TYPES) {
    const contribution = components[type];
    if (typeof contribution !== "number" || contribution <= 0) continue;
    const floor = defaults[type] * WEIGHT_FLOOR_RATIO;
    const ceiling = defaults[type] * WEIGHT_CEILING_RATIO;
    const tuned = next[type] * factor;
    next[type] = round2(Math.min(ceiling, Math.max(floor, tuned)));
  }
  return next;
}

function inWindow(signal: NormalizedSignal, startMs: number, endMs: number): boolean {
  const at = Date.parse(signal.occurred_at);
  return at >= startMs && at <= endMs;
}

export function isRivalPair(
  entityA: string,
  entityB: string,
  rivalsOf: ReadonlyMap<string, readonly string[]>,
): boolean {
  return (
    (rivalsOf.get(entityA)?.includes(entityB) ?? false) ||
    (rivalsOf.get(entityB)?.includes(entityA) ?? false)
  );
}

export function signalsForPair(
  signals: readonly NormalizedSignal[],
  entityA: string,
  entityB: string,
  rivalsOf: ReadonlyMap<string, readonly string[]>,
): NormalizedSignal[] {
  const key = entityA < entityB ? `${entityA}|${entityB}` : `${entityB}|${entityA}`;
  const matched: NormalizedSignal[] = [];
  for (const signal of signals) {
    if (signal.pair_key === key) {
      matched.push(signal);
      continue;
    }
    if (signal.pair_key) continue;
    if (!CHANNEL_LOCAL.has(signal.signal_type)) continue;
    const broadcaster = signal.entity_ids[0];
    if (!broadcaster) continue;
    const other = broadcaster === entityA ? entityB : broadcaster === entityB ? entityA : null;
    if (!other) continue;
    if (isRivalPair(broadcaster, other, rivalsOf)) matched.push(signal);
  }
  return matched;
}

export function scorePair(input: {
  entityA: string;
  entityB: string;
  signals: readonly NormalizedSignal[];
  windowStart: Date;
  windowEnd: Date;
  config: HeatConfig;
  rivalsOf?: ReadonlyMap<string, readonly string[]>;
}): HeatScoreDraft {
  const entityA = input.entityA < input.entityB ? input.entityA : input.entityB;
  const entityB = input.entityA < input.entityB ? input.entityB : input.entityA;
  const rivalsOf = input.rivalsOf ?? new Map<string, readonly string[]>();
  const startMs = input.windowStart.getTime();
  const endMs = input.windowEnd.getTime();
  const relevant = signalsForPair(
    input.signals.filter((signal) => inWindow(signal, startMs, endMs)),
    entityA,
    entityB,
    rivalsOf,
  );
  const counts = new Map<SignalType, number>();
  const signalIds: string[] = [];
  for (const signal of relevant) {
    counts.set(signal.signal_type, (counts.get(signal.signal_type) ?? 0) + 1);
    if (signal.id) signalIds.push(signal.id);
  }
  const components: Partial<Record<SignalType, number>> = {};
  let base = 0;
  for (const type of SIGNAL_TYPES) {
    const count = counts.get(type) ?? 0;
    if (count === 0) continue;
    const weight = input.config.weights[type] ?? 0;
    const cap = weight * input.config.perTypeCapMultiplier;
    const contribution = round2(Math.min(weight * count, cap));
    if (contribution <= 0) continue;
    components[type] = contribution;
    base += contribution;
  }
  base = round2(base);
  const multiplier = isRivalPair(entityA, entityB, rivalsOf)
    ? input.config.rivalMultiplier
    : 1;
  const score = round2(base * multiplier);
  const triggered = score >= input.config.threshold;
  return {
    pair_key: `${entityA}|${entityB}`,
    entity_a_id: entityA,
    entity_b_id: entityB,
    window_start: input.windowStart.toISOString(),
    window_end: input.windowEnd.toISOString(),
    score,
    base_score: base,
    multiplier,
    components,
    signal_ids: signalIds,
    triggered,
    triggered_at: triggered ? input.windowEnd.toISOString() : null,
  };
}

export function discoverPairs(
  signals: readonly NormalizedSignal[],
  rivalsOf: ReadonlyMap<string, readonly string[]>,
): string[] {
  const pairs = new Set<string>();
  for (const signal of signals) {
    if (signal.pair_key) {
      pairs.add(signal.pair_key);
      continue;
    }
    if (!CHANNEL_LOCAL.has(signal.signal_type)) continue;
    const broadcaster = signal.entity_ids[0];
    if (!broadcaster) continue;
    for (const rival of rivalsOf.get(broadcaster) ?? []) {
      if (rival === broadcaster) continue;
      const key = broadcaster < rival ? `${broadcaster}|${rival}` : `${rival}|${broadcaster}`;
      pairs.add(key);
    }
  }
  return [...pairs].sort();
}

export function scoreWindow(input: {
  signals: readonly NormalizedSignal[];
  rivalsOf: ReadonlyMap<string, readonly string[]>;
  windowStart: Date;
  windowEnd: Date;
  config: HeatConfig;
}): HeatScoreDraft[] {
  const startMs = input.windowStart.getTime();
  const endMs = input.windowEnd.getTime();
  const inRange = input.signals.filter((signal) => inWindow(signal, startMs, endMs));
  return discoverPairs(inRange, input.rivalsOf).map((key) => {
    const { entityA, entityB } = splitPairKey(key);
    return scorePair({
      entityA,
      entityB,
      signals: inRange,
      windowStart: input.windowStart,
      windowEnd: input.windowEnd,
      config: input.config,
      rivalsOf: input.rivalsOf,
    });
  });
}

export interface HeatCycleState {
  tracker: RingTracker;
  weights: Record<SignalType, number>;
  recent: NormalizedSignal[];
}

export function runHeatCycle(
  state: HeatCycleState,
  incoming: readonly NormalizedSignal[],
  now: Date,
  config: HeatConfig,
  rivalsOf: ReadonlyMap<string, readonly string[]>,
): { state: HeatCycleState; scores: HeatScoreDraft[]; expired: number } {
  const windowStart = new Date(now.getTime() - config.windowMs);
  const recent = [...state.recent, ...incoming].filter(
    (signal) => Date.parse(signal.occurred_at) >= windowStart.getTime(),
  );
  let tracker = expireWatches(state.tracker, now).tracker;
  tracker = applySignalsToRings(tracker, incoming, now);
  const scored = scoreWindow({
    signals: recent,
    rivalsOf,
    windowStart,
    windowEnd: now,
    config: { ...config, weights: state.weights },
  });
  for (const score of scored) {
    if (!score.triggered) continue;
    tracker = applyTriggerToRings(
      tracker,
      { entityA: score.entity_a_id, entityB: score.entity_b_id },
      now,
    );
  }
  const expired = expireWatches(tracker, now).expired.length;
  tracker = expireWatches(tracker, now).tracker;
  return {
    state: { tracker, weights: state.weights, recent },
    scores: scored,
    expired,
  };
}

export interface ProjectedHeat {
  entity_a_id: string;
  entity_b_id: string;
  triggered: boolean;
  triggered_at: string | null;
  feedback: HeatFeedback | null;
  feedback_at: string | null;
  components: Partial<Record<SignalType, number>>;
}

/**
 * Rebuild ring watches and tuned weights from the seed plus stored signals
 * and heat rows. Bot A calls this on startup. Radar uses the same function
 * so the dashboard does not depend on process memory.
 */
export function projectState(input: {
  assignments: readonly { entityId: string; ring: 1 | 2 | 3 }[];
  signals: readonly NormalizedSignal[];
  heats: readonly ProjectedHeat[];
  now: Date;
  config?: HeatConfig;
}): { tracker: RingTracker; weights: Record<SignalType, number> } {
  const config = input.config ?? defaultHeatConfig();
  let tracker = trackerFromAssignments(input.assignments);
  let weights = { ...config.weights };
  type Kind = "signal" | "trigger" | "feedback";
  const events: { at: number; kind: Kind; signal?: NormalizedSignal; heat?: ProjectedHeat }[] = [];
  for (const signal of input.signals) {
    const at = Date.parse(signal.occurred_at);
    if (Number.isNaN(at)) continue;
    events.push({ at, kind: "signal", signal });
  }
  for (const heat of input.heats) {
    if (heat.triggered && heat.triggered_at) {
      events.push({ at: Date.parse(heat.triggered_at), kind: "trigger", heat });
    }
    if (heat.feedback && heat.feedback_at) {
      events.push({ at: Date.parse(heat.feedback_at), kind: "feedback", heat });
    }
  }
  const rank: Record<Kind, number> = { signal: 0, trigger: 1, feedback: 2 };
  events.sort((a, b) => a.at - b.at || rank[a.kind] - rank[b.kind]);
  for (const event of events) {
    const at = new Date(event.at);
    tracker = expireWatches(tracker, at).tracker;
    if (event.kind === "signal" && event.signal) {
      tracker = applySignalsToRings(tracker, [event.signal], at);
    } else if (event.kind === "trigger" && event.heat) {
      tracker = applyTriggerToRings(
        tracker,
        { entityA: event.heat.entity_a_id, entityB: event.heat.entity_b_id },
        at,
      );
    } else if (event.kind === "feedback" && event.heat?.feedback) {
      weights = tuneWeights(weights, config.defaults, event.heat.components, event.heat.feedback);
      tracker = applyFeedbackToRings(
        tracker,
        { entityA: event.heat.entity_a_id, entityB: event.heat.entity_b_id },
        event.heat.feedback,
      );
    }
  }
  tracker = expireWatches(tracker, input.now).tracker;
  return { tracker, weights };
}
