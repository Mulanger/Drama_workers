import type { VideoSource } from "./config.js";

export interface WorkerProbe {
  name: string;
  ok: boolean;
  detail: string;
}

export async function probeHealth(
  name: string,
  url: string,
  fetchImpl: typeof fetch,
): Promise<WorkerProbe> {
  try {
    const response = await fetchImpl(url);
    return { name, ok: response.ok, detail: response.ok ? "ok" : `status ${response.status}` };
  } catch {
    return { name, ok: false, detail: "unreachable" };
  }
}

export function readiness(videoSource: VideoSource, probes: readonly WorkerProbe[]): { ready: boolean } {
  if (videoSource === "twitch_embed") return { ready: true };
  return { ready: probes.some((probe) => probe.name === "bot-b" && probe.ok) };
}
