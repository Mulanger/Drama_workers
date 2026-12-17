import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_TWITCH_WEIGHTS,
  TRIGGER_THRESHOLD,
  activeRing4,
  applyFeedbackToRings,
  applySignalsToRings,
  applyTriggerToRings,
  defaultHeatConfig,
  expireWatches,
  isWatchActive,
  normalizeSignal,
  projectState,
  ringAssignments,
  rivalsFromSeed,
  runHeatCycle,
  scorePair,
  scoreWindow,
  trackerFromAssignments,
  tuneWeights,
  type NormalizedSignal,
  type SeedFile,
} from "../src/index.js";

const seed = JSON.parse(
  readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../supabase/seed/entities-seed.json"),
    "utf8",
  ),
) as SeedFile;

function signal(partial: {
  signal_type: NormalizedSignal["signal_type"];
  entity_ids: string[];
  pair_key?: string | null;
  occurred_at?: string;
  id?: string;
  platform?: NormalizedSignal["platform"];
}): NormalizedSignal {
  return normalizeSignal({
    platform: partial.platform ?? "twitch",
    signal_type: partial.signal_type,
    entity_ids: partial.entity_ids,
    pair_key: partial.pair_key,
    occurred_at: partial.occurred_at ?? "2026-12-17T12:00:00.000Z",
    channel_id: "1",
    channel_login: "Example",
    dedupe_subject: `${partial.signal_type}:${partial.entity_ids.join(",")}:${partial.occurred_at ?? "t"}`,
    ...(partial.id ? { id: partial.id } : {}),
  });
}

