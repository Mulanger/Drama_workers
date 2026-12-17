import type { NormalizedSignal } from "./schema.js";
import { buildDedupeKey, normalizeSignal, stableHash } from "./signals.js";

export const STREAM_POLL_INTERVAL_MS = 60_000;
export const CLIP_POLL_INTERVAL_MS = 5 * 60_000;
export const EVENTSUB_URL = "wss://eventsub.wss.twitch.tv/ws";

export const HELIX_ONLY_WARNING =
  "TWITCH_USER_ACCESS_TOKEN is unset. EventSub channel.chat.message is disabled; Helix stream and clip polling will continue.";

export function listenerMode(token: string | undefined | null): "eventsub" | "helix-only" {
  if (typeof token !== "string" || token.trim() === "") return "helix-only";
  return "eventsub";
}

export interface StreamSnapshot {
  user_id: string;
  user_login: string;
  stream_id: string;
  title: string;
  game_id: string;
  game_name: string;
  started_at: string;
}

export interface ClipSnapshot {
  id: string;
  url: string;
  broadcaster_id: string;
  title: string;
  view_count: number;
  created_at: string;
  thumbnail_url: string;
  duration: number;
  vod_offset: number | null;
}

export interface ChatMessage {
  message_id: string;
  broadcaster_id: string;
  broadcaster_login: string;
  text: string;
  occurred_at: string;
}

export interface ChatSettings {
  broadcaster_id: string;
  broadcaster_login: string;
  emote_mode: boolean;
  follower_mode: boolean;
  slow_mode: boolean;
  subscriber_mode: boolean;
  unique_chat_mode: boolean;
}

export interface AliasEntry {
  entityId: string;
  alias: string;
}

export interface AliasIndex {
  byLength: readonly AliasEntry[];
}

export function buildAliasIndex(entries: readonly AliasEntry[]): AliasIndex {
  const cleaned = entries
    .map((entry) => ({
      entityId: entry.entityId,
      alias: entry.alias.trim().toLowerCase(),
    }))
    .filter((entry) => entry.alias.length >= 2 && entry.entityId.length > 0);
  cleaned.sort((a, b) => b.alias.length - a.alias.length || a.alias.localeCompare(b.alias));
  return { byLength: cleaned };
}

function isWordChar(char: string | undefined): boolean {
  return Boolean(char && /[a-z0-9_]/i.test(char));
}

export function findMentions(
  text: string,
  index: AliasIndex,
  speakerEntityId: string | null,
): Map<string, number> {
  const lower = text.toLowerCase();
  const occupied = new Array<boolean>(lower.length).fill(false);
  const counts = new Map<string, number>();
  for (const entry of index.byLength) {
    let from = 0;
    while (from <= lower.length - entry.alias.length) {
      const at = lower.indexOf(entry.alias, from);
      if (at < 0) break;
      const end = at + entry.alias.length;
      const beforeOk = !isWordChar(lower[at - 1]);
      const afterOk = !isWordChar(lower[end]);
      let overlaps = false;
      for (let i = at; i < end; i += 1) {
        if (occupied[i]) overlaps = true;
      }
      if (beforeOk && afterOk && !overlaps && entry.entityId !== speakerEntityId) {
        for (let i = at; i < end; i += 1) occupied[i] = true;
        counts.set(entry.entityId, (counts.get(entry.entityId) ?? 0) + 1);
      }
      from = at + Math.max(1, entry.alias.length);
    }
  }
  return counts;
}

function broadcasterSignal(input: {
  signalType: NormalizedSignal["signal_type"];
  snapshot: { user_id: string; user_login: string };
  entityId: string | undefined;
  occurredAt: string;
  subject: string;
  metrics: Record<string, unknown>;
  evidence: Record<string, unknown>;
}): NormalizedSignal {
  return normalizeSignal({
    platform: "twitch",
    signal_type: input.signalType,
    channel_id: input.snapshot.user_id,
    channel_login: input.snapshot.user_login,
    entity_ids: input.entityId ? [input.entityId] : [],
    occurred_at: input.occurredAt,
    metrics: input.metrics,
    evidence: input.evidence,
    dedupe_key: buildDedupeKey({
      platform: "twitch",
      signalType: input.signalType,
      channelId: input.snapshot.user_id,
      subject: input.subject,
    }),
  });
}

