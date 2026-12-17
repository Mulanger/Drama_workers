import { describe, expect, it } from "vitest";
import { readOverseerConfig } from "../src/config.js";
import { dispatchMediaJob, type TrackedJob } from "../src/dispatch.js";
import { mediaJobPatch, runJobPass, toTrackedJob, type MediaJobRow } from "../src/jobs.js";
import { createLogger } from "../src/logger.js";
import { PRESIGN_TTL_SECONDS, presignStagingPuts, stagingObjectKey } from "../src/presign.js";
import { readiness } from "../src/probes.js";
import { dashboardPage, escapeHtml, loginPage, startRadarServer, type RadarSnapshot } from "../src/radar.js";
import { buildRevalidateCall, changesForWrite, postRevalidate } from "../src/revalidate.js";
import { canDispatch, finishFailure, initialAttempt } from "../src/retries.js";
import { authorizeSpend, spendFromJobs, type SpendState } from "../src/spend.js";

const secret = "revalidate-secret-value";

function baseConfig(extra: Record<string, string> = {}): Record<string, string> {
  return {
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "service-role-key-value-0123456789",
    R2_ACCOUNT_ID: "account",
    R2_ACCESS_KEY_ID: "access-key",
    R2_SECRET_ACCESS_KEY: "secret-access-key-value",
    R2_BUCKET: "receipts",
    BOT_B_URL: "http://bot-b:8082",
    REVALIDATE_SECRET: secret,
    SITE_ORIGIN: "https://receipts.example",
    RADAR_ADMIN_TOKEN: "radar-admin-token",
    ...extra,
  };
}

function job(attempt = initialAttempt(3)): TrackedJob {
  return {
    id: "job-1",
    jobType: "fetch_and_transcribe",
    platform: "twitch",
    sourceUrl: "https://www.twitch.tv/videos/99",
    startSec: 10,
    endSec: 40,
    entityIds: ["ent_xqc"],
    signalId: null,
    heatScoreId: null,
    attempt,
  };
}

function spend(partial: Partial<SpendState> = {}): SpendState {
  return {
    day: "2026-12-17",
    spentUsd: 0,
    capUsd: 1,
    breakerOpen: false,
    ...partial,
  };
}

describe("overseer config", () => {
  it("defaults to twitch embed and does not keep twitch credentials", () => {
    const twitchSecret = "twitch-client-secret-should-stay-out";
    const config = readOverseerConfig({
      ...baseConfig(),
      TWITCH_CLIENT_SECRET: twitchSecret,
    });
    expect(config.videoSource).toBe("twitch_embed");
    expect(JSON.stringify(config)).not.toContain(twitchSecret);
    expect(readOverseerConfig(baseConfig({ VIDEO_SOURCE: "self_hosted" })).videoSource).toBe("self_hosted");
    expect(() => readOverseerConfig(baseConfig({ VIDEO_SOURCE: "disk" }))).toThrow(/VIDEO_SOURCE/);
  });
});

