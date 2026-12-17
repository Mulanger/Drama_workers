import type { Platform } from "./schema.js";

/**
 * Platform listeners normalize vendor payloads into NormalizedSignal.
 * v1 enables Twitch only. Kick, YouTube, X, and Reddit stay registered so a
 * later adapter can be dropped in without changing the heat engine or tables.
 */
export interface PlatformAdapter {
  readonly platform: Platform;
  readonly enabled: boolean;
  describe(): { platform: Platform; enabled: boolean; v1: boolean };
}

export class TwitchAdapter implements PlatformAdapter {
  readonly platform = "twitch" as const;
  readonly enabled = true;
  describe(): { platform: Platform; enabled: boolean; v1: boolean } {
    return { platform: this.platform, enabled: true, v1: true };
  }
}

export class DisabledPlatformAdapter implements PlatformAdapter {
  readonly enabled = false;
  constructor(readonly platform: Exclude<Platform, "twitch">) {}
  describe(): { platform: Platform; enabled: boolean; v1: boolean } {
    return { platform: this.platform, enabled: false, v1: false };
  }
  start(): never {
    throw new Error(
      `${this.platform} adapter is reserved for a later version and is not enabled`,
    );
  }
}

export function createV1Registry(): Map<Platform, PlatformAdapter> {
  return new Map<Platform, PlatformAdapter>([
    ["twitch", new TwitchAdapter()],
    ["kick", new DisabledPlatformAdapter("kick")],
    ["youtube", new DisabledPlatformAdapter("youtube")],
    ["x", new DisabledPlatformAdapter("x")],
    ["reddit", new DisabledPlatformAdapter("reddit")],
  ]);
}
