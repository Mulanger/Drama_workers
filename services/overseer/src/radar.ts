import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { VideoSource } from "./config.js";
import { changesForWrite, postRevalidate, type RevalidateChange } from "./revalidate.js";
import { readiness, type WorkerProbe } from "./probes.js";

export interface RadarSnapshot {
  generated_at: string;
  signals: { id: string; signal_type: string; channel_login: string | null; occurred_at: string; dedupe_key: string }[];
  heat: { pair_key: string; score: number; triggered: boolean; window_end: string }[];
  ring4: { entity_id: string; watch_started_at: string; watch_expires_at: string; reason: string }[];
  jobs: { id: string; status: string; attempts: number; max_attempts: number; last_error: string | null; job_type: string }[];
  workers: WorkerProbe[];
  spend: { day: string; spent_usd: number; cap_usd: number; breaker_open: boolean };
}

export interface RadarDeps {
  token: string;
  videoSource: VideoSource;
  loadSnapshot: () => Promise<RadarSnapshot> | RadarSnapshot;
  publish?: (change: RevalidateChange) => Promise<{ ok: boolean; status: number }>;
  port?: number;
}

const sessions = new Map<string, number>();

export function secretEquals(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length === 0 || b.length === 0) return false;
  if (a.length !== b.length) {
    timingSafeEqual(a, a);
    return false;
  }
  return timingSafeEqual(a, b);
}

export function isAuthorized(headers: IncomingMessage["headers"], token: string): boolean {
  const authorization = headerValue(headers.authorization);
  if (authorization?.startsWith("Bearer ")) {
    return secretEquals(authorization.slice("Bearer ".length).trim(), token);
  }
  if (authorization?.startsWith("Basic ")) {
    const decoded = Buffer.from(authorization.slice("Basic ".length).trim(), "base64").toString("utf8");
    const password = decoded.slice(decoded.indexOf(":") + 1);
    return secretEquals(password, token);
  }
  const cookie = headerValue(headers.cookie);
  const session = readCookie(cookie, "radar_session");
  if (!session) return false;
  const expiry = sessions.get(session);
  if (!expiry || expiry < Date.now()) {
    sessions.delete(session);
    return false;
  }
  return true;
}

export function startRadarServer(deps: RadarDeps): Promise<{ server: Server; port: number }> {
  const server = createServer((request, response) => {
    void handle(request, response, deps).catch(() => {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "internal_error" }));
    });
  });
  const port = deps.port ?? 0;
  return new Promise((resolve) => {
    server.listen(port, "0.0.0.0", () => {
      const address = server.address();
      const bound = address && typeof address !== "string" ? address.port : port;
      resolve({ server, port: bound });
    });
  });
}

async function handle(request: IncomingMessage, response: ServerResponse, deps: RadarDeps): Promise<void> {
  const url = new URL(request.url ?? "/", "http://overseer.local");
  if (request.method === "GET" && url.pathname === "/healthz") {
    json(response, 200, { ok: true });
    return;
  }
  if (request.method === "GET" && url.pathname === "/readyz") {
    const snapshot = await deps.loadSnapshot();
    const ready = readiness(deps.videoSource, snapshot.workers);
    json(response, ready.ready ? 200 : 503, { ready: ready.ready, video_source: deps.videoSource });
    return;
  }
  if (request.method === "GET" && url.pathname === "/radar") {
    if (!isAuthorized(request.headers, deps.token)) {
      html(response, 200, loginPage());
      return;
    }
    const snapshot = await deps.loadSnapshot();
    html(response, 200, dashboardPage(snapshot));
    return;
  }
  if (request.method === "POST" && url.pathname === "/radar/login") {
    const body = await readBody(request);
    const token = readToken(body, request.headers["content-type"]);
    if (!secretEquals(token, deps.token)) {
      html(response, 401, loginPage());
      return;
    }
    const session = randomBytes(24).toString("hex");
    sessions.set(session, Date.now() + 12 * 60 * 60 * 1000);
    response.writeHead(302, {
      location: "/radar",
      "set-cookie": `radar_session=${session}; HttpOnly; SameSite=Lax; Path=/`,
    });
    response.end();
    return;
  }
  if (url.pathname === "/api/radar/snapshot") {
    if (!isAuthorized(request.headers, deps.token)) {
      json(response, 401, { error: "unauthorized" });
      return;
    }
    json(response, 200, await deps.loadSnapshot());
    return;
  }
  if (request.method === "POST" && url.pathname === "/api/publish-notify") {
    if (!isAuthorized(request.headers, deps.token)) {
      json(response, 401, { error: "unauthorized" });
      return;
    }
    const body = JSON.parse(await readBody(request)) as { table?: string; id?: string; slug?: string };
    if (!body.table || !body.id) {
      json(response, 400, { error: "table and id are required" });
      return;
    }
    const changes = changesForWrite(body.table, body.id, body.slug);
    if (!deps.publish || changes.length === 0) {
      json(response, 202, { sent: false });
      return;
    }
    const result = await deps.publish(changes[0]!);
    json(response, result.ok ? 200 : 502, { sent: result.ok, status: result.status });
    return;
  }
  json(response, 404, { error: "not_found" });
}

