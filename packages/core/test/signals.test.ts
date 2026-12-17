import { describe, expect, it } from "vitest";
import {
  DisabledPlatformAdapter,
  buildDedupeKey,
  createV1Registry,
  mergeByDedupeKey,
  normalizeSignal,
  pairKey,
  toDramaSignalInsert,
  DRAMA_SIGNAL_COLUMNS,
} from "../src/index.js";

describe("signal normalization and dedupe", () => {
  it("builds a stable dedupe key and folds case", () => {
    const first = buildDedupeKey({
      platform: "twitch",
      signalType: "clip_created",
      channelId: "71092938",
      subject: "ClipABC",
    });
    const second = buildDedupeKey({
      platform: "twitch",
      signalType: "clip_created",
      channelId: "71092938",
      subject: "clipabc",
    });
    expect(first).toBe(second);
    expect(first).toBe("twitch:clip_created:71092938:clipabc");
    const other = buildDedupeKey({
      platform: "twitch",
      signalType: "clip_created",
      channelId: "71092938",
      subject: "clipxyz",
    });
    expect(other).not.toBe(first);
  });

  it("treats a replay with the same dedupe key as a duplicate", () => {
    const signal = normalizeSignal({
      platform: "twitch",
      signal_type: "stream_online",
      channel_id: "42",
      channel_login: "XQC",
      entity_ids: ["ent_xqc"],
      occurred_at: "2026-12-17T12:00:00.000Z",
      dedupe_subject: "stream-9",
    });
    expect(signal.channel_login).toBe("xqc");
    expect(signal.dedupe_key).toBe("twitch:stream_online:42:stream-9");
    const replay = { ...signal };
    const first = mergeByDedupeKey([], [signal, replay]);
    expect(first.fresh).toHaveLength(1);
    expect(first.duplicates).toHaveLength(1);
    const second = mergeByDedupeKey([signal.dedupe_key], [replay]);
    expect(second.fresh).toHaveLength(0);
    expect(second.duplicates).toHaveLength(1);
  });

  it("orders pair keys and aligns the insert with drama_signals columns", () => {
    expect(pairKey("ent_xqc", "ent_mizkif")).toBe("ent_mizkif|ent_xqc");
    const signal = normalizeSignal({
      platform: "twitch",
      signal_type: "cross_channel_echo",
      entity_ids: ["ent_xqc", "ent_mizkif"],
      occurred_at: "2026-12-17T12:00:00.000Z",
      dedupe_subject: "bucket",
      metrics: { messages: 4 },
      evidence: { clip_url: "https://clips.twitch.tv/example" },
    });
    expect(signal.pair_key).toBe("ent_mizkif|ent_xqc");
    const row = toDramaSignalInsert(signal);
    for (const key of Object.keys(row)) {
      expect(DRAMA_SIGNAL_COLUMNS).toContain(key);
    }
    expect(row).not.toHaveProperty("id");
    expect(row.metrics).toEqual({ messages: 4 });
  });

  it("rejects unknown platforms and signal types", () => {
    expect(() =>
      normalizeSignal({
        platform: "myspace",
        signal_type: "stream_online",
        occurred_at: "2026-12-17T12:00:00.000Z",
        dedupe_subject: "x",
      }),
    ).toThrow(/platform/);
  });

  it("registers later platforms without enabling them", () => {
    const registry = createV1Registry();
    expect(registry.get("twitch")?.enabled).toBe(true);
    expect(registry.get("kick")?.enabled).toBe(false);
    expect(registry.get("youtube")?.enabled).toBe(false);
    expect(registry.get("x")?.enabled).toBe(false);
    expect(registry.get("reddit")?.enabled).toBe(false);
    const kick = registry.get("kick");
    expect(kick).toBeInstanceOf(DisabledPlatformAdapter);
    expect(() => (kick as DisabledPlatformAdapter).start()).toThrow(/not enabled/);
  });
});
