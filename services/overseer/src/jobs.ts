import { MEDIA_JOB_COLUMNS, assertKnownColumns } from "@receipts/core";
import type { VideoSource } from "./config.js";
import { dispatchMediaJob, type PersistedMediaJob, type TrackedJob } from "./dispatch.js";
import type { StagingName } from "./presign.js";
import { canDispatch, type AttemptState } from "./retries.js";
import { spendFromJobs, utcDay, type SpendJob } from "./spend.js";

export interface MediaJobRow {
  id: string;
  job_type: TrackedJob["jobType"];
  status: AttemptState["status"];
  platform: TrackedJob["platform"];
  source: { url?: string } | null;
  window_start_sec: number | null;
  window_end_sec: number | null;
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  signal_id: string | null;
  heat_score_id: string | null;
  entity_ids: string[] | null;
  dispatched_at?: string | null;
}

export function toTrackedJob(row: MediaJobRow): TrackedJob | null {
  const sourceUrl = row.source?.url;
  if (!sourceUrl) return null;
  const attempt: AttemptState = {
    status: row.status,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    lastError: row.last_error,
  };
  if (!canDispatch(attempt) && attempt.status !== "queued") return null;
  return {
    id: row.id,
    jobType: row.job_type,
    platform: row.platform,
    sourceUrl,
    startSec: row.window_start_sec,
    endSec: row.window_end_sec,
    entityIds: row.entity_ids ?? [],
    signalId: row.signal_id,
    heatScoreId: row.heat_score_id,
    attempt,
  };
}

export function mediaJobPatch(persisted: PersistedMediaJob): Record<string, unknown> {
  const patch = {
    status: persisted.status,
    platform: persisted.platform,
    source: persisted.source,
    window_start_sec: persisted.window_start_sec,
    window_end_sec: persisted.window_end_sec,
    payload: persisted.payload,
    attempts: persisted.attempts,
    max_attempts: persisted.max_attempts,
    last_error: persisted.last_error,
    signal_id: persisted.signal_id,
    heat_score_id: persisted.heat_score_id,
    entity_ids: persisted.entity_ids,
    upload_expires_at: persisted.upload_expires_at,
    dispatched_at: persisted.dispatched_at,
    finished_at: persisted.finished_at,
  };
  assertKnownColumns(patch, MEDIA_JOB_COLUMNS, "media_jobs");
  return patch;
}

export interface JobStore {
  listActionable(): Promise<MediaJobRow[]>;
  listSpendRows(dayStartIso: string): Promise<{ status: string; dispatched_at: string | null }[]>;
  update(persisted: PersistedMediaJob): Promise<void>;
}

export function createJobStore(opts: {
  supabaseUrl: string;
  serviceRoleKey: string;
  fetchImpl?: typeof fetch;
}): JobStore {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const base = `${opts.supabaseUrl.replace(/\/$/, "")}/rest/v1`;

  async function request(path: string, init: RequestInit): Promise<unknown> {
    const headers = new Headers(init.headers);
    headers.set("apikey", opts.serviceRoleKey);
    headers.set("authorization", `Bearer ${opts.serviceRoleKey}`);
    if (init.body) headers.set("content-type", "application/json");
    const response = await fetchImpl(`${base}${path}`, { ...init, headers });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`supabase ${response.status}`);
    }
    return text ? (JSON.parse(text) as unknown) : null;
  }

  return {
    async listActionable() {
      const rows = await request(
        "/media_jobs?status=eq.queued&select=id,job_type,status,platform,source,window_start_sec,window_end_sec,attempts,max_attempts,last_error,signal_id,heat_score_id,entity_ids&order=created_at.asc&limit=20",
        { method: "GET" },
      );
      return Array.isArray(rows) ? (rows as MediaJobRow[]) : [];
    },
    async listSpendRows(dayStartIso) {
      const rows = await request(
        `/media_jobs?dispatched_at=gte.${encodeURIComponent(dayStartIso)}&select=status,dispatched_at&limit=500`,
        { method: "GET" },
      );
      return Array.isArray(rows) ? (rows as { status: string; dispatched_at: string | null }[]) : [];
    },
    async update(persisted) {
      if (!/^[A-Za-z0-9_-]{1,80}$/.test(persisted.id)) {
        throw new Error("refusing to update a media job with an invalid id");
      }
      await request(`/media_jobs?id=eq.${encodeURIComponent(persisted.id)}`, {
        method: "PATCH",
        headers: { prefer: "return=minimal" },
        body: JSON.stringify(mediaJobPatch(persisted)),
      });
    },
  };
}

export async function runJobPass(input: {
  store: JobStore;
  videoSource: VideoSource;
  costUsd: number;
  capUsd: number;
  now: Date;
  presign: (jobId: string) => Promise<Record<StagingName, string>>;
  botB: (body: {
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
  }) => Promise<{ ok: boolean; error?: string }>;
  alert: (alert: { jobId: string; attempts: number; lastError: string; at: string }) => Promise<void>;
}): Promise<{ handled: number; escalated: number }> {
  const spendRows = await input.store.listSpendRows(`${utcDay(input.now)}T00:00:00.000Z`);
  const spendJobs: SpendJob[] = spendRows.map((row) => ({
    status: row.status,
    dispatchedAt: row.dispatched_at,
    costUsd: input.costUsd,
  }));
  let spend = spendFromJobs(spendJobs, input.capUsd, input.now);
  const queued = await input.store.listActionable();
  let handled = 0;
  let escalated = 0;
  for (const row of queued) {
    const tracked = toTrackedJob(row);
    if (!tracked || !canDispatch(tracked.attempt)) continue;
    const result = await dispatchMediaJob(tracked, {
      videoSource: input.videoSource,
      costUsd: input.costUsd,
      spend,
      now: input.now,
      presign: input.presign,
      botB: input.botB,
      alert: input.alert,
    });
    spend = result.spend;
    await input.store.update(result.persisted);
    handled += 1;
    if (result.escalated) escalated += 1;
  }
  return { handled, escalated };
}
