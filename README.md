# receipts. workers

Backend workers for the receipts. desk. Bot A listens to Twitch and scores heat. Bot B downloads and transcribes public video with no credentials of its own. The Overseer dispatches that work, tracks spend, and serves the private Radar dashboard.

The site tables (`entities`, `drama_pills`, `clips`, `articles`, `timeline_events`, and the join table) already live in Supabase project `lcfkyymjrzsglkgxbkva`. `drama_pills.embedding` is `vector(1536)`. This repo adds the worker tables and the processes that write them.

## Architecture

```
Twitch Helix + EventSub
        |
        v
     Bot A  ---- writes ---->  drama_signals, heat_scores
  (Twitch + service role)
        |
        |  heat >= 60, when VIDEO_SOURCE=self_hosted
        v
   Overseer  -- presigns staging/ PUT (60 min) -->  Bot B
  (service role, R2,             public URL only        |
   revalidate, radar)                                  | yt-dlp, ffmpeg, faster-whisper
        |                                              v
        +---- records media_jobs              presigned PUT, then wipe temp files
        |
        +---- POST /api/revalidate on the site
        |
        +---- Radar (token required)
```

Platform adapters live in `@receipts/core`. v1 runs Twitch. Kick, YouTube, X, and Reddit are registered and disabled, so a later listener can emit the same `NormalizedSignal` values without a schema change. Heat scoring never branches on the platform.

Editorial roles (Lore Keeper, Context Sniper, Beat Writer, Fact-Check Guard, Timeline Historian) are Grok Bot teammates outside this repo. Nothing here calls a paid LLM API. `LocalHashEmbedding` is a deterministic 1536-dimension placeholder for local tests; it is not a semantic model.

## Security boundaries

| Process | Credentials | Must not have |
| --- | --- | --- |
| Bot A `services/bot-a` | `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET`, optional `TWITCH_USER_ACCESS_TOKEN`, Supabase `service_role` | R2 keys, media binaries |
| Bot B `services/bot-b` | None. Startup throws if Supabase, Twitch, R2, AWS, Vault, database, revalidate, or radar variables are set. | Any secret, database client, or cloud credential |
| Overseer `services/overseer` | Supabase `service_role`, R2 signing keys, `REVALIDATE_SECRET`, `RADAR_ADMIN_TOKEN` | Twitch tokens are ignored if they are present in the environment |

Bot B accepts a public `https` URL plus presigned PUT URLs. Upload URLs must be SigV4, sit under `staging/`, and expire within 60 minutes. Private, loopback, and link-local hosts are rejected. Each job gets a temp directory that is deleted in a `finally` block on success and on failure. Presigned URLs are not written to `media_jobs`.

`drama_signals`, `heat_scores`, and `media_jobs` enable and force row level security. Only `service_role` can read or write them. The migration is `supabase/migrations/002_workers_tables.sql` (safe to re-run; it does not grant `anon` or `authenticated`).

Logs pass through a redactor that strips configured secrets, bearer tokens, and `X-Amz-Signature` / `X-Amz-Credential` query values.

## Heat and rings

Default Twitch weights (configurable on the heat config object):

| Signal | Weight | Cap (2×) |
| --- | --- | --- |
| chat message sample | 0 | 0 |
| stream offline / online | 1 / 2 | 2 / 4 |
| clip created | 5 | 10 |
| category change | 8 | 16 |
| chat mode change | 12 | 24 |
| chat spike | 15 | 30 |
| cross-channel echo | 18 | 36 |
| title change | 20 | 40 |
| rival name burst | 25 | 50 |
| clip fast rising | 30 | 60 |

A pair triggers at **60**. The threshold does not move. Feedback tunes the weights of the rules that contributed:

- `false_alarm` multiplies those weights by 0.9
- `looks_real` multiplies them by 1.05
- each weight stays between 50% and 150% of its default

Known rivals (from the seed) multiply the pair score by 1.15. Channel-local signals such as a title change attach to that creator's rival pairs.

Rings:

- Ring 1–3 come from the seed and do not expire. The shipped seed places all 60 creators on ring 1.
- A `rival_name_burst` or `cross_channel_echo` that names someone who is not already watched opens **ring 4** for 48 hours from that mention. Later mentions do not extend the window.
- A trigger while ring 4 is still active promotes that entity to ring 3.
- `looks_real` promotes ring 3 to ring 2. `false_alarm` drops a heat-triggered ring 3 watch. Seed rings stay.
- At exactly `started + 48h` the ring 4 watch is gone. Bot A starts from the seed on boot and folds new signals in memory. Radar replays stored signals and heat rows, so the dashboard still shows ring 4 watches after a restart.

