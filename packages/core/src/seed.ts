import { TINTS, type EntityWrite, type Tint } from "./schema.js";
import type { AliasEntry } from "./twitch.js";

export interface SeedAltChannel {
  twitch_login: string;
  twitch_user_id: string;
  display_name?: string;
  profile_image_url?: string;
}

export interface SeedEntity {
  canonical_id: string;
  display_name: string;
  twitch_login: string;
  twitch_user_id: string;
  profile_image_url?: string;
  broadcaster_type?: string;
  alt_channels?: SeedAltChannel[];
  aliases: string[];
  circle?: string;
  org_mates?: string[];
  rivals?: string[];
  ring?: number;
}

export interface SeedFile {
  generated_at?: string;
  source?: string;
  platform?: string;
  count: number;
  entities: SeedEntity[];
}

export interface ExistingEntity {
  id: string;
  display_name: string;
  aliases: string[];
  twitch_handles: string[];
  monogram?: string;
  tint?: string;
  cutout_png_url?: string | null;
  channel_label?: string;
}

export interface SyncPlanItem {
  op: "insert" | "update" | "unchanged";
  id: string;
  changed_fields: string[];
  insert: EntityWrite | null;
  update: {
    display_name?: string;
    aliases?: string[];
    twitch_handles?: string[];
  } | null;
}

export interface SyncPlan {
  inserts: number;
  updates: number;
  unchanged: number;
  items: SyncPlanItem[];
}

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function monogramFromDisplayName(displayName: string): string {
  const letters = displayName.normalize("NFKD").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  if (letters.length === 0) return "X";
  return letters.slice(0, 3);
}

export function tintFromId(id: string): Tint {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i += 1) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return TINTS[(hash >>> 0) % TINTS.length] ?? "clay";
}

function cleanList(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const next = value.trim().toLowerCase();
    if (!next || seen.has(next)) continue;
    seen.add(next);
    out.push(next);
  }
  return out;
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const left = [...a].map((value) => value.toLowerCase()).sort();
  const right = [...b].map((value) => value.toLowerCase()).sort();
  return left.every((value, index) => value === right[index]);
}

export function twitchHandlesFor(entity: SeedEntity): string[] {
  return cleanList([
    entity.twitch_login,
    ...(entity.alt_channels ?? []).map((alt) => alt.twitch_login),
  ]);
}

export function entityWriteFor(entity: SeedEntity): EntityWrite {
  if (!ID_RE.test(entity.canonical_id)) {
    throw new Error(`entity id is not valid for public.entities: ${entity.canonical_id}`);
  }
  const displayName = entity.display_name.trim();
  if (!displayName) throw new Error(`missing display_name for ${entity.canonical_id}`);
  return {
    id: entity.canonical_id,
    display_name: displayName,
    aliases: cleanList(entity.aliases ?? []),
    twitch_handles: twitchHandlesFor(entity),
    kick_handles: [],
    yt_channel_ids: [],
    x_handles: [],
    cutout_png_url: null,
    monogram: monogramFromDisplayName(displayName),
    tint: tintFromId(entity.canonical_id),
    channel_label: "Twitch",
    is_test_data: false,
  };
}

/**
 * Dry-run planner. Updates never rewrite monogram, tint, or cutout_png_url,
 * which the site already assigned. Inserts fill those required columns.
 */
export function planEntitySync(
  seed: readonly SeedEntity[],
  existing: readonly ExistingEntity[],
): SyncPlan {
  const byId = new Map(existing.map((row) => [row.id, row]));
  const items: SyncPlanItem[] = [];
  for (const entity of seed) {
    const write = entityWriteFor(entity);
    const current = byId.get(write.id);
    if (!current) {
      items.push({
        op: "insert",
        id: write.id,
        changed_fields: ["insert"],
        insert: write,
        update: null,
      });
      continue;
    }
    const changed: string[] = [];
    const update: NonNullable<SyncPlanItem["update"]> = {};
    if (current.display_name !== write.display_name) {
      changed.push("display_name");
      update.display_name = write.display_name;
    }
    if (!sameSet(current.aliases ?? [], write.aliases)) {
      changed.push("aliases");
      update.aliases = write.aliases;
    }
    if (!sameSet(current.twitch_handles ?? [], write.twitch_handles)) {
      changed.push("twitch_handles");
      update.twitch_handles = write.twitch_handles;
    }
    items.push({
      op: changed.length === 0 ? "unchanged" : "update",
      id: write.id,
      changed_fields: changed,
      insert: null,
      update: changed.length === 0 ? null : update,
    });
  }
  return {
    inserts: items.filter((item) => item.op === "insert").length,
    updates: items.filter((item) => item.op === "update").length,
    unchanged: items.filter((item) => item.op === "unchanged").length,
    items,
  };
}

export function assertSeedShape(seed: SeedFile): void {
  if (!Array.isArray(seed.entities) || seed.entities.length !== seed.count) {
    throw new Error(
      `seed count ${seed.count} does not match entities array (${seed.entities?.length ?? 0})`,
    );
  }
  const ids = new Set<string>();
  for (const entity of seed.entities) {
    if (ids.has(entity.canonical_id)) {
      throw new Error(`duplicate canonical_id ${entity.canonical_id}`);
    }
    ids.add(entity.canonical_id);
    entityWriteFor(entity);
    if (!entity.twitch_user_id || !entity.twitch_login) {
      throw new Error(`missing twitch identity for ${entity.canonical_id}`);
    }
  }
}

export function userIdIndex(entities: readonly SeedEntity[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const entity of entities) {
    map.set(entity.twitch_user_id, entity.canonical_id);
    for (const alt of entity.alt_channels ?? []) {
      map.set(alt.twitch_user_id, entity.canonical_id);
    }
  }
  return map;
}

export function aliasEntries(entities: readonly SeedEntity[]): AliasEntry[] {
  const entries: AliasEntry[] = [];
  for (const entity of entities) {
    for (const alias of entity.aliases ?? []) {
      entries.push({ entityId: entity.canonical_id, alias });
    }
    entries.push({ entityId: entity.canonical_id, alias: entity.display_name });
    entries.push({ entityId: entity.canonical_id, alias: entity.twitch_login });
  }
  return entries;
}

export function rivalsFromSeed(entities: readonly SeedEntity[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const entity of entities) {
    map.set(entity.canonical_id, [...(entity.rivals ?? [])]);
  }
  return map;
}

export function ringAssignments(
  entities: readonly SeedEntity[],
): { entityId: string; ring: 1 | 2 | 3 }[] {
  const assignments: { entityId: string; ring: 1 | 2 | 3 }[] = [];
  for (const entity of entities) {
    const ring = entity.ring ?? 1;
    if (ring === 1 || ring === 2 || ring === 3) {
      assignments.push({ entityId: entity.canonical_id, ring });
    }
  }
  return assignments;
}
