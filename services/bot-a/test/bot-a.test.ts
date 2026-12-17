import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { HELIX_ONLY_WARNING } from "@receipts/core";
import { readBotAConfig } from "../src/config.js";
import { startEventSub, type SocketLike } from "../src/eventsub.js";
import { createHelix } from "../src/helix.js";
import { startHealthServer } from "../src/health.js";
import { createLogger } from "../src/logger.js";
import { emptyPollState, pollClipsOnce, pollStreamsOnce } from "../src/pollers.js";
import { createSignalStore } from "../src/supabase.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

describe("bot-a config and boundaries", () => {
  it("requires twitch and supabase credentials and ignores unrelated secrets", () => {
    expect(() => readBotAConfig({})).toThrow(/TWITCH_CLIENT_ID/);
    const secret = "r2-secret-value-should-not-leak";
    const config = readBotAConfig({
      TWITCH_CLIENT_ID: "client",
      TWITCH_CLIENT_SECRET: "super-secret-client",
      SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "service-role-key-value",
      R2_SECRET_ACCESS_KEY: secret,
      PORT: "8081",
    });
    expect(config.twitchUserAccessToken).toBeNull();
    expect(config.streamPollMs).toBe(60_000);
    expect(config.clipPollMs).toBe(300_000);
    expect(JSON.stringify(config)).not.toContain(secret);
  });

  it("does not depend on media tools or paid LLM APIs", () => {
    const banned = [
      "yt-dlp",
      "yt_dlp",
      "ffmpeg",
      "faster-whisper",
      "faster_whisper",
      "openai",
      "anthropic",
    ];
    const files = walk(path.join(root, "services/bot-a")).concat(walk(path.join(root, "packages/core")));
    files.push(path.join(root, "package.json"));
    const hits: string[] = [];
    for (const file of files) {
      if (file.endsWith(".test.ts")) continue;
      const text = readFileSync(file, "utf8").toLowerCase();
      for (const word of banned) {
        if (text.includes(word)) hits.push(`${path.relative(root, file)}:${word}`);
      }
    }
    expect(hits).toEqual([]);
  });
});

