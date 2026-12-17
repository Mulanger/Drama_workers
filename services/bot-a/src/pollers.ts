import {
  classifyClips,
  diffStreamSnapshots,
  type ClipSnapshot,
  type NormalizedSignal,
  type StreamSnapshot,
} from "@receipts/core";
import type { HelixApi } from "./helix.js";

export interface PollState {
  previousStreams: StreamSnapshot[];
  seenCreated: Set<string>;
  seenFastRising: Set<string>;
}

export function emptyPollState(): PollState {
  return { previousStreams: [], seenCreated: new Set(), seenFastRising: new Set() };
}

export async function pollStreamsOnce(input: {
  helix: HelixApi;
  userIds: string[];
  entityIdByUserId: ReadonlyMap<string, string>;
  state: PollState;
  occurredAt: string;
}): Promise<NormalizedSignal[]> {
  const current = await input.helix.getStreamsByUserIds(input.userIds);
  const signals = diffStreamSnapshots({
    previous: input.state.previousStreams,
    current,
    entityIdByUserId: input.entityIdByUserId,
    occurredAt: input.occurredAt,
  });
  input.state.previousStreams = current;
  return signals;
}

export async function pollClipsOnce(input: {
  helix: HelixApi;
  userIds: string[];
  entityIdByUserId: ReadonlyMap<string, string>;
  state: PollState;
  startedAtIso: string;
  occurredAt: string;
  fastRisingViews: number;
}): Promise<NormalizedSignal[]> {
  const signals: NormalizedSignal[] = [];
  for (const userId of input.userIds) {
    const clips: ClipSnapshot[] = await input.helix.getClips(userId, input.startedAtIso);
    const classified = classifyClips({
      clips,
      seenCreated: input.state.seenCreated,
      seenFastRising: input.state.seenFastRising,
      entityIdByUserId: input.entityIdByUserId,
      fastRisingViews: input.fastRisingViews,
      occurredAt: input.occurredAt,
    });
    input.state.seenCreated = classified.seenCreated;
    input.state.seenFastRising = classified.seenFastRising;
    signals.push(...classified.signals);
  }
  return signals;
}
