import type { ClipSnapshot, StreamSnapshot } from "@receipts/core";

export interface HelixApi {
  getStreamsByUserIds(userIds: string[]): Promise<StreamSnapshot[]>;
  getClips(broadcasterId: string, startedAtIso: string): Promise<ClipSnapshot[]>;
}

interface TokenCache {
  token: string;
  expiresAtMs: number;
}

export function createHelix(opts: {
  clientId: string;
  clientSecret: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}): HelixApi {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.now ?? Date.now;
  let cache: TokenCache | null = null;

  async function appToken(): Promise<string> {
    if (cache && cache.expiresAtMs > now() + 60_000) return cache.token;
    const body = new URLSearchParams({
      client_id: opts.clientId,
      client_secret: opts.clientSecret,
      grant_type: "client_credentials",
    });
    const response = await fetchImpl("https://id.twitch.tv/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    });
    if (!response.ok) {
      throw new Error(`twitch token request failed with status ${response.status}`);
    }
    const payload = (await response.json()) as { access_token?: string; expires_in?: number };
    if (!payload.access_token) throw new Error("twitch token response did not include access_token");
    cache = {
      token: payload.access_token,
      expiresAtMs: now() + (payload.expires_in ?? 3600) * 1000,
    };
    return cache.token;
  }

  async function helixGet(path: string): Promise<{ data?: unknown[]; pagination?: { cursor?: string } }> {
    const token = await appToken();
    const response = await fetchImpl(`https://api.twitch.tv/helix/${path}`, {
      headers: {
        "client-id": opts.clientId,
        authorization: `Bearer ${token}`,
      },
    });
    if (!response.ok) {
      throw new Error(`twitch helix ${path.split("?")[0]} failed with status ${response.status}`);
    }
    return (await response.json()) as { data?: unknown[]; pagination?: { cursor?: string } };
  }

  return {
    async getStreamsByUserIds(userIds) {
      const streams: StreamSnapshot[] = [];
      for (let offset = 0; offset < userIds.length; offset += 100) {
        const chunk = userIds.slice(offset, offset + 100);
        const query = chunk.map((id) => `user_id=${encodeURIComponent(id)}`).join("&");
        const payload = await helixGet(`streams?${query}`);
        for (const row of payload.data ?? []) {
          const mapped = mapStream(row);
          if (mapped) streams.push(mapped);
        }
      }
      return streams;
    },
    async getClips(broadcasterId, startedAtIso) {
      const clips: ClipSnapshot[] = [];
      let cursor = "";
      for (let page = 0; page < 5; page += 1) {
        const query = new URLSearchParams({
          broadcaster_id: broadcasterId,
          started_at: startedAtIso,
          first: "100",
        });
        if (cursor) query.set("after", cursor);
        const payload = await helixGet(`clips?${query.toString()}`);
        for (const row of payload.data ?? []) {
          const mapped = mapClip(row);
          if (mapped) clips.push(mapped);
        }
        cursor = payload.pagination?.cursor ?? "";
        if (!cursor || (payload.data ?? []).length === 0) break;
      }
      return clips;
    },
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function mapStream(value: unknown): StreamSnapshot | null {
  const row = asRecord(value);
  if (!row || typeof row.id !== "string" || typeof row.user_id !== "string") return null;
  return {
    stream_id: row.id,
    user_id: row.user_id,
    user_login: typeof row.user_login === "string" ? row.user_login : row.user_id,
    title: typeof row.title === "string" ? row.title : "",
    game_id: typeof row.game_id === "string" ? row.game_id : "",
    game_name: typeof row.game_name === "string" ? row.game_name : "",
    started_at: typeof row.started_at === "string" ? row.started_at : "",
  };
}

function mapClip(value: unknown): ClipSnapshot | null {
  const row = asRecord(value);
  if (!row || typeof row.id !== "string" || typeof row.broadcaster_id !== "string") return null;
  return {
    id: row.id,
    url: typeof row.url === "string" ? row.url : "",
    broadcaster_id: row.broadcaster_id,
    title: typeof row.title === "string" ? row.title : "",
    view_count: typeof row.view_count === "number" ? row.view_count : 0,
    created_at: typeof row.created_at === "string" ? row.created_at : "",
    thumbnail_url: typeof row.thumbnail_url === "string" ? row.thumbnail_url : "",
    duration: typeof row.duration === "number" ? row.duration : 0,
    vod_offset: typeof row.vod_offset === "number" ? row.vod_offset : null,
  };
}