describe("heat engine", () => {
  const config = defaultHeatConfig();
  const windowStart = new Date("2026-12-17T10:00:00.000Z");
  const windowEnd = new Date("2026-12-17T12:00:00.000Z");

  it("keeps the trigger threshold at 60", () => {
    expect(TRIGGER_THRESHOLD).toBe(60);
    expect(config.threshold).toBe(60);
  });

  it("triggers at 60 and stays quiet below it", () => {
    const below = scorePair({
      entityA: "ent_b",
      entityB: "ent_a",
      signals: [
        signal({ signal_type: "title_change", entity_ids: ["ent_a", "ent_b"], pair_key: "ent_a|ent_b" }),
        signal({ signal_type: "chat_spike", entity_ids: ["ent_a", "ent_b"], pair_key: "ent_a|ent_b" }),
        signal({ signal_type: "category_change", entity_ids: ["ent_a", "ent_b"], pair_key: "ent_a|ent_b" }),
      ],
      windowStart,
      windowEnd,
      config,
    });
    expect(below.entity_a_id).toBe("ent_a");
    expect(below.entity_b_id).toBe("ent_b");
    expect(below.base_score).toBe(43);
    expect(below.score).toBe(43);
    expect(below.triggered).toBe(false);
    expect(below.triggered_at).toBeNull();

    const exact = scorePair({
      entityA: "ent_a",
      entityB: "ent_b",
      signals: [
        signal({ signal_type: "title_change", entity_ids: ["ent_a", "ent_b"], pair_key: "ent_a|ent_b" }),
        signal({ signal_type: "chat_spike", entity_ids: ["ent_a", "ent_b"], pair_key: "ent_a|ent_b" }),
        signal({ signal_type: "rival_name_burst", entity_ids: ["ent_a", "ent_b"], pair_key: "ent_a|ent_b" }),
      ],
      windowStart,
      windowEnd,
      config,
    });
    expect(exact.score).toBe(60);
    expect(exact.components).toEqual({ title_change: 20, chat_spike: 15, rival_name_burst: 25 });
    expect(exact.triggered).toBe(true);
    expect(exact.triggered_at).toBe(windowEnd.toISOString());
  });

  it("caps repeated signals of one type at twice the weight", () => {
    const spikes = Array.from({ length: 5 }, (_, index) =>
      signal({
        signal_type: "chat_spike",
        entity_ids: ["ent_a", "ent_b"],
        pair_key: "ent_a|ent_b",
        occurred_at: `2026-12-17T12:00:0${index}.000Z`,
      }),
    );
    const scored = scorePair({
      entityA: "ent_a",
      entityB: "ent_b",
      signals: spikes,
      windowStart,
      windowEnd: new Date("2026-12-17T12:10:00.000Z"),
      config,
    });
    expect(scored.components.chat_spike).toBe(30);
    expect(scored.triggered).toBe(false);
  });

  it("lets two fast-rising clips reach the threshold on their own", () => {
    const scored = scorePair({
      entityA: "ent_a",
      entityB: "ent_b",
      signals: [
        signal({ signal_type: "clip_fast_rising", entity_ids: ["ent_a", "ent_b"], pair_key: "ent_a|ent_b", occurred_at: "2026-12-17T11:00:00.000Z" }),
        signal({ signal_type: "clip_fast_rising", entity_ids: ["ent_a", "ent_b"], pair_key: "ent_a|ent_b", occurred_at: "2026-12-17T11:05:00.000Z" }),
      ],
      windowStart,
      windowEnd,
      config,
    });
    expect(scored.score).toBe(60);
    expect(scored.triggered).toBe(true);
  });

  it("applies the rival prior multiplier without moving the threshold", () => {
    const rivals = new Map([["ent_a", ["ent_b"]]]);
    const scored = scorePair({
      entityA: "ent_a",
      entityB: "ent_b",
      signals: [
        signal({ signal_type: "title_change", entity_ids: ["ent_a"], pair_key: null }),
        signal({ signal_type: "chat_spike", entity_ids: ["ent_a"], pair_key: null }),
        signal({ signal_type: "category_change", entity_ids: ["ent_a"], pair_key: null }),
      ],
      windowStart,
      windowEnd,
      config,
      rivalsOf: rivals,
    });
    expect(scored.base_score).toBe(43);
    expect(scored.multiplier).toBe(1.15);
    expect(scored.score).toBe(49.45);
    expect(scored.triggered).toBe(false);

    const hotter = scoreWindow({
      signals: [
        signal({ signal_type: "rival_name_burst", entity_ids: ["ent_a", "ent_b"], pair_key: "ent_a|ent_b" }),
        signal({ signal_type: "title_change", entity_ids: ["ent_a", "ent_b"], pair_key: "ent_a|ent_b" }),
        signal({ signal_type: "chat_spike", entity_ids: ["ent_a", "ent_b"], pair_key: "ent_a|ent_b" }),
        signal({ signal_type: "category_change", entity_ids: ["ent_a", "ent_b"], pair_key: "ent_a|ent_b" }),
      ],
      rivalsOf: rivals,
      windowStart,
      windowEnd,
      config,
    });
    expect(hotter).toHaveLength(1);
    expect(hotter[0]?.base_score).toBe(68);
    expect(hotter[0]?.score).toBe(78.2);
    expect(hotter[0]?.triggered).toBe(true);
  });

  it("scores a non-twitch signal with the same engine", () => {
    const scored = scorePair({
      entityA: "ent_a",
      entityB: "ent_b",
      signals: [
        signal({
          platform: "kick",
          signal_type: "clip_fast_rising",
          entity_ids: ["ent_a", "ent_b"],
          pair_key: "ent_a|ent_b",
        }),
        signal({
          platform: "kick",
          signal_type: "clip_fast_rising",
          entity_ids: ["ent_a", "ent_b"],
          pair_key: "ent_a|ent_b",
          occurred_at: "2026-12-17T11:30:00.000Z",
        }),
      ],
      windowStart,
      windowEnd,
      config,
    });
    expect(scored.triggered).toBe(true);
  });

  it("tunes weights from feedback and leaves the threshold at 60", () => {
    const components = { title_change: 20, chat_spike: 15 } as const;
    const once = tuneWeights(
      { ...DEFAULT_TWITCH_WEIGHTS },
      DEFAULT_TWITCH_WEIGHTS,
      components,
      "false_alarm",
    );
    expect(once.title_change).toBe(18);
    expect(once.chat_spike).toBe(13.5);
    expect(once.clip_fast_rising).toBe(DEFAULT_TWITCH_WEIGHTS.clip_fast_rising);
    let weights = { ...DEFAULT_TWITCH_WEIGHTS };
    for (let i = 0; i < 20; i += 1) {
      weights = tuneWeights(weights, DEFAULT_TWITCH_WEIGHTS, { title_change: 20 }, "false_alarm");
    }
    expect(weights.title_change).toBe(10);
    weights = { ...DEFAULT_TWITCH_WEIGHTS };
    for (let i = 0; i < 20; i += 1) {
      weights = tuneWeights(weights, DEFAULT_TWITCH_WEIGHTS, { title_change: 20 }, "looks_real");
    }
    expect(weights.title_change).toBe(30);
    expect(TRIGGER_THRESHOLD).toBe(60);
  });

  it("uses the tuned weight on the next cycle", () => {
    const rivals = new Map<string, string[]>([]);
    let state = {
      tracker: trackerFromAssignments([{ entityId: "ent_a", ring: 1 as const }, { entityId: "ent_b", ring: 1 as const }]),
      weights: tuneWeights(
        { ...DEFAULT_TWITCH_WEIGHTS },
        DEFAULT_TWITCH_WEIGHTS,
        { title_change: 20 },
        "false_alarm",
      ),
      recent: [],
    };
    const now = new Date("2026-12-17T12:00:00.000Z");
    const cycle = runHeatCycle(
      state,
      [signal({ signal_type: "title_change", entity_ids: ["ent_a", "ent_b"], pair_key: "ent_a|ent_b" })],
      now,
      defaultHeatConfig(),
      rivals,
    );
    expect(cycle.scores[0]?.components.title_change).toBe(18);
    expect(cycle.scores[0]?.triggered).toBe(false);
    state = cycle.state;
    expect(state.weights.title_change).toBe(18);
  });

  it("loads rival priors from the verified seed", () => {
    const rivals = rivalsFromSeed(seed.entities);
    expect(rivals.get("ent_xqc")).toEqual(
      expect.arrayContaining(["ent_mizkif", "ent_adinross", "ent_hasanabi", "ent_trainwreckstv"]),
    );
    expect(ringAssignments(seed.entities)).toHaveLength(60);
    expect(ringAssignments(seed.entities).every((row) => row.ring === 1)).toBe(true);
  });
});

