import {
  PLATFORMS,
  SIGNAL_TYPES,
  activeRing4,
  normalizeSignal,
  projectState,
  ringAssignments,
  type HeatFeedback,
  type NormalizedSignal,
  type Platform,
  type SeedFile,
  type SignalType,
} from "@receipts/core";
import { readFileSync } from "node:fs";
import { sendEscalationAlert } from "./alerts.js";
import { readOverseerConfig, type OverseerConfig } from "./config.js";
import { dispatchMediaJob, type TrackedJob } from "./dispatch.js";
import { createJobStore, runJobPass } from "./jobs.js";
import { createLogger } from "./logger.js";
import { presignStagingPuts } from "./presign.js";
import { probeHealth } from "./probes.js";
import { notifySite, startRadarServer, type RadarSnapshot } from "./radar.js";
import { initialAttempt } from "./retries.js";
import { spendFromJobs, type SpendJob } from "./spend.js";

interface SignalRow {
  id: string;
  platform: string;
  signal_type: string;
  channel_id: string | null;
  channel_login: string | null;
  entity_ids: string[] | null;
  pair_key: string | null;
  occurred_at: string;
  metrics: Record<string, unknown> | null;
  evidence: Record<string, unknown> | null;
  dedupe_key: string | null;
}

interface HeatRow {
  pair_key: string;
  score: number;
  triggered: boolean;
  window_end: string;
  entity_a_id: string;
  entity_b_id: string;
  triggered_at: string | null;
  feedback: HeatFeedback | null;
  feedback_at: string | null;
  components: Partial<Record<SignalType, number>> | null;
}

interface JobRow {
  id: string;
  status: string;
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  job_type: string;
  dispatched_at: string | null;
}

function isPlatform(value: string): value is Platform {
  return (PLATFORMS as readonly string[]).includes(value);
}

function isSignalType(value: string): value is SignalType {
  return (SIGNAL_TYPES as readonly string[]).includes(value);
}

