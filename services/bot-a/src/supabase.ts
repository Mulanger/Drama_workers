import {
  isUuid,
  redactString,
  toDramaSignalInsert,
  toHeatScoreInsert,
  type DramaSignalInsert,
  type HeatScoreDraft,
} from "@receipts/core";

export interface SignalStore {
  insertSignals(rows: DramaSignalInsert[]): Promise<{ id: string; dedupe_key: string }[]>;
  upsertHeat(rows: HeatScoreDraft[]): Promise<void>;
  markSignalsProcessed(ids: string[], at: string): Promise<void>;
}

export function createSignalStore(opts: {
  supabaseUrl: string;
  serviceRoleKey: string;
  fetchImpl?: typeof fetch;
}): SignalStore {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const base = `${opts.supabaseUrl.replace(/\/$/, "")}/rest/v1`;

  async function request(path: string, init: RequestInit): Promise<unknown> {
    const headers = new Headers(init.headers);
    headers.set("apikey", opts.serviceRoleKey);
    headers.set("authorization", `Bearer ${opts.serviceRoleKey}`);
    headers.set("content-type", "application/json");
    const response = await fetchImpl(`${base}${path}`, { ...init, headers });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(
        `supabase ${response.status} ${redactString(text, [opts.serviceRoleKey]).slice(0, 300)}`,
      );
    }
    return text ? (JSON.parse(text) as unknown) : null;
  }

  return {
    async insertSignals(rows) {
      if (rows.length === 0) return [];
      const body = rows.map((row) => toDramaSignalInsert(row));
      const inserted = await request("/drama_signals?on_conflict=dedupe_key", {
        method: "POST",
        headers: { prefer: "resolution=ignore-duplicates,return=representation" },
        body: JSON.stringify(body),
      });
      if (!Array.isArray(inserted)) return [];
      return inserted.flatMap((row) => {
        if (!row || typeof row !== "object") return [];
        const record = row as { id?: unknown; dedupe_key?: unknown };
        if (typeof record.id !== "string" || typeof record.dedupe_key !== "string") return [];
        return [{ id: record.id, dedupe_key: record.dedupe_key }];
      });
    },
    async upsertHeat(rows) {
      if (rows.length === 0) return;
      const body = rows.map((row) => toHeatScoreInsert(row));
      await request("/heat_scores?on_conflict=pair_key,window_end", {
        method: "POST",
        headers: { prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify(body),
      });
    },
    async markSignalsProcessed(ids, at) {
      if (ids.length === 0) return;
      if (!ids.every((id) => isUuid(id))) {
        throw new Error("refusing to mark signals processed with a non-uuid id");
      }
      await request(`/drama_signals?id=in.(${ids.join(",")})`, {
        method: "PATCH",
        headers: { prefer: "return=minimal" },
        body: JSON.stringify({ processed_at: at }),
      });
    },
  };
}