describe("retries and spend", () => {
  it("escalates on the third failure and only then alerts", async () => {
    const alerts: string[] = [];
    let current = job();
    const presigns: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const result = await dispatchMediaJob(current, {
        videoSource: "self_hosted",
        costUsd: 0.1,
        spend: spend({ capUsd: 100 }),
        now: new Date("2026-12-17T12:00:00.000Z"),
        presign: async (jobId) => {
          presigns.push(jobId);
          return {
            "clip-16x9.mp4": `https://example.r2.cloudflarestorage.com/receipts/staging/${jobId}/clip-16x9.mp4?X-Amz-Signature=abc`,
            "clip-9x16.mp4": "https://example.r2.cloudflarestorage.com/x",
            "thumbnail.jpg": "https://example.r2.cloudflarestorage.com/y",
            "transcript.json": "https://example.r2.cloudflarestorage.com/z",
          };
        },
        botB: async () => ({ ok: false, error: "transcribe_failed" }),
        alert: async (alert) => {
          alerts.push(alert.jobId);
        },
      });
      current = result.job;
      expect(JSON.stringify(result.persisted)).not.toContain("X-Amz-Signature");
      expect(result.persisted.payload).not.toHaveProperty("upload_urls");
      if (index < 2) {
        expect(result.escalated).toBe(false);
        expect(result.job.attempt.status).toBe("queued");
        expect(canDispatch(result.job.attempt)).toBe(true);
      }
    }
    expect(current.attempt.attempts).toBe(3);
    expect(current.attempt.status).toBe("escalated");
    expect(canDispatch(current.attempt)).toBe(false);
    expect(alerts).toEqual(["job-1"]);
    expect(presigns).toHaveLength(3);
    expect(finishFailure(current.attempt, "again").job.status).toBe("escalated");
  });

  it("opens the daily spend breaker and resets the next UTC day", () => {
    const state = spend();
    const first = authorizeSpend(state, 0.4, new Date("2026-12-17T01:00:00.000Z"));
    const second = authorizeSpend(first.state, 0.4, new Date("2026-12-17T02:00:00.000Z"));
    const third = authorizeSpend(second.state, 0.4, new Date("2026-12-17T03:00:00.000Z"));
    expect([first.allowed, second.allowed, third.allowed]).toEqual([true, true, false]);
    expect(third.state.spentUsd).toBe(0.8);
    expect(third.state.breakerOpen).toBe(true);
    const tomorrow = authorizeSpend(third.state, 0.4, new Date("2026-12-18T00:00:00.000Z"));
    expect(tomorrow.allowed).toBe(true);
    expect(tomorrow.state.day).toBe("2026-12-18");
    const fromJobs = spendFromJobs(
      [
        { status: "succeeded", dispatchedAt: "2026-12-17T01:00:00.000Z", costUsd: 0.4 },
        { status: "cancelled", dispatchedAt: "2026-12-17T01:05:00.000Z", costUsd: 0.4 },
        { status: "failed", dispatchedAt: "2026-12-16T23:00:00.000Z", costUsd: 5 },
      ],
      1,
      new Date("2026-12-17T12:00:00.000Z"),
    );
    expect(fromJobs.spentUsd).toBe(0.4);
    expect(fromJobs.breakerOpen).toBe(false);
  });

  it("does not presign or spend when video source is the twitch embed", async () => {
    let presigned = false;
    const result = await dispatchMediaJob(job(), {
      videoSource: "twitch_embed",
      costUsd: 0.1,
      spend: spend(),
      now: new Date("2026-12-17T12:00:00.000Z"),
      presign: async () => {
        presigned = true;
        throw new Error("should not presign");
      },
      botB: async () => ({ ok: true }),
      alert: async () => undefined,
    });
    expect(presigned).toBe(false);
    expect(result.job.attempt.status).toBe("cancelled");
    expect(result.job.attempt.attempts).toBe(0);
    expect(result.spend.spentUsd).toBe(0);
  });
});

describe("media job persistence", () => {
  it("patches job state without presigned urls and cancels embed-mode work", async () => {
    const row: MediaJobRow = {
      id: "11111111-1111-4111-8111-111111111111",
      job_type: "fetch_and_transcribe",
      status: "queued",
      platform: "twitch",
      source: { url: "https://www.twitch.tv/videos/99" },
      window_start_sec: 1,
      window_end_sec: 20,
      attempts: 0,
      max_attempts: 3,
      last_error: null,
      signal_id: null,
      heat_score_id: null,
      entity_ids: ["ent_xqc"],
    };
    const tracked = toTrackedJob(row);
    expect(tracked?.sourceUrl).toBe("https://www.twitch.tv/videos/99");
    const updates: Record<string, unknown>[] = [];
    const pass = await runJobPass({
      store: {
        async listActionable() {
          return [row];
        },
        async listSpendRows() {
          return [];
        },
        async update(persisted) {
          updates.push(mediaJobPatch(persisted));
        },
      },
      videoSource: "twitch_embed",
      costUsd: 0.1,
      capUsd: 25,
      now: new Date("2026-12-17T12:00:00.000Z"),
      presign: async () => {
        throw new Error("should not presign");
      },
      botB: async () => ({ ok: true }),
      alert: async () => undefined,
    });
    expect(pass).toEqual({ handled: 1, escalated: 0 });
    expect(updates[0]?.status).toBe("cancelled");
    expect(JSON.stringify(updates[0])).not.toContain("X-Amz-");
    expect(toTrackedJob({ ...row, source: {} })).toBeNull();
  });
});

describe("site revalidation", () => {
  it("posts the bearer token and the shared secret header for site tables", async () => {
    const calls: { url: string; authorization: string | null; shared: string | null; body: string }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        authorization: headers.get("authorization"),
        shared: headers.get("x-revalidate-secret"),
        body: String(init?.body),
      });
      return new Response(null, { status: 200 });
    };
    const built = buildRevalidateCall("https://receipts.example/", secret, [
      { table: "drama_pills", id: "pill_1", slug: "example-pill" },
    ]);
    expect(built.url).toBe("https://receipts.example/api/revalidate");
    expect(changesForWrite("media_jobs", "job-1")).toEqual([]);
    const result = await postRevalidate(fetchImpl, "https://receipts.example", secret, [
      { table: "clips", id: "clip_1" },
      { table: "timeline_events", id: "evt_1" },
    ]);
    expect(result.ok).toBe(true);
    expect(calls[0]?.authorization).toBe(`Bearer ${secret}`);
    expect(calls[0]?.shared).toBe(secret);
    expect(calls[0]?.url).toBe("https://receipts.example/api/revalidate");
    expect(calls[0]?.body).toContain("timeline_events");
    expect(calls[0]?.body).toContain("clips");
  });
});

