import { describe, expect, it } from "vitest";
import {
  CLIP_POLL_INTERVAL_MS,
  EVENTSUB_URL,
  HELIX_ONLY_WARNING,
  STREAM_POLL_INTERVAL_MS,
  buildAliasIndex,
  chatMessageFromEvent,
  classifyClips,
  detectChatSignals,
  diffChatSettings,
  diffStreamSnapshots,
  findMentions,
  listenerMode,
  parseEventSubMessage,
} from "../src/index.js";

describe("twitch normalization", () => {
  it("polls streams every 60 seconds and clips every 5 minutes", () => {
    expect(STREAM_POLL_INTERVAL_MS).toBe(60_000);
    expect(CLIP_POLL_INTERVAL_MS).toBe(300_000);
    expect(EVENTSUB_URL).toBe("wss://eventsub.wss.twitch.tv/ws");
  });

  it("falls back to helix-only without putting a token in the warning", () => {
    expect(listenerMode(undefined)).toBe("helix-only");
    expect(listenerMode("   ")).toBe("helix-only");
    expect(listenerMode("user-token")).toBe("eventsub");
    expect(HELIX_ONLY_WARNING).not.toMatch(/user-token|secret|bearer/i);
    expect(HELIX_ONLY_WARNING).toMatch(/Helix/);
  });

  it("emits online, offline, title, and category signals with stable keys", () => {
    const previous = [
      {
        user_id: "1",
        user_login: "xqc",
        stream_id: "stream-a",
        title: "Just chatting",
        game_id: "509658",
        game_name: "Just Chatting",
        started_at: "2026-12-17T11:00:00.000Z",
      },
      {
        user_id: "2",
        user_login: "hasanabi",
        stream_id: "stream-b",
        title: "News",
        game_id: "509658",
        game_name: "Just Chatting",
        started_at: "2026-12-17T11:00:00.000Z",
      },
    ];
    const current = [
      {
        ...previous[0]!,
        title: "Responding to Hasan",
        game_id: "123",
        game_name: "Talk Shows",
      },
    ];
    const entities = new Map([
      ["1", "ent_xqc"],
      ["2", "ent_hasanabi"],
    ]);
    const first = diffStreamSnapshots({
      previous,
      current,
      entityIdByUserId: entities,
      occurredAt: "2026-12-17T12:00:00.000Z",
    });
    const types = first.map((signal) => signal.signal_type).sort();
    expect(types).toEqual(["category_change", "stream_offline", "title_change"]);
    const replay = diffStreamSnapshots({
      previous,
      current,
      entityIdByUserId: entities,
      occurredAt: "2026-12-17T12:00:01.000Z",
    });
    expect(replay.map((signal) => signal.dedupe_key).sort()).toEqual(
      first.map((signal) => signal.dedupe_key).sort(),
    );
    const offline = first.find((signal) => signal.signal_type === "stream_offline");
    expect(offline?.entity_ids).toEqual(["ent_hasanabi"]);
    expect(offline?.dedupe_key).toBe("twitch:stream_offline:2:stream-b");
  });

  it("emits a new clip once and a fast-rising clip once", () => {
    const clip = {
      id: "ClipOne",
      url: "https://clips.twitch.tv/ClipOne",
      broadcaster_id: "1",
      title: "the receipt",
      view_count: 1500,
      created_at: "2026-12-17T12:00:00.000Z",
      thumbnail_url: "https://example.test/thumb.jpg",
      duration: 30,
      vod_offset: 120,
    };
    const first = classifyClips({
      clips: [clip],
      seenCreated: new Set(),
      seenFastRising: new Set(),
      entityIdByUserId: new Map([["1", "ent_xqc"]]),
      fastRisingViews: 1000,
      occurredAt: "2026-12-17T12:05:00.000Z",
    });
    expect(first.signals.map((signal) => signal.signal_type).sort()).toEqual([
      "clip_created",
      "clip_fast_rising",
    ]);
    const second = classifyClips({
      clips: [clip],
      seenCreated: first.seenCreated,
      seenFastRising: first.seenFastRising,
      entityIdByUserId: new Map([["1", "ent_xqc"]]),
      fastRisingViews: 1000,
      occurredAt: "2026-12-17T12:10:00.000Z",
    });
    expect(second.signals).toHaveLength(0);
    const created = first.signals.find((signal) => signal.signal_type === "clip_created");
    expect(created?.dedupe_key).toBe("twitch:clip_created:1:clipone");
    expect(created?.evidence.vod_offset_sec).toBe(120);
  });

  it("matches rival aliases without matching inside longer names", () => {
    const index = buildAliasIndex([
      { entityId: "ent_hasanabi", alias: "hasanabi" },
      { entityId: "ent_hasanabi", alias: "hasan" },
      { entityId: "ent_hasanabi", alias: "hasan piker" },
      { entityId: "ent_xqc", alias: "xqc" },
    ]);
    const self = findMentions("hasanabi said hasan piker", index, "ent_hasanabi");
    expect(self.size).toBe(0);
    const hits = findMentions("xQc is not hasanabi today", index, "ent_mizkif");
    expect(hits.get("ent_xqc")).toBe(1);
    expect(hits.get("ent_hasanabi")).toBe(1);
  });

  it("turns a chat bucket into sample, spike, burst, and echo signals", () => {
    const index = buildAliasIndex([
      { entityId: "ent_hasanabi", alias: "hasan" },
      { entityId: "ent_xqc", alias: "xqc" },
    ]);
    const messages = [
      ...Array.from({ length: 3 }, (_, indexNumber) => ({
        message_id: `a-${indexNumber}`,
        broadcaster_id: "1",
        broadcaster_login: "xQc",
        text: "hasan hasan hasan",
        occurred_at: "2026-12-17T12:00:00.000Z",
      })),
      {
        message_id: "b-1",
        broadcaster_id: "2",
        broadcaster_login: "hasanabi",
        text: "xqc",
        occurred_at: "2026-12-17T12:00:10.000Z",
      },
    ];
    const signals = detectChatSignals({
      messages,
      aliasIndex: index,
      entityIdByUserId: new Map([
        ["1", "ent_xqc"],
        ["2", "ent_hasanabi"],
      ]),
      bucket: "2026-12-17T12:00",
      spikeMinMessages: 3,
      burstMinMentions: 1,
    });
    const types = signals.map((signal) => signal.signal_type).sort();
    expect(types).toEqual([
      "chat_message_sample",
      "chat_message_sample",
      "chat_spike",
      "cross_channel_echo",
      "rival_name_burst",
      "rival_name_burst",
    ]);
    const burst = signals.find((signal) => signal.signal_type === "rival_name_burst" && signal.channel_id === "1");
    expect(burst?.pair_key).toBe("ent_hasanabi|ent_xqc");
    expect(burst?.dedupe_key).toBe("twitch:rival_name_burst:1:ent_hasanabi:2026-12-17t12:00");
    const echo = signals.find((signal) => signal.signal_type === "cross_channel_echo");
    expect(echo?.pair_key).toBe("ent_hasanabi|ent_xqc");
    const replay = detectChatSignals({
      messages,
      aliasIndex: index,
      entityIdByUserId: new Map([
        ["1", "ent_xqc"],
        ["2", "ent_hasanabi"],
      ]),
      bucket: "2026-12-17T12:00",
      spikeMinMessages: 3,
      burstMinMentions: 1,
    });
    expect(replay.map((signal) => signal.dedupe_key).sort()).toEqual(
      signals.map((signal) => signal.dedupe_key).sort(),
    );
  });

  it("emits chat mode changes once per fingerprint", () => {
    const base = {
      broadcaster_id: "1",
      broadcaster_login: "xqc",
      emote_mode: false,
      follower_mode: false,
      slow_mode: false,
      subscriber_mode: false,
      unique_chat_mode: false,
    };
    const changed = diffChatSettings({
      previous: base,
      current: { ...base, subscriber_mode: true },
      entityId: "ent_xqc",
      occurredAt: "2026-12-17T12:00:00.000Z",
    });
    expect(changed).toHaveLength(1);
    expect(changed[0]?.signal_type).toBe("chat_mode_change");
    const same = diffChatSettings({
      previous: { ...base, subscriber_mode: true },
      current: { ...base, subscriber_mode: true },
      entityId: "ent_xqc",
      occurredAt: "2026-12-17T12:05:00.000Z",
    });
    expect(same).toHaveLength(0);
  });

  it("parses EventSub welcome, reconnect, and chat notifications", () => {
    const welcome = parseEventSubMessage(
      JSON.stringify({
        metadata: { message_type: "session_welcome" },
        payload: { session: { id: "sess-1", keepalive_timeout_seconds: 30 } },
      }),
    );
    expect(welcome).toEqual({ type: "welcome", sessionId: "sess-1", keepaliveTimeoutSeconds: 30 });
    const reconnect = parseEventSubMessage(
      JSON.stringify({
        metadata: { message_type: "session_reconnect" },
        payload: { session: { reconnect_url: "wss://eventsub.wss.twitch.tv/ws?session=next" } },
      }),
    );
    expect(reconnect).toMatchObject({ type: "reconnect" });
    const note = parseEventSubMessage(
      JSON.stringify({
        metadata: { message_type: "notification", subscription_type: "channel.chat.message" },
        payload: {
          event: {
            broadcaster_user_id: "1",
            broadcaster_user_login: "xqc",
            message_id: "m-1",
            message: { text: "hello hasan" },
          },
        },
      }),
    );
    expect(note.type).toBe("notification");
    if (note.type !== "notification") return;
    const chat = chatMessageFromEvent(note.event);
    expect(chat?.text).toBe("hello hasan");
    expect(chat?.broadcaster_id).toBe("1");
    expect(parseEventSubMessage("not-json")).toEqual({ type: "ignore" });
  });
});