export function diffStreamSnapshots(input: {
  previous: readonly StreamSnapshot[];
  current: readonly StreamSnapshot[];
  entityIdByUserId: ReadonlyMap<string, string>;
  occurredAt: string;
}): NormalizedSignal[] {
  const prev = new Map(input.previous.map((stream) => [stream.user_id, stream]));
  const next = new Map(input.current.map((stream) => [stream.user_id, stream]));
  const signals: NormalizedSignal[] = [];
  for (const stream of input.previous) {
    if (next.has(stream.user_id)) continue;
    signals.push(
      broadcasterSignal({
        signalType: "stream_offline",
        snapshot: stream,
        entityId: input.entityIdByUserId.get(stream.user_id),
        occurredAt: input.occurredAt,
        subject: stream.stream_id,
        metrics: {},
        evidence: { stream_id: stream.stream_id },
      }),
    );
  }
  for (const stream of input.current) {
    const entityId = input.entityIdByUserId.get(stream.user_id);
    const before = prev.get(stream.user_id);
    if (!before) {
      signals.push(
        broadcasterSignal({
          signalType: "stream_online",
          snapshot: stream,
          entityId,
          occurredAt: input.occurredAt,
          subject: stream.stream_id,
          metrics: {},
          evidence: {
            stream_id: stream.stream_id,
            stream_title: stream.title,
            started_at: stream.started_at,
          },
        }),
      );
      continue;
    }
    if (before.title !== stream.title) {
      signals.push(
        broadcasterSignal({
          signalType: "title_change",
          snapshot: stream,
          entityId,
          occurredAt: input.occurredAt,
          subject: `${stream.stream_id}:${stableHash(stream.title)}`,
          metrics: {},
          evidence: { stream_title: stream.title, previous_title: before.title },
        }),
      );
    }
    if (before.game_id !== stream.game_id) {
      signals.push(
        broadcasterSignal({
          signalType: "category_change",
          snapshot: stream,
          entityId,
          occurredAt: input.occurredAt,
          subject: `${stream.stream_id}:${stream.game_id}`,
          metrics: {},
          evidence: {
            category_id: stream.game_id,
            category_name: stream.game_name,
            previous_category_id: before.game_id,
          },
        }),
      );
    }
  }
  return signals;
}

export function classifyClips(input: {
  clips: readonly ClipSnapshot[];
  seenCreated: ReadonlySet<string>;
  seenFastRising: ReadonlySet<string>;
  entityIdByUserId: ReadonlyMap<string, string>;
  fastRisingViews: number;
  occurredAt: string;
}): { signals: NormalizedSignal[]; seenCreated: Set<string>; seenFastRising: Set<string> } {
  const seenCreated = new Set(input.seenCreated);
  const seenFastRising = new Set(input.seenFastRising);
  const signals: NormalizedSignal[] = [];
  for (const clip of input.clips) {
    const entityId = input.entityIdByUserId.get(clip.broadcaster_id);
    if (!seenCreated.has(clip.id)) {
      seenCreated.add(clip.id);
      signals.push(
        normalizeSignal({
          platform: "twitch",
          signal_type: "clip_created",
          channel_id: clip.broadcaster_id,
          entity_ids: entityId ? [entityId] : [],
          occurred_at: input.occurredAt,
          metrics: { view_count: clip.view_count, duration_sec: clip.duration },
          evidence: {
            clip_url: clip.url,
            clip_id: clip.id,
            stream_title: clip.title,
            vod_offset_sec: clip.vod_offset,
            thumbnail_url: clip.thumbnail_url,
          },
          dedupe_key: buildDedupeKey({
            platform: "twitch",
            signalType: "clip_created",
            channelId: clip.broadcaster_id,
            subject: clip.id,
          }),
        }),
      );
    }
    if (clip.view_count >= input.fastRisingViews && !seenFastRising.has(clip.id)) {
      seenFastRising.add(clip.id);
      signals.push(
        normalizeSignal({
          platform: "twitch",
          signal_type: "clip_fast_rising",
          channel_id: clip.broadcaster_id,
          entity_ids: entityId ? [entityId] : [],
          occurred_at: input.occurredAt,
          metrics: { view_count: clip.view_count },
          evidence: { clip_url: clip.url, clip_id: clip.id, stream_title: clip.title },
          dedupe_key: buildDedupeKey({
            platform: "twitch",
            signalType: "clip_fast_rising",
            channelId: clip.broadcaster_id,
            subject: clip.id,
          }),
        }),
      );
    }
  }
  return { signals, seenCreated, seenFastRising };
}