describe("rings", () => {
  const start = new Date("2026-12-17T00:00:00.000Z");
  const mention = signal({
    signal_type: "rival_name_burst",
    entity_ids: ["ent_xqc", "ent_outsider"],
    pair_key: "ent_outsider|ent_xqc",
    occurred_at: start.toISOString(),
  });

  it("opens a 48 hour ring 4 watch and does not extend it", () => {
    const seeded = trackerFromAssignments([{ entityId: "ent_xqc", ring: 1 }]);
    const opened = applySignalsToRings(seeded, [mention], start);
    const watch = opened.watches.get("ent_outsider");
    expect(watch?.ring).toBe(4);
    expect(watch?.watchExpiresAt).toBe("2026-12-19T00:00:00.000Z");
    expect(opened.watches.get("ent_xqc")?.ring).toBe(1);
    const later = new Date("2026-12-17T06:00:00.000Z");
    const again = applySignalsToRings(opened, [mention], later);
    expect(again.watches.get("ent_outsider")?.watchExpiresAt).toBe("2026-12-19T00:00:00.000Z");
  });

  it("expires ring 4 at exactly 48 hours and keeps it one millisecond before", () => {
    const seeded = trackerFromAssignments([{ entityId: "ent_xqc", ring: 1 }]);
    const opened = applySignalsToRings(seeded, [mention], start);
    const watch = opened.watches.get("ent_outsider");
    expect(watch).toBeTruthy();
    const justBefore = new Date(Date.parse(watch!.watchExpiresAt!) - 1);
    const exactly = new Date(watch!.watchExpiresAt!);
    expect(isWatchActive(watch!, justBefore)).toBe(true);
    expect(activeRing4(opened, justBefore).map((row) => row.entityId)).toEqual(["ent_outsider"]);
    expect(isWatchActive(watch!, exactly)).toBe(false);
    const expired = expireWatches(opened, exactly);
    expect(expired.expired.map((row) => row.entityId)).toEqual(["ent_outsider"]);
    expect(expired.tracker.watches.has("ent_outsider")).toBe(false);
    expect(expired.tracker.watches.get("ent_xqc")?.ring).toBe(1);
  });

  it("promotes an active ring 4 watch to ring 3 on trigger, then follows feedback", () => {
    const seeded = trackerFromAssignments([{ entityId: "ent_xqc", ring: 1 }]);
    const opened = applySignalsToRings(seeded, [mention], start);
    const promoted = applyTriggerToRings(opened, { entityA: "ent_outsider", entityB: "ent_xqc" }, start);
    expect(promoted.watches.get("ent_outsider")?.ring).toBe(3);
    expect(promoted.watches.get("ent_outsider")?.watchExpiresAt).toBeNull();
    expect(promoted.watches.get("ent_xqc")?.ring).toBe(1);
    const confirmed = applyFeedbackToRings(
      promoted,
      { entityA: "ent_outsider", entityB: "ent_xqc" },
      "looks_real",
    );
    expect(confirmed.watches.get("ent_outsider")?.ring).toBe(2);
    const dropped = applyFeedbackToRings(
      promoted,
      { entityA: "ent_outsider", entityB: "ent_xqc" },
      "false_alarm",
    );
    expect(dropped.watches.has("ent_outsider")).toBe(false);
    expect(dropped.watches.get("ent_xqc")?.ring).toBe(1);
  });

  it("does not promote a ring 4 watch that has already expired", () => {
    const seeded = trackerFromAssignments([]);
    const opened = applySignalsToRings(seeded, [mention], start);
    const after = new Date("2026-12-19T00:00:00.000Z");
    const promoted = applyTriggerToRings(opened, { entityA: "ent_outsider", entityB: "ent_xqc" }, after);
    expect(promoted.watches.get("ent_outsider")?.ring).toBe(4);
  });

  it("replays the same transitions from stored rows", () => {
    const projected = projectState({
      assignments: [{ entityId: "ent_xqc", ring: 1 }],
      signals: [mention],
      heats: [
        {
          entity_a_id: "ent_outsider",
          entity_b_id: "ent_xqc",
          triggered: true,
          triggered_at: "2026-12-17T01:00:00.000Z",
          feedback: "looks_real",
          feedback_at: "2026-12-17T02:00:00.000Z",
          components: { rival_name_burst: 25 },
        },
      ],
      now: new Date("2026-12-18T00:00:00.000Z"),
    });
    expect(projected.tracker.watches.get("ent_outsider")?.ring).toBe(2);
    expect(projected.weights.rival_name_burst).toBe(26.25);
    const expired = projectState({
      assignments: [],
      signals: [mention],
      heats: [],
      now: new Date("2026-12-19T00:00:00.000Z"),
    });
    expect(expired.tracker.watches.has("ent_outsider")).toBe(false);
  });
});
