import {
  PLATFORMS,
  SIGNAL_TYPES,
  type JsonObject,
  type NormalizedSignal,
  type Platform,
  type SignalType,
} from "./schema.js";

const PLATFORM_SET = new Set<string>(PLATFORMS);
const SIGNAL_SET = new Set<string>(SIGNAL_TYPES);

export class SignalValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignalValidationError";
  }
}

export function pairKey(entityA: string, entityB: string): string {
  if (!entityA || !entityB || entityA === entityB) {
    throw new SignalValidationError("a pair needs two distinct entity ids");
  }
  return entityA < entityB ? `${entityA}|${entityB}` : `${entityB}|${entityA}`;
}

export function splitPairKey(key: string): { entityA: string; entityB: string } {
  const [entityA, entityB, extra] = key.split("|");
  if (!entityA || !entityB || extra !== undefined || entityA >= entityB) {
    throw new SignalValidationError(`invalid pair_key: ${key}`);
  }
  return { entityA, entityB };
}

/** Stable idempotency key. Same logical event always hashes to the same string. */
export function buildDedupeKey(parts: {
  platform: Platform;
  signalType: SignalType;
  channelId?: string | null;
  subject: string;
}): string {
  const channel = (parts.channelId ?? "").trim().toLowerCase();
  const subject = parts.subject.trim().toLowerCase();
  if (!subject) {
    throw new SignalValidationError("dedupe subject is required");
  }
  return [parts.platform, parts.signalType, channel, subject].join(":");
}

export function stableHash(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function normalizeLogin(login: string | null | undefined): string | null {
  if (!login) return null;
  const trimmed = login.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

export function uniqueSorted(ids: readonly string[]): string[] {
  return [...new Set(ids.filter((id) => id.trim().length > 0))].sort();
}

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeSignal(input: {
  id?: string;
  platform: string;
  signal_type: string;
  channel_id?: string | null;
  channel_login?: string | null;
  entity_ids?: readonly string[];
  pair_key?: string | null;
  occurred_at: string;
  metrics?: unknown;
  evidence?: unknown;
  dedupe_key?: string;
  dedupe_subject?: string;
}): NormalizedSignal {
  if (!PLATFORM_SET.has(input.platform)) {
    throw new SignalValidationError(`unsupported platform: ${input.platform}`);
  }
  if (!SIGNAL_SET.has(input.signal_type)) {
    throw new SignalValidationError(`unsupported signal_type: ${input.signal_type}`);
  }
  if (Number.isNaN(Date.parse(input.occurred_at))) {
    throw new SignalValidationError("occurred_at must be an ISO timestamp");
  }
  if (!isObject(input.metrics ?? {})) {
    throw new SignalValidationError("metrics must be a JSON object");
  }
  if (!isObject(input.evidence ?? {})) {
    throw new SignalValidationError("evidence must be a JSON object");
  }
  const entityIds = uniqueSorted(input.entity_ids ?? []);
  let pair: string | null = input.pair_key ?? null;
  if (pair) {
    splitPairKey(pair);
  } else if (entityIds.length >= 2) {
    pair = pairKey(entityIds[0]!, entityIds[1]!);
  }
  const platform = input.platform as Platform;
  const signalType = input.signal_type as SignalType;
  const dedupe =
    input.dedupe_key ??
    buildDedupeKey({
      platform,
      signalType,
      channelId: input.channel_id ?? null,
      subject: input.dedupe_subject ?? `${input.occurred_at}`,
    });
  return {
    ...(input.id ? { id: input.id } : {}),
    platform,
    signal_type: signalType,
    channel_id: input.channel_id?.trim() ? input.channel_id.trim() : null,
    channel_login: normalizeLogin(input.channel_login),
    entity_ids: entityIds,
    pair_key: pair,
    occurred_at: new Date(input.occurred_at).toISOString(),
    metrics: (input.metrics ?? {}) as JsonObject,
    evidence: (input.evidence ?? {}) as JsonObject,
    dedupe_key: dedupe,
  };
}

export function mergeByDedupeKey<T extends { dedupe_key: string }>(
  existingKeys: readonly string[],
  incoming: readonly T[],
): { fresh: T[]; duplicates: T[] } {
  const seen = new Set(existingKeys);
  const fresh: T[] = [];
  const duplicates: T[] = [];
  for (const item of incoming) {
    if (seen.has(item.dedupe_key)) {
      duplicates.push(item);
      continue;
    }
    seen.add(item.dedupe_key);
    fresh.push(item);
  }
  return { fresh, duplicates };
}