function sampleText(text: string): string {
  const trimmed = text.replace(/\s+/g, " ").trim();
  return trimmed.length > 80 ? `${trimmed.slice(0, 77)}...` : trimmed;
}

export function detectChatSignals(input: {
  messages: readonly ChatMessage[];
  aliasIndex: AliasIndex;
  entityIdByUserId: ReadonlyMap<string, string>;
  bucket: string;
  spikeMinMessages: number;
  burstMinMentions: number;
}): NormalizedSignal[] {
  const grouped = new Map<string, ChatMessage[]>();
  for (const message of input.messages) {
    const list = grouped.get(message.broadcaster_id) ?? [];
    list.push(message);
    grouped.set(message.broadcaster_id, list);
  }
  const signals: NormalizedSignal[] = [];
  const bursts: { speaker: string; mentioned: string; channelId: string; login: string }[] = [];
  for (const [channelId, messages] of grouped) {
    const login = messages[0]?.broadcaster_login ?? channelId;
    const entityId = input.entityIdByUserId.get(channelId) ?? null;
    const occurredAt = messages[messages.length - 1]?.occurred_at ?? new Date(0).toISOString();
    const samples = messages.slice(0, 3).map((message) => sampleText(message.text));
    signals.push(
      normalizeSignal({
        platform: "twitch",
        signal_type: "chat_message_sample",
        channel_id: channelId,
        channel_login: login,
        entity_ids: entityId ? [entityId] : [],
        occurred_at: occurredAt,
        metrics: { messages: messages.length },
        evidence: { sample_messages: samples },
        dedupe_key: buildDedupeKey({
          platform: "twitch",
          signalType: "chat_message_sample",
          channelId,
          subject: input.bucket,
        }),
      }),
    );
    if (messages.length >= input.spikeMinMessages) {
      signals.push(
        normalizeSignal({
          platform: "twitch",
          signal_type: "chat_spike",
          channel_id: channelId,
          channel_login: login,
          entity_ids: entityId ? [entityId] : [],
          occurred_at: occurredAt,
          metrics: { messages: messages.length },
          evidence: { sample_messages: samples },
          dedupe_key: buildDedupeKey({
            platform: "twitch",
            signalType: "chat_spike",
            channelId,
            subject: input.bucket,
          }),
        }),
      );
    }
    const mentionCounts = new Map<string, number>();
    for (const message of messages) {
      const found = findMentions(message.text, input.aliasIndex, entityId);
      for (const [mentioned, count] of found) {
        mentionCounts.set(mentioned, (mentionCounts.get(mentioned) ?? 0) + count);
      }
    }
    for (const [mentioned, count] of mentionCounts) {
      if (count < input.burstMinMentions || !entityId) continue;
      const ids = [entityId, mentioned];
      signals.push(
        normalizeSignal({
          platform: "twitch",
          signal_type: "rival_name_burst",
          channel_id: channelId,
          channel_login: login,
          entity_ids: ids,
          occurred_at: occurredAt,
          metrics: { mentions: count },
          evidence: { mentioned_entity_id: mentioned },
          dedupe_key: buildDedupeKey({
            platform: "twitch",
            signalType: "rival_name_burst",
            channelId,
            subject: `${mentioned}:${input.bucket}`,
          }),
        }),
      );
      bursts.push({ speaker: entityId, mentioned, channelId, login });
    }
  }
  const seenEcho = new Set<string>();
  for (const burst of bursts) {
    const reverse = bursts.find(
      (other) => other.speaker === burst.mentioned && other.mentioned === burst.speaker,
    );
    if (!reverse) continue;
    const key = burst.speaker < burst.mentioned
      ? `${burst.speaker}|${burst.mentioned}`
      : `${burst.mentioned}|${burst.speaker}`;
    if (seenEcho.has(key)) continue;
    seenEcho.add(key);
    signals.push(
      normalizeSignal({
        platform: "twitch",
        signal_type: "cross_channel_echo",
        channel_id: null,
        entity_ids: [burst.speaker, burst.mentioned],
        occurred_at: input.messages[input.messages.length - 1]?.occurred_at ?? new Date(0).toISOString(),
        metrics: {},
        evidence: {},
        dedupe_key: buildDedupeKey({
          platform: "twitch",
          signalType: "cross_channel_echo",
          channelId: null,
          subject: `${key}:${input.bucket}`,
        }),
      }),
    );
  }
  return signals;
}

