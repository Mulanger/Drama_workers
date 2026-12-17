import { readFileSync } from "node:fs";
import {
  assertSeedShape,
  aliasEntries,
  buildAliasIndex,
  defaultHeatConfig,
  detectChatSignals,
  diffChatSettings,
  mergeByDedupeKey,
  projectState,
  ringAssignments,
  rivalsFromSeed,
  runHeatCycle,
  userIdIndex,
  type ChatMessage,
  type ChatSettings,
  type HeatCycleState,
  type NormalizedSignal,
  type SeedFile,
} from "@receipts/core";
import { readBotAConfig } from "./config.js";
import { createHelix } from "./helix.js";
import { createLogger } from "./logger.js";
import { emptyPollState, pollClipsOnce, pollStreamsOnce, type PollState } from "./pollers.js";
import { createSignalStore, type SignalStore } from "./supabase.js";
import { createChatSubscriptions, startEventSub } from "./eventsub.js";
import { startHealthServer } from "./health.js";

export interface RunningBot {
  stop: () => Promise<void>;
}

export async function startBotA(env: Record<string, string | undefined> = process.env): Promise<RunningBot> {
  const config = readBotAConfig(env);
  const log = createLogger([config.twitchClientSecret, config.supabaseServiceRoleKey, config.twitchUserAccessToken ?? ""]);
  const seed = JSON.parse(readFileSync(config.seedPath, "utf8")) as SeedFile;
  assertSeedShape(seed);
  const entityIdByUserId = userIdIndex(seed.entities);
  const aliasIndex = buildAliasIndex(aliasEntries(seed.entities));
  const rivalsOf = rivalsFromSeed(seed.entities);
  const heatConfig = defaultHeatConfig();
  const restored = projectState({
    assignments: ringAssignments(seed.entities),
    signals: [],
    heats: [],
    now: new Date(),
    config: heatConfig,
  });
  let cycle: HeatCycleState = {
    tracker: restored.tracker,
    weights: restored.weights,
    recent: [],
  };
  const pollState: PollState = emptyPollState();
  const seenKeys = new Set<string>();
  const chatBuffer: ChatMessage[] = [];
  const settings = new Map<string, ChatSettings>();
  const store = createSignalStore({
    supabaseUrl: config.supabaseUrl,
    serviceRoleKey: config.supabaseServiceRoleKey,
  });
  const helix = createHelix({ clientId: config.twitchClientId, clientSecret: config.twitchClientSecret });
  const userIds = [...entityIdByUserId.keys()];
  let ready = false;

  async function ingest(signals: NormalizedSignal[], now: Date): Promise<void> {
    const { fresh } = mergeByDedupeKey([...seenKeys], signals);
    for (const signal of fresh) seenKeys.add(signal.dedupe_key);
    const inserted = await store.insertSignals(fresh);
    const idByKey = new Map(inserted.map((row) => [row.dedupe_key, row.id]));
    const withIds = fresh.map((signal) => {
      const id = idByKey.get(signal.dedupe_key);
      return id ? { ...signal, id } : signal;
    });
    const result = runHeatCycle(cycle, withIds, now, heatConfig, rivalsOf);
    cycle = result.state;
    await store.upsertHeat(result.scores);
    await store.markSignalsProcessed(
      withIds.flatMap((signal) => (signal.id ? [signal.id] : [])),
      now.toISOString(),
    );
  }

  const eventsub = startEventSub({
    userAccessToken: config.twitchUserAccessToken,
    log,
    socketFactory: (url) => new WebSocket(url) as unknown as import("./eventsub.js").SocketLike,
    onChat: (message) => chatBuffer.push(message),
    onSettings: (event) => {
      const current = settingsFromEvent(event);
      if (!current) return;
      const signals = diffChatSettings({
        previous: settings.get(current.broadcaster_id),
        current,
        entityId: entityIdByUserId.get(current.broadcaster_id),
        occurredAt: new Date().toISOString(),
      });
      settings.set(current.broadcaster_id, current);
      if (signals.length > 0) void ingest(signals, new Date()).catch((error: unknown) => log.error("settings ingest failed", { error: errorText(error) }));
    },
    subscribe: async (sessionId) => {
      if (!config.twitchUserAccessToken) return;
      const moderatorUserId = await tokenUserId(config.twitchUserAccessToken);
      await createChatSubscriptions({
        fetchImpl: fetch,
        clientId: config.twitchClientId,
        userAccessToken: config.twitchUserAccessToken,
        sessionId,
        broadcasterIds: userIds,
        moderatorUserId,
      });
    },
  });

  const streamTimer = setInterval(() => {
    void pollStreamsOnce({
      helix,
      userIds,
      entityIdByUserId,
      state: pollState,
      occurredAt: new Date().toISOString(),
    })
      .then((signals) => ingest(signals, new Date()))
      .catch((error: unknown) => log.error("stream poll failed", { error: errorText(error) }));
  }, config.streamPollMs);

  const clipTimer = setInterval(() => {
    const now = new Date();
    const started = new Date(now.getTime() - config.clipPollMs).toISOString();
    void pollClipsOnce({
      helix,
      userIds,
      entityIdByUserId,
      state: pollState,
      startedAtIso: started,
      occurredAt: now.toISOString(),
      fastRisingViews: config.fastRisingViews,
    })
      .then((signals) => ingest(signals, now))
      .catch((error: unknown) => log.error("clip poll failed", { error: errorText(error) }));
  }, config.clipPollMs);

  const chatTimer = setInterval(() => {
    if (chatBuffer.length === 0) return;
    const batch = chatBuffer.splice(0, chatBuffer.length);
    const bucket = new Date().toISOString().slice(0, 16);
    const signals = detectChatSignals({
      messages: batch,
      aliasIndex,
      entityIdByUserId,
      bucket,
      spikeMinMessages: config.spikeMinMessages,
      burstMinMentions: config.burstMinMentions,
    });
    void ingest(signals, new Date()).catch((error: unknown) => log.error("chat ingest failed", { error: errorText(error) }));
  }, 60_000);

  const server = await startHealthServer({ port: config.port, ready: () => ready });
  ready = true;
  log.info("bot-a listening", { mode: eventsub.mode, port: config.port, channels: userIds.length });

  return {
    async stop() {
      clearInterval(streamTimer);
      clearInterval(clipTimer);
      clearInterval(chatTimer);
      eventsub.stop();
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    },
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "unknown_error";
}

function settingsFromEvent(event: Record<string, unknown>): ChatSettings | null {
  const broadcasterId = event.broadcaster_user_id;
  if (typeof broadcasterId !== "string") return null;
  return {
    broadcaster_id: broadcasterId,
    broadcaster_login: typeof event.broadcaster_user_login === "string" ? event.broadcaster_user_login : broadcasterId,
    emote_mode: Boolean(event.emote_mode),
    follower_mode: Boolean(event.follower_mode),
    slow_mode: Boolean(event.slow_mode),
    subscriber_mode: Boolean(event.subscriber_mode),
    unique_chat_mode: Boolean(event.unique_chat_mode),
  };
}

async function tokenUserId(token: string): Promise<string> {
  const response = await fetch("https://id.twitch.tv/oauth2/validate", {
    headers: { authorization: `OAuth ${token}` },
  });
  if (!response.ok) throw new Error(`twitch token validate failed with status ${response.status}`);
  const body = (await response.json()) as { user_id?: string };
  if (!body.user_id) throw new Error("twitch token validate did not include user_id");
  return body.user_id;
}

export type { SignalStore };