Bot A polls Helix Get Streams every 60 seconds and Get Clips every 5 minutes. The same logical event always produces the same `dedupe_key`, and inserts use `ON CONFLICT (dedupe_key) DO NOTHING`. If `TWITCH_USER_ACCESS_TOKEN` is unset, Bot A logs a fixed warning and keeps polling. It does not open an EventSub socket. With a token, it subscribes to `channel.chat.message` and `channel.chat_settings.update` over the EventSub WebSocket.

## Media jobs

`VIDEO_SOURCE` defaults to `twitch_embed`. In that mode the Overseer does not call Bot B and does not mint upload URLs. Set `self_hosted` to dispatch `fetch_and_transcribe` / `render` jobs.

A job may be attempted at most 3 times (`media_jobs.max_attempts` is constrained to 1–3). The third failure sets `escalated` and POSTs to `ALERT_WEBHOOK_URL` when that variable is set. Attempts are not consumed when the daily spend cap blocks a dispatch.

Spend is counted per UTC day from dispatched, running, succeeded, failed, and escalated jobs. A dispatch that would pass `DAILY_SPEND_CAP_USD` is refused and the breaker stays open until the next UTC day. Cancelled embed-mode jobs do not count.

When a pill, timeline event, clip, or article is published, the Overseer calls `POST {SITE_ORIGIN}/api/revalidate` with both `Authorization: Bearer $REVALIDATE_SECRET` and `x-revalidate-secret: $REVALIDATE_SECRET`. `POST /api/publish-notify` on the Overseer (Radar token required) is the hook for that call. Other tables are ignored.

## Radar

`http://localhost:8080/radar` is the private dashboard: recent signals, heat, active ring 4 watches, media jobs (including retries and escalations), worker health, and the daily spend cap.

Unauthenticated calls to `/api/radar/snapshot` return 401 and do not load data. The login page itself contains no rows. Access is granted by:

- `Authorization: Bearer $RADAR_ADMIN_TOKEN`
- HTTP Basic auth, with the token as the password
- a session cookie from `POST /radar/login`

`/healthz` is liveness. `/readyz` is readiness. In `self_hosted` mode the Overseer is not ready unless Bot B is healthy.

## Local setup

```bash
cp .env.example .env
# fill Bot A and Overseer values. Leave Bot B's process without those variables.

npm ci
npm run lint
npm run typecheck
npm test

python3 -m venv services/bot-b/.venv
services/bot-b/.venv/bin/pip install -r services/bot-b/requirements.txt -r services/bot-b/requirements-dev.txt
( cd services/bot-b && .venv/bin/ruff check app tests && .venv/bin/mypy app && .venv/bin/pytest )
```

Seed sync is dry-run unless you pass `--apply`. A dry run with no database credentials prints the 60 inserts it would send. With credentials it diffs `public.entities` and still does not write. Updates never overwrite `monogram`, `tint`, or `cutout_png_url`.

```bash
npm run sync-entities
npm run sync-entities -- --apply
```

Docker:

```bash
docker compose up --build
```

Bot A listens on 8081, Bot B on 8082, the Overseer on 8080. Bot B's compose service has no `env_file`.

## Deployment

Build the three Dockerfiles from the repo root and run them as separate services on Render, Fly, a VPS, or any other host that can run a container. Point them at each other with `BOT_B_URL` and `BOT_A_HEALTH_URL`.

- Give Bot A only Twitch and Supabase variables.
- Give the Overseer Supabase, R2, the revalidate secret, and the radar token.
- Give Bot B only `PORT`, `WHISPER_MODEL`, `WHISPER_CACHE`, and `TEMP_ROOT`. If a secret is injected, the process exits on startup.
- Do not publish Bot B on a public interface. The Overseer should be the only caller, and Radar should stay behind the admin token.
- Apply `supabase/migrations/002_workers_tables.sql` before the first boot if those tables are not already present. Then run the entity sync.

`services/bot-b/requirements-media.txt` installs `yt-dlp` and `faster-whisper` inside the Bot B image only. The Bot A image does not install them, and the Bot A package does not depend on them.

## Layout

```
packages/core            signals, heat, rings, seed planner, local embedding
services/bot-a           Twitch listener and heat runner
services/bot-b           zero-key FastAPI media worker
services/overseer        dispatch, spend cap, revalidate, radar
supabase/migrations      worker tables
supabase/seed            verified 60-creator seed
scripts/sync-entities.ts dry-run entity sync
```

## Tests

`npm test` covers heat scoring, the threshold at 60, ring transitions, the 48-hour ring 4 expiry, feedback tuning, dedupe keys, and Twitch normalization. Overseer tests cover the 3-attempt escalation, the spend breaker, the revalidate client, presigned staging URLs, and the Radar auth guard. Bot B tests cover the zero-key startup check, presigned URL rules, and temp-directory cleanup on success and failure.
