import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  EMBEDDING_DIMENSIONS,
  LocalHashEmbedding,
  assertSeedShape,
  entityWriteFor,
  monogramFromDisplayName,
  planEntitySync,
  type SeedFile,
} from "../src/index.js";

const seedPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../supabase/seed/entities-seed.json",
);
const seed = JSON.parse(readFileSync(seedPath, "utf8")) as SeedFile;

describe("entity seed sync", () => {
  it("accepts the verified 60 creator seed", () => {
    expect(seed.count).toBe(60);
    assertSeedShape(seed);
    const ids = new Set(seed.entities.map((entity) => entity.canonical_id));
    for (const entity of seed.entities) {
      for (const rival of entity.rivals ?? []) expect(ids.has(rival)).toBe(true);
      for (const mate of entity.org_mates ?? []) expect(ids.has(mate)).toBe(true);
    }
    const asmongold = seed.entities.find((entity) => entity.canonical_id === "ent_asmongold");
    expect(asmongold?.alt_channels?.map((alt) => alt.twitch_login)).toContain("zackrawrr");
  });

  it("plans inserts with required monogram and tint, and preserves them on update", () => {
    const sample = seed.entities[0]!;
    const write = entityWriteFor(sample);
    expect(write.monogram).toBe(monogramFromDisplayName(sample.display_name));
    expect(write.monogram.length).toBeGreaterThanOrEqual(1);
    expect(write.monogram.length).toBeLessThanOrEqual(4);
    expect([
      "clay",
      "periwinkle",
      "sage",
      "lilac",
      "sand",
      "mint",
      "stone",
      "fog",
      "ash",
    ]).toContain(write.tint);
    expect(write.channel_label).toBe("Twitch");
    expect(write.is_test_data).toBe(false);
    expect(write.twitch_handles[0]).toBe(sample.twitch_login.toLowerCase());

    const empty = planEntitySync([sample], []);
    expect(empty.inserts).toBe(1);
    expect(empty.items[0]?.insert?.monogram).toBe(write.monogram);

    const same = planEntitySync([sample], [
      {
        id: sample.canonical_id,
        display_name: write.display_name,
        aliases: write.aliases,
        twitch_handles: [...write.twitch_handles].reverse(),
        monogram: "KEEP",
        tint: "clay",
      },
    ]);
    expect(same.unchanged).toBe(1);
    expect(same.items[0]?.update).toBeNull();

    const renamed = planEntitySync([sample], [
      {
        id: sample.canonical_id,
        display_name: "Different",
        aliases: write.aliases,
        twitch_handles: write.twitch_handles,
        monogram: "KEEP",
        tint: "clay",
      },
    ]);
    expect(renamed.updates).toBe(1);
    expect(renamed.items[0]?.update).toEqual({ display_name: write.display_name });
    expect(JSON.stringify(renamed.items[0]?.update)).not.toContain("KEEP");
    expect(renamed.items[0]?.insert).toBeNull();
  });
});

describe("local embedding", () => {
  it("returns a deterministic 1536-d vector with no network call", async () => {
    const embedder = new LocalHashEmbedding();
    expect(embedder.dimensions).toBe(EMBEDDING_DIMENSIONS);
    const first = await embedder.embed("xqc responded to hasan");
    const second = await embedder.embed("xqc responded to hasan");
    const other = await embedder.embed("a different sentence");
    expect(first).toHaveLength(1536);
    expect(first).toEqual(second);
    expect(first).not.toEqual(other);
    const norm = Math.sqrt(first.reduce((sum, value) => sum + value * value, 0));
    expect(norm).toBeCloseTo(1, 6);
  });
});