function settingsFingerprint(settings: ChatSettings): string {
  return [
    settings.emote_mode,
    settings.follower_mode,
    settings.slow_mode,
    settings.subscriber_mode,
    settings.unique_chat_mode,
  ]
    .map((flag) => (flag ? "1" : "0"))
    .join("");
}

export function diffChatSettings(input: {
  previous: ChatSettings | undefined;
  current: ChatSettings;
  entityId: string | undefined;
  occurredAt: string;
}): NormalizedSignal[] {
  if (!input.previous) return [];
  const before = settingsFingerprint(input.previous);
  const after = settingsFingerprint(input.current);
  if (before === after) return [];
  return [
    normalizeSignal({
      platform: "twitch",
      signal_type: "chat_mode_change",
      channel_id: input.current.broadcaster_id,
      channel_login: input.current.broadcaster_login,
      entity_ids: input.entityId ? [input.entityId] : [],
      occurred_at: input.occurredAt,
      metrics: {
        emote_mode: input.current.emote_mode,
        follower_mode: input.current.follower_mode,
        slow_mode: input.current.slow_mode,
        subscriber_mode: input.current.subscriber_mode,
        unique_chat_mode: input.current.unique_chat_mode,
      },
      evidence: {},
      dedupe_key: buildDedupeKey({
        platform: "twitch",
        signalType: "chat_mode_change",
        channelId: input.current.broadcaster_id,
        subject: after,
      }),
    }),
  ];
}

export type EventSubFrame =
  | { type: "welcome"; sessionId: string; keepaliveTimeoutSeconds: number }
  | { type: "keepalive" }
  | { type: "reconnect"; url: string }
  | { type: "notification"; subscriptionType: string; event: Record<string, unknown> }
  | { type: "revocation"; subscriptionType: string }
  | { type: "ignore" };

export function parseEventSubMessage(raw: string): EventSubFrame {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { type: "ignore" };
  }
  if (!parsed || typeof parsed !== "object") return { type: "ignore" };
  const message = parsed as {
    metadata?: { message_type?: string; subscription_type?: string };
    payload?: { session?: { id?: string; keepalive_timeout_seconds?: number; reconnect_url?: string }; event?: Record<string, unknown> };
  };
  const messageType = message.metadata?.message_type;
  if (messageType === "session_welcome") {
    const sessionId = message.payload?.session?.id;
    if (!sessionId) return { type: "ignore" };
    return {
      type: "welcome",
      sessionId,
      keepaliveTimeoutSeconds: message.payload?.session?.keepalive_timeout_seconds ?? 10,
    };
  }
  if (messageType === "session_keepalive") return { type: "keepalive" };
  if (messageType === "session_reconnect") {
    const url = message.payload?.session?.reconnect_url;
    if (!url) return { type: "ignore" };
    return { type: "reconnect", url };
  }
  if (messageType === "revocation") {
    return { type: "revocation", subscriptionType: message.metadata?.subscription_type ?? "" };
  }
  if (messageType === "notification" && message.payload?.event) {
    return {
      type: "notification",
      subscriptionType: message.metadata?.subscription_type ?? "",
      event: message.payload.event,
    };
  }
  return { type: "ignore" };
}

export function chatMessageFromEvent(event: Record<string, unknown>): ChatMessage | null {
  const message = event.message;
  const text =
    message && typeof message === "object" && "text" in message
      ? String((message as { text?: unknown }).text ?? "")
      : "";
  const broadcasterId = typeof event.broadcaster_user_id === "string" ? event.broadcaster_user_id : "";
  const login = typeof event.broadcaster_user_login === "string" ? event.broadcaster_user_login : "";
  const messageId = typeof event.message_id === "string" ? event.message_id : "";
  if (!broadcasterId || !messageId) return null;
  return {
    message_id: messageId,
    broadcaster_id: broadcasterId,
    broadcaster_login: login,
    text,
    occurred_at: new Date().toISOString(),
  };
}