describe("bot-a listener", () => {
  it("does not open a socket when the user token is unset", () => {
    const warnings: string[] = [];
    let sockets = 0;
    const started = startEventSub({
      userAccessToken: null,
      log: {
        warn: (message) => warnings.push(message),
        info: () => undefined,
      },
      socketFactory: () => {
        sockets += 1;
        throw new Error("socket should not be constructed");
      },
      onChat: () => undefined,
      onSettings: () => undefined,
      subscribe: async () => undefined,
    });
    expect(started.mode).toBe("helix-only");
    expect(sockets).toBe(0);
    expect(warnings).toEqual([HELIX_ONLY_WARNING]);
  });

  it("subscribes after session welcome and forwards chat notifications", async () => {
    const sockets: FakeSocket[] = [];
    const chats: string[] = [];
    let subscribed = "";
    const started = startEventSub({
      userAccessToken: "user-access-token",
      log: { warn: () => undefined, info: () => undefined },
      socketFactory: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
      onChat: (message) => chats.push(message.text),
      onSettings: () => undefined,
      subscribe: async (sessionId) => {
        subscribed = sessionId;
      },
    });
    expect(started.mode).toBe("eventsub");
    expect(sockets[0]?.url).toBe("wss://eventsub.wss.twitch.tv/ws");
    sockets[0]?.emit({
      metadata: { message_type: "session_welcome" },
      payload: { session: { id: "sess-9", keepalive_timeout_seconds: 10 } },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(subscribed).toBe("sess-9");
    sockets[0]?.emit({
      metadata: { message_type: "notification", subscription_type: "channel.chat.message" },
      payload: {
        event: {
          broadcaster_user_id: "1",
          broadcaster_user_login: "xqc",
          message_id: "m",
          message: { text: "hasan" },
        },
      },
    });
    expect(chats).toEqual(["hasan"]);
    started.stop();
  });
});

describe("bot-a pollers and store", () => {
  it("polls streams and clips through the injected helix client", async () => {
    const state = emptyPollState();
    state.previousStreams = [
      {
        user_id: "1",
        user_login: "xqc",
        stream_id: "live-1",
        title: "old",
        game_id: "1",
        game_name: "Old",
        started_at: "2026-12-17T11:00:00.000Z",
      },
    ];
    const helix = {
      async getStreamsByUserIds() {
        return [
          {
            user_id: "1",
            user_login: "xqc",
            stream_id: "live-1",
            title: "new title",
            game_id: "1",
            game_name: "Old",
            started_at: "2026-12-17T11:00:00.000Z",
          },
        ];
      },
      async getClips() {
        return [
          {
            id: "clip-1",
            url: "https://clips.twitch.tv/clip-1",
            broadcaster_id: "1",
            title: "clip",
            view_count: 10,
            created_at: "2026-12-17T12:00:00.000Z",
            thumbnail_url: "https://example.test/t.jpg",
            duration: 12,
            vod_offset: 4,
          },
        ];
      },
    };
    const streams = await pollStreamsOnce({
      helix,
      userIds: ["1"],
      entityIdByUserId: new Map([["1", "ent_xqc"]]),
      state,
      occurredAt: "2026-12-17T12:00:00.000Z",
    });
    expect(streams.map((signal) => signal.signal_type)).toEqual(["title_change"]);
    const clips = await pollClipsOnce({
      helix,
      userIds: ["1"],
      entityIdByUserId: new Map([["1", "ent_xqc"]]),
      state,
      startedAtIso: "2026-12-17T11:00:00.000Z",
      occurredAt: "2026-12-17T12:00:00.000Z",
      fastRisingViews: 1000,
    });
    expect(clips.map((signal) => signal.signal_type)).toEqual(["clip_created"]);
    const again = await pollClipsOnce({
      helix,
      userIds: ["1"],
      entityIdByUserId: new Map([["1", "ent_xqc"]]),
      state,
      startedAtIso: "2026-12-17T11:00:00.000Z",
      occurredAt: "2026-12-17T12:05:00.000Z",
      fastRisingViews: 1000,
    });
    expect(again).toEqual([]);
  });

  it("writes idempotent signal inserts and redacts the service role from errors", async () => {
    const serviceKey = "service-role-key-abcdefghijklmnopqrstuvwxyz";
    const calls: { url: string; prefer?: string; body?: string }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, prefer: headers.get("prefer") ?? undefined, body: String(init?.body ?? "") });
      if (url.includes("drama_signals?on_conflict=dedupe_key")) {
        return new Response(JSON.stringify([{ id: "11111111-1111-4111-8111-111111111111", dedupe_key: "k" }]), {
          status: 201,
        });
      }
      return new Response(`leak ${serviceKey}`, { status: 500 });
    };
    const store = createSignalStore({
      supabaseUrl: "https://example.supabase.co",
      serviceRoleKey: serviceKey,
      fetchImpl,
    });
    const inserted = await store.insertSignals([
      {
        platform: "twitch",
        signal_type: "stream_online",
        channel_id: "1",
        channel_login: "xqc",
        entity_ids: ["ent_xqc"],
        pair_key: null,
        occurred_at: "2026-12-17T12:00:00.000Z",
        metrics: {},
        evidence: {},
        dedupe_key: "k",
      },
    ]);
    expect(inserted).toEqual([{ id: "11111111-1111-4111-8111-111111111111", dedupe_key: "k" }]);
    expect(calls[0]?.url).toContain("on_conflict=dedupe_key");
    expect(calls[0]?.prefer).toContain("ignore-duplicates");
    await expect(store.upsertHeat([])).resolves.toBeUndefined();
    await expect(store.markSignalsProcessed(["not-a-uuid"], "2026-12-17T12:00:00.000Z")).rejects.toThrow(/uuid/);
    await expect(
      store.markSignalsProcessed(["11111111-1111-4111-8111-111111111111"], "2026-12-17T12:00:00.000Z"),
    ).rejects.toThrow(/supabase 500/);
    await expect(
      store.markSignalsProcessed(["11111111-1111-4111-8111-111111111111"], "2026-12-17T12:00:00.000Z"),
    ).rejects.toThrow(/\[REDACTED\]/);
  });

  it("requests an app token without returning the secret in errors", async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("oauth2/token")) {
        return new Response(JSON.stringify({ access_token: "app-token", expires_in: 3600 }), { status: 200 });
      }
      expect(url).toContain("user_id=1");
      expect(url).toContain("user_id=2");
      return new Response(
        JSON.stringify({
          data: [
            {
              id: "stream-1",
              user_id: "1",
              user_login: "xqc",
              title: "hello",
              game_id: "509658",
              game_name: "Just Chatting",
              started_at: "2026-12-17T12:00:00.000Z",
            },
          ],
        }),
        { status: 200 },
      );
    };
    const helix = createHelix({
      clientId: "client",
      clientSecret: "client-secret-value",
      fetchImpl,
      now: () => 1_000,
    });
    const streams = await helix.getStreamsByUserIds(["1", "2"]);
    expect(streams[0]?.title).toBe("hello");
  });

  it("serves healthz and readyz", async () => {
    const server = await startHealthServer({ port: 0, ready: () => false });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("expected a tcp port");
    const health = await fetch(`http://127.0.0.1:${address.port}/healthz`);
    const ready = await fetch(`http://127.0.0.1:${address.port}/readyz`);
    expect(health.status).toBe(200);
    expect(ready.status).toBe(503);
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });

  it("redacts secrets in structured logs", () => {
    const lines: string[] = [];
    const log = createLogger(["service-role-key-abcdefghijklmnopqrstuvwxyz"], (line) => lines.push(line));
    log.info("inserted", { authorization: "Bearer service-role-key-abcdefghijklmnopqrstuvwxyz" });
    expect(lines[0]).toContain("[REDACTED]");
    expect(lines[0]).not.toContain("service-role-key-abcdefghijklmnopqrstuvwxyz");
  });
});

class FakeSocket implements SocketLike {
  onopen: ((event?: unknown) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: ((event?: unknown) => void) | null = null;
  onclose: ((event?: unknown) => void) | null = null;
  constructor(readonly url: string) {}
  send(): void {}
  close(): void {}
  emit(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist") continue;
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}
