export type VideoSource = "twitch_embed" | "self_hosted";

export interface OverseerConfig {
  supabaseUrl: string;
  supabaseServiceRoleKey: string;
  r2AccountId: string;
  r2AccessKeyId: string;
  r2SecretAccessKey: string;
  r2Bucket: string;
  botBUrl: string;
  botAHealthUrl: string;
  revalidateSecret: string;
  siteOrigin: string;
  radarAdminToken: string;
  videoSource: VideoSource;
  dailySpendCapUsd: number;
  mediaJobCostUsd: number;
  alertWebhookUrl: string | null;
  port: number;
}

const REQUIRED = [
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "R2_ACCOUNT_ID",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "R2_BUCKET",
  "BOT_B_URL",
  "REVALIDATE_SECRET",
  "SITE_ORIGIN",
  "RADAR_ADMIN_TOKEN",
] as const;

export function readOverseerConfig(env: Record<string, string | undefined>): OverseerConfig {
  const missing = REQUIRED.filter((key) => !env[key]?.trim());
  if (missing.length > 0) {
    throw new Error(`Overseer missing required environment variables: ${missing.join(", ")}`);
  }
  return {
    supabaseUrl: env.SUPABASE_URL!.trim().replace(/\/$/, ""),
    supabaseServiceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY!.trim(),
    r2AccountId: env.R2_ACCOUNT_ID!.trim(),
    r2AccessKeyId: env.R2_ACCESS_KEY_ID!.trim(),
    r2SecretAccessKey: env.R2_SECRET_ACCESS_KEY!.trim(),
    r2Bucket: env.R2_BUCKET!.trim(),
    botBUrl: env.BOT_B_URL!.trim().replace(/\/$/, ""),
    botAHealthUrl: env.BOT_A_HEALTH_URL?.trim() || "http://bot-a:8081/healthz",
    revalidateSecret: env.REVALIDATE_SECRET!.trim(),
    siteOrigin: env.SITE_ORIGIN!.trim().replace(/\/$/, ""),
    radarAdminToken: env.RADAR_ADMIN_TOKEN!.trim(),
    videoSource: parseVideoSource(env.VIDEO_SOURCE),
    dailySpendCapUsd: positiveNumber(env.DAILY_SPEND_CAP_USD, 25),
    mediaJobCostUsd: positiveNumber(env.MEDIA_JOB_COST_USD, 0.1),
    alertWebhookUrl: env.ALERT_WEBHOOK_URL?.trim() || null,
    port: positiveInt(env.PORT, 8080),
  };
}

function parseVideoSource(value: string | undefined): VideoSource {
  const raw = value?.trim() || "twitch_embed";
  if (raw === "twitch_embed" || raw === "self_hosted") return raw;
  throw new Error("VIDEO_SOURCE must be twitch_embed or self_hosted");
}

function positiveNumber(value: string | undefined, fallback: number): number {
  if (!value?.trim()) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`expected a positive number, received ${value}`);
  return parsed;
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = positiveNumber(value, fallback);
  if (!Number.isInteger(parsed)) throw new Error(`expected an integer, received ${value}`);
  return parsed;
}
