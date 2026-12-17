import { CLIP_POLL_INTERVAL_MS, STREAM_POLL_INTERVAL_MS } from "@receipts/core";

export interface BotAConfig {
  twitchClientId: string;
  twitchClientSecret: string;
  twitchUserAccessToken: string | null;
  supabaseUrl: string;
  supabaseServiceRoleKey: string;
  port: number;
  streamPollMs: number;
  clipPollMs: number;
  seedPath: string;
  fastRisingViews: number;
  spikeMinMessages: number;
  burstMinMentions: number;
}

const REQUIRED = [
  "TWITCH_CLIENT_ID",
  "TWITCH_CLIENT_SECRET",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
] as const;

export function readBotAConfig(env: Record<string, string | undefined>): BotAConfig {
  const missing = REQUIRED.filter((key) => !env[key]?.trim());
  if (missing.length > 0) {
    throw new Error(`Bot A missing required environment variables: ${missing.join(", ")}`);
  }
  return {
    twitchClientId: env.TWITCH_CLIENT_ID!.trim(),
    twitchClientSecret: env.TWITCH_CLIENT_SECRET!.trim(),
    twitchUserAccessToken: env.TWITCH_USER_ACCESS_TOKEN?.trim() || null,
    supabaseUrl: env.SUPABASE_URL!.trim().replace(/\/$/, ""),
    supabaseServiceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY!.trim(),
    port: positiveInt(env.PORT, 8081),
    streamPollMs: positiveInt(env.STREAM_POLL_MS, STREAM_POLL_INTERVAL_MS),
    clipPollMs: positiveInt(env.CLIP_POLL_MS, CLIP_POLL_INTERVAL_MS),
    seedPath: env.SEED_PATH?.trim() || "supabase/seed/entities-seed.json",
    fastRisingViews: positiveInt(env.FAST_RISING_VIEWS, 1000),
    spikeMinMessages: positiveInt(env.SPIKE_MIN_MESSAGES, 40),
    burstMinMentions: positiveInt(env.BURST_MIN_MENTIONS, 5),
  };
}

function positiveInt(value: string | undefined, fallback: number): number {
  if (!value?.trim()) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`expected a positive integer, received ${value}`);
  }
  return parsed;
}
