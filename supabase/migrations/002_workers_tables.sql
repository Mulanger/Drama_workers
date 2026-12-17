-- 002_workers_tables.sql
-- Backend worker tables for receipts. (Twitch pipeline: Bot A listener, heat engine, Bot B media jobs).
-- DRAFT ONLY. Not applied to Supabase. Review by hand before applying.
-- Intended to run after 20261217193000_drama_graph.sql (drama_site), which creates
-- public.entities, public.drama_pills, public.clips and private.set_updated_at().
-- Safe to run again: objects are created only when missing; policies are replaced in place.
--
-- Access model:
--   RLS is enabled AND forced on all three tables.
--   anon, authenticated and PUBLIC get no privileges and no policies, so they cannot read or write.
--   Only service_role (used by the backend workers, never by the website) may read and write.
--   Bot B (Media Worker) never touches the database; only the Overseer writes media_jobs.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon')
    or not exists (select 1 from pg_roles where rolname = 'authenticated')
    or not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise exception 'This migration expects the Supabase roles anon, authenticated, and service_role';
  end if;
  if to_regclass('public.entities') is null or to_regclass('public.drama_pills') is null then
    raise exception 'Apply the drama graph migration first (public.entities, public.drama_pills)';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- drama_signals: raw Layer 1 signals written by Bot A (Twitch Listener).
-- ---------------------------------------------------------------------------
create table if not exists public.drama_signals (
  id uuid primary key default gen_random_uuid(),
  platform text not null default 'twitch',
  signal_type text not null,
  channel_id text,
  channel_login text,
  entity_ids text[] not null default '{}',
  pair_key text,
  occurred_at timestamptz not null,
  metrics jsonb not null default '{}'::jsonb,
  evidence jsonb not null default '{}'::jsonb,
  dedupe_key text,
  processed_at timestamptz,
  created_at timestamptz not null default pg_catalog.now(),
  constraint drama_signals_platform_check check (platform in ('twitch', 'kick', 'youtube', 'x', 'reddit')),
  constraint drama_signals_signal_type_check check (
    signal_type in (
      'chat_message_sample', 'chat_spike', 'rival_name_burst', 'title_change',
      'category_change', 'stream_online', 'stream_offline', 'clip_created',
      'clip_fast_rising', 'chat_mode_change', 'cross_channel_echo'
    )
  ),
  constraint drama_signals_metrics_object_check check (jsonb_typeof(metrics) = 'object'),
  constraint drama_signals_evidence_object_check check (jsonb_typeof(evidence) = 'object'),
  constraint drama_signals_dedupe_key_unique unique (dedupe_key)
);

comment on table public.drama_signals is
  'Layer 1 tripwire signals from platform listeners. Service-role only.';
comment on column public.drama_signals.pair_key is
  'Sorted canonical entity pair, e.g. ent_a|ent_b, when the signal is about a pair.';
comment on column public.drama_signals.evidence is
  'clip_url, vod_id, vod_offset_sec, stream_title, sample_messages[] and similar.';
comment on column public.drama_signals.dedupe_key is
  'Idempotency key so reconnects/replays do not insert the same event twice.';

create index if not exists drama_signals_occurred_idx
  on public.drama_signals (occurred_at desc);
create index if not exists drama_signals_channel_occurred_idx
  on public.drama_signals (channel_id, occurred_at desc);
create index if not exists drama_signals_type_occurred_idx
  on public.drama_signals (signal_type, occurred_at desc);
create index if not exists drama_signals_pair_occurred_idx
  on public.drama_signals (pair_key, occurred_at desc)
  where pair_key is not null;
create index if not exists drama_signals_entity_ids_gin_idx
  on public.drama_signals using gin (entity_ids);
create index if not exists drama_signals_unprocessed_idx
  on public.drama_signals (occurred_at)
  where processed_at is null;

-- ---------------------------------------------------------------------------
-- heat_scores: Layer 2 rolling score per creator pair.
-- ---------------------------------------------------------------------------
create table if not exists public.heat_scores (
  id uuid primary key default gen_random_uuid(),
  pair_key text not null,
  entity_a_id text not null references public.entities (id) on delete restrict,
  entity_b_id text not null references public.entities (id) on delete restrict,
  window_start timestamptz not null,
  window_end timestamptz not null,
  score numeric(8, 2) not null default 0,
  base_score numeric(8, 2) not null default 0,
  multiplier numeric(5, 2) not null default 1,
  components jsonb not null default '{}'::jsonb,
  signal_ids uuid[] not null default '{}',
  triggered boolean not null default false,
  triggered_at timestamptz,
  feedback text,
  feedback_at timestamptz,
  pill_id text references public.drama_pills (id) on delete set null,
  created_at timestamptz not null default pg_catalog.now(),
  updated_at timestamptz not null default pg_catalog.now(),
  constraint heat_scores_pair_order_check check (entity_a_id < entity_b_id),
  constraint heat_scores_pair_key_check check (pair_key = entity_a_id || '|' || entity_b_id),
  constraint heat_scores_window_check check (window_end > window_start),
  constraint heat_scores_score_check check (score >= 0),
  constraint heat_scores_components_object_check check (jsonb_typeof(components) = 'object'),
  constraint heat_scores_feedback_check check (feedback is null or feedback in ('looks_real', 'false_alarm')),
  constraint heat_scores_pair_window_unique unique (pair_key, window_end)
);

comment on table public.heat_scores is
  'Layer 2 heat per creator pair over a rolling window. Service-role only.';
comment on column public.heat_scores.components is
  'Per-rule contributions, e.g. {"title_change":20,"chat_spike":15,"clip_fast_rising":30}.';
comment on column public.heat_scores.feedback is
  'Kevin''s tap on a trigger: looks_real or false_alarm. Used to tune weights and threshold.';