describe("presign and logs", () => {
  it("mints 60 minute staging PUT urls without embedding the secret", async () => {
    expect(PRESIGN_TTL_SECONDS).toBe(3600);
    expect(stagingObjectKey("job-1", "clip-16x9.mp4")).toBe("staging/job-1/clip-16x9.mp4");
    const secretKey = "aws-secret-key-that-must-not-appear";
    const urls = await presignStagingPuts({
      accountId: "abc123",
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: secretKey,
      bucket: "receipts",
      jobId: "job-1",
    });
    for (const url of Object.values(urls)) {
      expect(url).toContain("/staging/job-1/");
      expect(url).toContain("X-Amz-Expires=3600");
      expect(url).toContain("X-Amz-Algorithm=AWS4-HMAC-SHA256");
      expect(url).toContain("X-Amz-Signature=");
      expect(url).not.toContain(secretKey);
      expect(url.startsWith("https://")).toBe(true);
    }
  });

  it("redacts presigned signatures and bearer tokens", () => {
    const lines: string[] = [];
    const log = createLogger([secret], (line) => lines.push(line));
    log.info("dispatch", {
      authorization: `Bearer ${secret}`,
      target: "https://example.r2.cloudflarestorage.com/staging/job/file.mp4?X-Amz-Signature=deadbeef",
    });
    expect(lines[0]).not.toContain(secret);
    expect(lines[0]).not.toContain("deadbeef");
    expect(lines[0]).toContain("[REDACTED]");
  });
});

describe("radar auth", () => {
  const snapshot: RadarSnapshot = {
    generated_at: "2026-12-17T12:00:00.000Z",
    signals: [
      {
        id: "sig-1",
        signal_type: "clip_fast_rising",
        channel_login: "xqc",
        occurred_at: "2026-12-17T12:00:00.000Z",
        dedupe_key: "twitch:clip_fast_rising:1:clip",
      },
    ],
    heat: [{ pair_key: "ent_a|ent_b", score: 60, triggered: true, window_end: "2026-12-17T12:00:00.000Z" }],
    ring4: [
      {
        entity_id: "ent_outsider",
        watch_started_at: "2026-12-17T00:00:00.000Z",
        watch_expires_at: "2026-12-19T00:00:00.000Z",
        reason: "rival_name_burst",
      },
    ],
    jobs: [
      {
        id: "job-1",
        status: "escalated",
        attempts: 3,
        max_attempts: 3,
        last_error: "transcribe_failed",
        job_type: "fetch_and_transcribe",
      },
    ],
    workers: [{ name: "bot-b", ok: true, detail: "ok" }],
    spend: { day: "2026-12-17", spent_usd: 0.8, cap_usd: 1, breaker_open: true },
  };

  it("refuses unauthenticated data and renders it after a token", async () => {
    let loads = 0;
    const radar = await startRadarServer({
      token: "radar-admin-token",
      videoSource: "twitch_embed",
      loadSnapshot: () => {
        loads += 1;
        return snapshot;
      },
      publish: async () => ({ ok: true, status: 200 }),
    });
    const base = `http://127.0.0.1:${radar.port}`;
    const anonymous = await fetch(`${base}/api/radar/snapshot`);
    expect(anonymous.status).toBe(401);
    expect(await anonymous.text()).not.toContain("ent_outsider");
    expect(loads).toBe(0);
    const page = await fetch(`${base}/radar`);
    expect(await page.text()).toContain('data-page="login"');
    expect(loads).toBe(0);
    const basic = await fetch(`${base}/api/radar/snapshot`, {
      headers: { authorization: `Basic ${Buffer.from("radar:radar-admin-token").toString("base64")}` },
    });
    expect(basic.status).toBe(200);
    expect(loads).toBe(1);
    const login = await fetch(`${base}/radar/login`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "token=radar-admin-token",
      redirect: "manual",
    });
    expect(login.status).toBe(302);
    const cookie = login.headers.get("set-cookie") ?? "";
    const authed = await fetch(`${base}/radar`, { headers: { cookie: cookie.split(";")[0] ?? "" } });
    const html = await authed.text();
    expect(html).toContain("ent_outsider");
    expect(html).toContain("escalated");
    expect(html).toContain("Breaker open");
    const hostile = dashboardPage({
      ...snapshot,
      signals: [{ ...snapshot.signals[0]!, channel_login: `<script>alert(1)</script>` }],
    });
    expect(hostile).toContain("&lt;script&gt;");
    expect(hostile).not.toContain("<script>alert");
    expect(escapeHtml(`"&'`)).toBe("&quot;&amp;&#39;");
    expect(loginPage()).not.toContain("ent_outsider");
    const ready = await fetch(`${base}/readyz`);
    expect(ready.status).toBe(200);
    expect(readiness("self_hosted", [{ name: "bot-b", ok: false, detail: "down" }]).ready).toBe(false);
    await new Promise<void>((resolve, reject) => radar.server.close((error) => (error ? reject(error) : resolve())));
  });
});
