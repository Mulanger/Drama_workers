/**
 * Column lists and insert shapes for the worker tables in
 * supabase/migrations/002_workers_tables.sql, plus the live site tables
 * those workers reference. Keep these in lockstep with that migration.
 */

export const PLATFORMS = ["twitch", "kick", "youtube", "x", "reddit"] as const;
export type Platform = (typeof PLATFORMS)[number];

export const MEDIA_PLATFORMS = ["twitch", "kick", "youtube"] as const;
export type MediaPlatform = (typeof MEDIA_PLATFORMS)[number];

export const SIGNAL_TYPES = [
  "chat_message_sample",
  "chat_spike",
  "rival_name_burst",
  "title_change",
  "category_change",
  "stream_online",
  "stream_offline",
  "clip_created",
  "clip_fast_rising",
  "chat_mode_change",
  "cross_channel_echo",
] as const;
export type SignalType = (typeof SIGNAL_TYPES)[number];

export const JOB_TYPES = ["fetch_and_transcribe", "render"] as const;
export type JobType = (typeof JOB_TYPES)[number];

export const JOB_STATUSES = [
  "queued",
  "dispatched",
  "running",
  "succeeded",
  "failed",
  "escalated",
  "cancelled",
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const HEAT_FEEDBACK = ["looks_real", "false_alarm"] as const;
export type HeatFeedback = (typeof HEAT_FEEDBACK)[number];

export const TINTS = [
  "clay",
  "periwinkle",
  "sage",
  "lilac",
  "sand",
  "mint",
  "stone",
  "fog",
  "ash",
] as const;
export type Tint = (typeof TINTS)[number];

export const REVALIDATE_TABLES = [
  "drama_pills",
  "timeline_events",
  "clips",
  "articles",
] as const;
export type RevalidateTable = (typeof REVALIDATE_TABLES)[number];

export const DRAMA_SIGNAL_COLUMNS = [
  "id",
  "platform",
  "signal_type",
  "channel_id",
  "channel_login",
  "entity_ids",
  "pair_key",
  "occurred_at",
  "metrics",
  "evidence",
  "dedupe_key",
  "processed_at",
  "created_at",
] as const;

export const HEAT_SCORE_COLUMNS = [
  "id",
  "pair_key",
  "entity_a_id",
  "entity_b_id",
  "window_start",
  "window_end",
  "score",
  "base_score",
  "multiplier",
  "components",
  "signal_ids",
  "triggered",
  "triggered_at",
  "feedback",
  "feedback_at",
  "pill_id",
  "created_at",
  "updated_at",
] as const;

export const MEDIA_JOB_COLUMNS = [
  "id",
  "job_type",
  "status",
  "platform",
  "source",
  "window_start_sec",
  "window_end_sec",
  "edl",
  "payload",
  "result",
  "files",
  "attempts",
  "max_attempts",
  "last_error",
  "parent_job_id",
  "signal_id",
  "heat_score_id",
  "pill_id",
  "clip_id",
  "entity_ids",
  "upload_expires_at",
  "dispatched_at",
  "started_at",
  "finished_at",
  "created_at",
  "updated_at",
] as const;

export const ENTITY_COLUMNS = [
  "id",
  "display_name",
  "aliases",
  "twitch_handles",
  "kick_handles",
  "yt_channel_ids",
  "x_handles",
  "cutout_png_url",
  "monogram",
  "tint",
  "channel_label",
  "is_test_data",
  "created_at",
  "updated_at",
] as const;

export type JsonObject = Record<string, unknown>;

export interface NormalizedSignal {
  id?: string;
  platform: Platform;
  signal_type: SignalType;
  channel_id: string | null;
  channel_login: string | null;
  entity_ids: string[];
  pair_key: string | null;
  occurred_at: string;
  metrics: JsonObject;
  evidence: JsonObject;
  dedupe_key: string;
}

export interface DramaSignalInsert {
  platform: Platform;
  signal_type: SignalType;
  channel_id: string | null;
  channel_login: string | null;
  entity_ids: string[];
  pair_key: string | null;
  occurred_at: string;
  metrics: JsonObject;
  evidence: JsonObject;
  dedupe_key: string;
}

export interface HeatScoreDraft {
  pair_key: string;
  entity_a_id: string;
  entity_b_id: string;
  window_start: string;
  window_end: string;
  score: number;
  base_score: number;
  multiplier: number;
  components: Partial<Record<SignalType, number>>;
  signal_ids: string[];
  triggered: boolean;
  triggered_at: string | null;
}

export interface EntityWrite {
  id: string;
  display_name: string;
  aliases: string[];
  twitch_handles: string[];
  kick_handles: string[];
  yt_channel_ids: string[];
  x_handles: string[];
  cutout_png_url: string | null;
  monogram: string;
  tint: Tint;
  channel_label: string;
  is_test_data: boolean;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export function assertKnownColumns(
  row: object,
  allowed: readonly string[],
  label: string,
): void {
  const ok = new Set<string>(allowed);
  for (const key of Object.keys(row)) {
    if (!ok.has(key)) {
      throw new Error(`${label} column is not in the live schema: ${key}`);
    }
  }
}

export function toDramaSignalInsert(signal: NormalizedSignal): DramaSignalInsert {
  const row: DramaSignalInsert = {
    platform: signal.platform,
    signal_type: signal.signal_type,
    channel_id: signal.channel_id,
    channel_login: signal.channel_login,
    entity_ids: signal.entity_ids,
    pair_key: signal.pair_key,
    occurred_at: signal.occurred_at,
    metrics: signal.metrics,
    evidence: signal.evidence,
    dedupe_key: signal.dedupe_key,
  };
  assertKnownColumns(row, DRAMA_SIGNAL_COLUMNS, "drama_signals");
  return row;
}

export function toHeatScoreInsert(score: HeatScoreDraft): HeatScoreDraft {
  assertKnownColumns(score, HEAT_SCORE_COLUMNS, "heat_scores");
  if (score.entity_a_id >= score.entity_b_id) {
    throw new Error("heat_scores requires entity_a_id < entity_b_id");
  }
  if (score.pair_key !== `${score.entity_a_id}|${score.entity_b_id}`) {
    throw new Error("heat_scores pair_key must equal entity_a_id|entity_b_id");
  }
  return score;
}