export function loginPage(): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Radar</title></head><body data-page="login"><main><h1>Radar</h1><p>Private operations view.</p><form method="post" action="/radar/login"><label>Admin token <input type="password" name="token" autocomplete="current-password"></label><button type="submit">Sign in</button></form></main></body></html>`;
}

export function dashboardPage(snapshot: RadarSnapshot): string {
  const rows = snapshot.signals
    .map(
      (signal) =>
        `<tr><td>${escapeHtml(signal.signal_type)}</td><td>${escapeHtml(signal.channel_login ?? "")}</td><td>${escapeHtml(signal.occurred_at)}</td></tr>`,
    )
    .join("");
  const heat = snapshot.heat
    .map(
      (score) =>
        `<tr><td>${escapeHtml(score.pair_key)}</td><td>${escapeHtml(String(score.score))}</td><td>${score.triggered ? "yes" : "no"}</td></tr>`,
    )
    .join("");
  const watches = snapshot.ring4
    .map(
      (watch) =>
        `<tr><td>${escapeHtml(watch.entity_id)}</td><td>${escapeHtml(watch.watch_expires_at)}</td><td>${escapeHtml(watch.reason)}</td></tr>`,
    )
    .join("");
  const jobs = snapshot.jobs
    .map(
      (job) =>
        `<tr><td>${escapeHtml(job.id)}</td><td>${escapeHtml(job.status)}</td><td>${job.attempts}/${job.max_attempts}</td><td>${escapeHtml(job.last_error ?? "")}</td></tr>`,
    )
    .join("");
  const workers = snapshot.workers
    .map((worker) => `<li>${escapeHtml(worker.name)}: ${worker.ok ? "up" : "down"} (${escapeHtml(worker.detail)})</li>`)
    .join("");
  return `<!doctype html><html><head><meta charset="utf-8"><title>Radar</title></head><body data-page="radar"><main><h1>Radar</h1><section><h2>Spend</h2><p>Day ${escapeHtml(snapshot.spend.day)}: $${snapshot.spend.spent_usd.toFixed(2)} of $${snapshot.spend.cap_usd.toFixed(2)}. Breaker ${snapshot.spend.breaker_open ? "open" : "closed"}.</p></section><section><h2>Workers</h2><ul>${workers}</ul></section><section><h2>Ring 4 watches</h2><table><tbody>${watches}</tbody></table></section><section><h2>Heat</h2><table><tbody>${heat}</tbody></table></section><section><h2>Signals</h2><table><tbody>${rows}</tbody></table></section><section><h2>Media jobs</h2><table><tbody>${jobs}</tbody></table></section></main></body></html>`;
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function html(response: ServerResponse, status: number, body: string): void {
  response.writeHead(status, { "content-type": "text/html; charset=utf-8" });
  response.end(body);
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return null;
}

function readToken(body: string, contentType: string | undefined): string {
  if (contentType?.includes("application/json")) {
    const parsed = JSON.parse(body) as { token?: string };
    return parsed.token ?? "";
  }
  return new URLSearchParams(body).get("token") ?? "";
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

export async function notifySite(
  fetchImpl: typeof fetch,
  siteOrigin: string,
  secret: string,
  table: string,
  id: string,
  slug?: string,
): Promise<{ sent: boolean; status: number }> {
  const changes = changesForWrite(table, id, slug);
  if (changes.length === 0) return { sent: false, status: 204 };
  const result = await postRevalidate(fetchImpl, siteOrigin, secret, changes);
  return { sent: true, status: result.status };
}