create index if not exists heat_scores_pair_window_idx
  on public.heat_scores (pair_key, window_end desc);
create index if not exists heat_scores_score_idx
  on public.heat_scores (score desc, window_end desc);
create index if not exists heat_scores_triggered_idx
  on public.heat_scores (triggered_at desc)
  where triggered;
create index if not exists heat_scores_entity_a_idx on public.heat_scores (entity_a_id);
create index if not exists heat_scores_entity_b_idx on public.heat_scores (entity_b_id);
create index if not exists heat_scores_pill_id_idx
  on public.heat_scores (pill_id)
  where pill_id is not null;

-- ---------------------------------------------------------------------------
-- media_jobs: Overseer -> Bot B jobs (fetch_and_transcribe, render) and results.
-- ---------------------------------------------------------------------------
create table if not exists public.media_jobs (
  id uuid primary key default gen_random_uuid(),
  job_type text not null,
  status text not null default 'queued',
  platform text not null default 'twitch',
  source jsonb not null default '{}'::jsonb,
  window_start_sec integer,
  window_end_sec integer,
  edl jsonb,
  payload jsonb not null default '{}'::jsonb,
  result jsonb,
  files jsonb not null default '[]'::jsonb,
  attempts integer not null default 0,
  max_attempts integer not null default 3,
  last_error text,
  parent_job_id uuid references public.media_jobs (id) on delete set null,
  signal_id uuid references public.drama_signals (id) on delete set null,
  heat_score_id uuid references public.heat_scores (id) on delete set null,
  pill_id text references public.drama_pills (id) on delete set null,
  clip_id text references public.clips (id) on delete set null,
  entity_ids text[] not null default '{}',
  upload_expires_at timestamptz,
  dispatched_at timestamptz,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default pg_catalog.now(),
  updated_at timestamptz not null default pg_catalog.now(),
  constraint media_jobs_job_type_check check (job_type in ('fetch_and_transcribe', 'render')),
  constraint media_jobs_status_check check (
    status in ('queued', 'dispatched', 'running', 'succeeded', 'failed', 'escalated', 'cancelled')
  ),
  constraint media_jobs_platform_check check (platform in ('twitch', 'kick', 'youtube')),
  constraint media_jobs_attempts_check check (attempts >= 0 and max_attempts between 1 and 3),
  constraint media_jobs_window_check check (
    window_start_sec is null or window_end_sec is null
    or (window_start_sec >= 0 and window_end_sec > window_start_sec)
  ),
  constraint media_jobs_source_object_check check (jsonb_typeof(source) = 'object'),
  constraint media_jobs_files_array_check check (jsonb_typeof(files) = 'array'),
  constraint media_jobs_render_edl_check check (job_type <> 'render' or edl is not null or status = 'queued')
);

comment on table public.media_jobs is
  'Jobs the Overseer sends to Bot B and the results Bot B reports. Service-role only. Never store presigned URLs or keys here.';
comment on column public.media_jobs.payload is
  'Job payload minus upload_urls (presigned URLs are short-lived and must not be persisted).';
comment on column public.media_jobs.files is
  'Result files: [{ "name": ..., "bytes": ..., "sha256": ... }].';

create index if not exists media_jobs_status_created_idx
  on public.media_jobs (status, created_at);
create index if not exists media_jobs_type_status_idx
  on public.media_jobs (job_type, status);
create index if not exists media_jobs_parent_idx
  on public.media_jobs (parent_job_id)
  where parent_job_id is not null;
create index if not exists media_jobs_pill_id_idx
  on public.media_jobs (pill_id)
  where pill_id is not null;
create index if not exists media_jobs_signal_id_idx
  on public.media_jobs (signal_id)
  where signal_id is not null;
create index if not exists media_jobs_heat_score_id_idx
  on public.media_jobs (heat_score_id)
  where heat_score_id is not null;
create index if not exists media_jobs_clip_id_idx
  on public.media_jobs (clip_id)
  where clip_id is not null;
create index if not exists media_jobs_entity_ids_gin_idx
  on public.media_jobs using gin (entity_ids);

-- ---------------------------------------------------------------------------
-- updated_at triggers (function created by the drama graph migration).
-- ---------------------------------------------------------------------------
drop trigger if exists heat_scores_set_updated_at on public.heat_scores;
create trigger heat_scores_set_updated_at
before update on public.heat_scores
for each row execute function private.set_updated_at();

drop trigger if exists media_jobs_set_updated_at on public.media_jobs;
create trigger media_jobs_set_updated_at
before update on public.media_jobs
for each row execute function private.set_updated_at();

-- ---------------------------------------------------------------------------
-- RLS: service-role only. No anon/authenticated policies.
-- ---------------------------------------------------------------------------
alter table public.drama_signals enable row level security;
alter table public.drama_signals force row level security;
alter table public.heat_scores enable row level security;
alter table public.heat_scores force row level security;
alter table public.media_jobs enable row level security;
alter table public.media_jobs force row level security;

drop policy if exists drama_signals_service_all on public.drama_signals;
create policy drama_signals_service_all
on public.drama_signals
for all
to service_role
using (true)
with check (true);

drop policy if exists heat_scores_service_all on public.heat_scores;
create policy heat_scores_service_all
on public.heat_scores
for all
to service_role
using (true)
with check (true);

drop policy if exists media_jobs_service_all on public.media_jobs;
create policy media_jobs_service_all
on public.media_jobs
for all
to service_role
using (true)
with check (true);

revoke all on public.drama_signals, public.heat_scores, public.media_jobs
from public, anon, authenticated;

grant select, insert, update, delete on public.drama_signals, public.heat_scores, public.media_jobs
to service_role;