function toSignal(row: SignalRow): NormalizedSignal | null {
  if (!isPlatform(row.platform) || !isSignalType(row.signal_type) || !row.dedupe_key) return null;
  try {
    return normalizeSignal({
      id: row.id,
      platform: row.platform,
      signal_type: row.signal_type,
      channel_id: row.channel_id,
      channel_login: row.channel_login,
      entity_ids: row.entity_ids ?? [],
      pair_key: row.pair_key,
      occurred_at: row.occurred_at,
      metrics: row.metrics ?? {},
      evidence: row.evidence ?? {},
      dedupe_key: row.dedupe_key,
    });
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const config = readOverseerConfig(process.env);
  const log = createLogger([
    config.supabaseServiceRoleKey,
    config.r2SecretAccessKey,
    config.revalidateSecret,
    config.radarAdminToken,
  ]);
  const seed = JSON.parse(
    readFileSync(process.env.SEED_PATH?.trim() || "supabase/seed/entities-seed.json", "utf8"),
  ) as SeedFile;

  async function loadSnapshot(): Promise<RadarSnapshot> {
    const [signalRows, heatRows, jobRows, workers] = await Promise.all([
      restGet<SignalRow[]>(
        config,
        "drama_signals?select=id,platform,signal_type,channel_id,channel_login,entity_ids,pair_key,occurred_at,metrics,evidence,dedupe_key&order=occurred_at.desc&limit=100",
      ),
      restGet<HeatRow[]>(
        config,
        "heat_scores?select=pair_key,score,triggered,window_end,entity_a_id,entity_b_id,triggered_at,feedback,feedback_at,components&order=window_end.desc&limit=100",
      ),
      restGet<JobRow[]>(
        config,
        "media_jobs?select=id,status,attempts,max_attempts,last_error,job_type,dispatched_at&order=created_at.desc&limit=100",
      ),
      Promise.all([
        probeHealth("bot-a", config.botAHealthUrl, fetch),
        probeHealth("bot-b", `${config.botBUrl}/healthz`, fetch),
      ]),
    ]);
    const signals = signalRows.flatMap((row) => {
      const signal = toSignal(row);
      return signal ? [signal] : [];
    });
    const now = new Date();
    const projected = projectState({
      assignments: ringAssignments(seed.entities),
      signals,
      heats: heatRows.map((row) => ({
        entity_a_id: row.entity_a_id,
        entity_b_id: row.entity_b_id,
        triggered: row.triggered,
        triggered_at: row.triggered_at,
        feedback: row.feedback,
        feedback_at: row.feedback_at,
        components: row.components ?? {},
      })),
      now,
    });
    const spendJobs: SpendJob[] = jobRows.map((job) => ({
      status: job.status,
      dispatchedAt: job.dispatched_at,
      costUsd: config.mediaJobCostUsd,
    }));
    const spend = spendFromJobs(spendJobs, config.dailySpendCapUsd, now);
    return {
      generated_at: now.toISOString(),
      signals: signals.slice(0, 50).map((signal) => ({
        id: signal.id ?? signal.dedupe_key,
        signal_type: signal.signal_type,
        channel_login: signal.channel_login,
        occurred_at: signal.occurred_at,
        dedupe_key: signal.dedupe_key,
      })),
      heat: heatRows.map((row) => ({
        pair_key: row.pair_key,
        score: Number(row.score),
        triggered: row.triggered,
        window_end: row.window_end,
      })),
      ring4: activeRing4(projected.tracker, now).map((watch) => ({
        entity_id: watch.entityId,
        watch_started_at: watch.watchStartedAt ?? "",
        watch_expires_at: watch.watchExpiresAt ?? "",
        reason: watch.reason,
      })),
      jobs: jobRows.map((job) => ({
        id: job.id,
        status: job.status,
        attempts: job.attempts,
        max_attempts: job.max_attempts,
        last_error: job.last_error,
        job_type: job.job_type,
      })),
      workers,
      spend: {
        day: spend.day,
        spent_usd: spend.spentUsd,
        cap_usd: spend.capUsd,
        breaker_open: spend.breakerOpen,
      },
    };
  }

  await startRadarServer({
    token: config.radarAdminToken,
    videoSource: config.videoSource,
    port: config.port,
    loadSnapshot,
    publish: async (change) => {
      const result = await notifySite(
        fetch,
        config.siteOrigin,
        config.revalidateSecret,
        change.table,
        change.id,
        change.slug,
      );
      return { ok: result.sent && result.status < 400, status: result.status };
    },
  });
  log.info("overseer listening", { port: config.port, video_source: config.videoSource });
  const jobs = createJobStore({
    supabaseUrl: config.supabaseUrl,
    serviceRoleKey: config.supabaseServiceRoleKey,
  });
  const pump = setInterval(() => {
    void runJobPass({
      store: jobs,
      videoSource: config.videoSource,
      costUsd: config.mediaJobCostUsd,
      capUsd: config.dailySpendCapUsd,
      now: new Date(),
      presign: (jobId) =>
        presignStagingPuts({
          accountId: config.r2AccountId,
          accessKeyId: config.r2AccessKeyId,
          secretAccessKey: config.r2SecretAccessKey,
          bucket: config.r2Bucket,
          jobId,
        }),
      botB: async (body) => {
        const response = await fetch(`${config.botBUrl}/jobs`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        return { ok: response.ok, error: response.ok ? undefined : `status ${response.status}` };
      },
      alert: async (alert) => {
        await sendEscalationAlert({ webhookUrl: config.alertWebhookUrl, alert, fetchImpl: fetch });
        log.warn("media job escalated", { job_id: alert.jobId, attempts: alert.attempts });
      },
    }).catch((error: unknown) => {
      log.error("job pass failed", { error: error instanceof Error ? error.message : "job_pass_failed" });
    });
  }, 15_000);
  pump.unref?.();

  if (process.env.DISPATCH_SAMPLE_JOB === "1") {
    await runSampleDispatch(config, log);
  }
}

async function runSampleDispatch(config: OverseerConfig, log: ReturnType<typeof createLogger>): Promise<void> {
  const job: TrackedJob = {
    id: "sample-job",
    jobType: "fetch_and_transcribe",
    platform: "twitch",
    sourceUrl: "https://www.twitch.tv/videos/1",
    startSec: 0,
    endSec: 30,
    entityIds: [],
    signalId: null,
    heatScoreId: null,
    attempt: initialAttempt(3),
  };
  await dispatchMediaJob(job, {
    videoSource: config.videoSource,
    costUsd: config.mediaJobCostUsd,
    spend: spendFromJobs([], config.dailySpendCapUsd, new Date()),
    now: new Date(),
    presign: (jobId) =>
      presignStagingPuts({
        accountId: config.r2AccountId,
        accessKeyId: config.r2AccessKeyId,
        secretAccessKey: config.r2SecretAccessKey,
        bucket: config.r2Bucket,
        jobId,
      }),
    botB: async (body) => {
      const response = await fetch(`${config.botBUrl}/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { ok: response.ok, error: response.ok ? undefined : `status ${response.status}` };
    },
    alert: async (alert) => {
      await sendEscalationAlert({ webhookUrl: config.alertWebhookUrl, alert, fetchImpl: fetch });
      log.warn("media job escalated", { job_id: alert.jobId, attempts: alert.attempts });
    },
  });
}

async function restGet<T>(config: OverseerConfig, query: string): Promise<T> {
  const response = await fetch(`${config.supabaseUrl}/rest/v1/${query}`, {
    headers: {
      apikey: config.supabaseServiceRoleKey,
      authorization: `Bearer ${config.supabaseServiceRoleKey}`,
    },
  });
  if (!response.ok) throw new Error(`supabase read failed with status ${response.status}`);
  return (await response.json()) as T;
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "overseer failed to start";
  console.error(JSON.stringify({ level: "error", msg: message }));
  process.exit(1);
});
