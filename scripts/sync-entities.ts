import { readFileSync } from "node:fs";
import {
  assertSeedShape,
  planEntitySync,
  redactString,
  type ExistingEntity,
  type SeedFile,
} from "../packages/core/src/index.ts";

const apply = process.argv.includes("--apply");
const seedFlag = process.argv.indexOf("--seed");
const seedPath =
  seedFlag >= 0 ? process.argv[seedFlag + 1] : "supabase/seed/entities-seed.json";

if (!seedPath) {
  throw new Error("missing value for --seed");
}

const seed = JSON.parse(readFileSync(seedPath, "utf8")) as SeedFile;
assertSeedShape(seed);

const supabaseUrl = process.env.SUPABASE_URL?.trim().replace(/\/$/, "") ?? "";
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ?? "";
const hasDatabase = Boolean(supabaseUrl && serviceKey);

const existing = hasDatabase ? await fetchExisting(supabaseUrl, serviceKey) : [];
const plan = planEntitySync(seed.entities, existing);

const summary = {
  mode: apply ? "apply" : "dry-run",
  database: hasDatabase ? "connected" : "not-connected",
  inserts: plan.inserts,
  updates: plan.updates,
  unchanged: plan.unchanged,
  changes: plan.items
    .filter((item) => item.op !== "unchanged")
    .map((item) => ({
      op: item.op,
      id: item.id,
      changed_fields: item.changed_fields,
    })),
};

console.log(JSON.stringify(summary, null, 2));

if (!apply) {
  console.log("Dry run only. Re-run with --apply to write public.entities.");
  process.exit(0);
}

if (!hasDatabase) {
  console.error("Refusing to apply without SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.");
  process.exit(1);
}

for (const item of plan.items) {
  if (item.op === "insert" && item.insert) {
    await writeRow(supabaseUrl, serviceKey, "POST", "/rest/v1/entities", item.insert);
  } else if (item.op === "update" && item.update) {
    await writeRow(
      supabaseUrl,
      serviceKey,
      "PATCH",
      `/rest/v1/entities?id=eq.${encodeURIComponent(item.id)}`,
      item.update,
    );
  }
}

console.log(`Applied ${plan.inserts} inserts and ${plan.updates} updates.`);

async function fetchExisting(url: string, key: string): Promise<ExistingEntity[]> {
  const response = await fetch(
    `${url}/rest/v1/entities?select=id,display_name,aliases,twitch_handles,monogram,tint,cutout_png_url,channel_label`,
    { headers: authHeaders(key) },
  );
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`entity read failed with status ${response.status}: ${redactString(text, [key]).slice(0, 300)}`);
  }
  return JSON.parse(text) as ExistingEntity[];
}

async function writeRow(
  url: string,
  key: string,
  method: "POST" | "PATCH",
  path: string,
  body: unknown,
): Promise<void> {
  const response = await fetch(`${url}${path}`, {
    method,
    headers: { ...authHeaders(key), "content-type": "application/json", prefer: "return=minimal" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(
      `entity write failed with status ${response.status}: ${redactString(text, [key]).slice(0, 300)}`,
    );
  }
}

function authHeaders(key: string): Record<string, string> {
  return { apikey: key, authorization: `Bearer ${key}` };
}
