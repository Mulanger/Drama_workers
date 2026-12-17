import { REVALIDATE_TABLES, type RevalidateTable } from "@receipts/core";

export interface RevalidateChange {
  table: RevalidateTable;
  id: string;
  slug?: string;
}

const TABLE_SET = new Set<string>(REVALIDATE_TABLES);

export function isRevalidateTable(table: string): table is RevalidateTable {
  return TABLE_SET.has(table);
}

export function buildRevalidateCall(
  siteOrigin: string,
  secret: string,
  changes: readonly RevalidateChange[],
): { url: string; init: RequestInit } {
  return {
    url: `${siteOrigin.replace(/\/$/, "")}/api/revalidate`,
    init: {
      method: "POST",
      headers: {
        authorization: `Bearer ${secret}`,
        "x-revalidate-secret": secret,
        "content-type": "application/json",
      },
      body: JSON.stringify({ source: "overseer", changes }),
    },
  };
}

export async function postRevalidate(
  fetchImpl: typeof fetch,
  siteOrigin: string,
  secret: string,
  changes: readonly RevalidateChange[],
): Promise<{ ok: boolean; status: number }> {
  if (changes.length === 0) return { ok: true, status: 204 };
  const call = buildRevalidateCall(siteOrigin, secret, changes);
  const response = await fetchImpl(call.url, call.init);
  return { ok: response.ok, status: response.status };
}

export function changesForWrite(table: string, id: string, slug?: string): RevalidateChange[] {
  if (!isRevalidateTable(table)) return [];
  return [slug ? { table, id, slug } : { table, id }];
}
