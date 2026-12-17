import { PRESIGN_TTL_SECONDS, type StagingName } from "./presign.js";
import { beginAttempt, finishFailure, finishSuccess, type AttemptState } from "./retries.js";
import { authorizeSpend, type SpendState } from "./spend.js";
import type { VideoSource } from "./config.js";

export interface BotBJobBody {
  job_id: string;
  source_url: string;
  start_sec: number | null;
  end_sec: number | null;
  upload_urls: {
    mp4_16x9: string;
    mp4_9x16: string;
    thumbnail: string;
    transcript: string;
  };
}

export interface TrackedJob {
  id: string;
  jobType: "fetch_and_transcribe" | "render";
  platform: "twitch" | "kick" | "youtube";
  sourceUrl: string;
  startSec: number | null;
  endSec: number | null;
  entityIds: string[];
  signalId: string | null;
  heatScoreId: string | null;
  attempt: AttemptState;
}

export interface PersistedMediaJob {
  id: string;
  job_type: TrackedJob["jobType"];
  status: AttemptState["status"];
  platform: TrackedJob["platform"];
  source: { url: string; kind: "public_media" };
  window_start_sec: number | null;
  window_end_sec: number | null;
  payload: Record<string, unknown>;
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  signal_id: string | null;
  heat_score_id: string | null;
  entity_ids: string[];
  upload_expires_at: string | null;
  dispatched_at: string | null;
  finished_at: string | null;
}

export interface DispatchDependencies {
  videoSource: VideoSource;
  costUsd: number;
  spend: SpendState;
  now: Date;
  presign: (jobId: string) => Promise<Record<StagingName, string>>;
  botB: (body: BotBJobBody) => Promise<{ ok: boolean; error?: string }>;
  alert: (alert: { jobId: string; attempts: number; lastError: string; at: string }) => Promise<void>;
}

export function persistedPayload(job: TrackedJob): Record<string, unknown> {
  const payload = {
    job_type: job.jobType,
    source_url: job.sourceUrl,
    staging_prefix: `staging/${job.id}/`,
  };
  assertPersistable(payload);
  return payload;
}

export function assertPersistable(value: unknown): void {
  const text = JSON.stringify(value);
  if (/X-Amz-|upload_urls|signature|secret_access_key/i.test(text)) {
    throw new Error("refusing to persist presigned upload material");
  }
}

function persisted(job: TrackedJob, extras: Partial<PersistedMediaJob> = {}): PersistedMediaJob {
  const row: PersistedMediaJob = {
    id: job.id,
    job_type: job.jobType,
    status: job.attempt.status,
    platform: job.platform,
    source: { url: job.sourceUrl, kind: "public_media" },
    window_start_sec: job.startSec,
    window_end_sec: job.endSec,
    payload: persistedPayload(job),
    attempts: job.attempt.attempts,
    max_attempts: job.attempt.maxAttempts,
    last_error: job.attempt.lastError,
    signal_id: job.signalId,
    heat_score_id: job.heatScoreId,
    entity_ids: job.entityIds,
    upload_expires_at: null,
    dispatched_at: null,
    finished_at: null,
    ...extras,
  };
  assertPersistable(row);
  return row;
}

export async function dispatchMediaJob(
  job: TrackedJob,
  deps: DispatchDependencies,
): Promise<{ job: TrackedJob; spend: SpendState; persisted: PersistedMediaJob; escalated: boolean }> {
  if (deps.videoSource === "twitch_embed") {
    const next: TrackedJob = {
      ...job,
      attempt: { ...job.attempt, status: "cancelled", lastError: "video_source_twitch_embed" },
    };
    return {
      job: next,
      spend: deps.spend,
      persisted: persisted(next, { finished_at: deps.now.toISOString() }),
      escalated: false,
    };
  }
  const spend = authorizeSpend(deps.spend, deps.costUsd, deps.now);
  if (!spend.allowed) {
    const next: TrackedJob = {
      ...job,
      attempt: { ...job.attempt, status: "queued", lastError: "daily_spend_cap" },
    };
    return { job: next, spend: spend.state, persisted: persisted(next), escalated: false };
  }
  const started = beginAttempt(job.attempt);
  let current: TrackedJob = { ...job, attempt: started };
  const urls = await deps.presign(job.id);
  const expiresAt = new Date(deps.now.getTime() + PRESIGN_TTL_SECONDS * 1000).toISOString();
  const result = await deps.botB({
    job_id: job.id,
    source_url: job.sourceUrl,
    start_sec: job.startSec,
    end_sec: job.endSec,
    upload_urls: {
      mp4_16x9: urls["clip-16x9.mp4"],
      mp4_9x16: urls["clip-9x16.mp4"],
      thumbnail: urls["thumbnail.jpg"],
      transcript: urls["transcript.json"],
    },
  });
  if (result.ok) {
    current = { ...current, attempt: finishSuccess(current.attempt) };
    return {
      job: current,
      spend: spend.state,
      persisted: persisted(current, {
        upload_expires_at: expiresAt,
        dispatched_at: deps.now.toISOString(),
        finished_at: deps.now.toISOString(),
      }),
      escalated: false,
    };
  }
  const failure = finishFailure(current.attempt, result.error ?? "bot_b_failed");
  current = { ...current, attempt: failure.job };
  if (failure.escalate) {
    await deps.alert({
      jobId: job.id,
      attempts: failure.job.attempts,
      lastError: failure.job.lastError ?? "bot_b_failed",
      at: deps.now.toISOString(),
    });
  }
  return {
    job: current,
    spend: spend.state,
    persisted: persisted(current, {
      upload_expires_at: expiresAt,
      dispatched_at: deps.now.toISOString(),
      finished_at: failure.escalate ? deps.now.toISOString() : null,
    }),
    escalated: failure.escalate,
  };
}
