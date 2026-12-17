import {
  EVENTSUB_URL,
  HELIX_ONLY_WARNING,
  chatMessageFromEvent,
  listenerMode,
  parseEventSubMessage,
  type ChatMessage,
} from "@receipts/core";
import type { Logger } from "./logger.js";

export interface SocketLike {
  send(data: string): void;
  close(): void;
  onopen: ((event?: unknown) => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
  onerror: ((event?: unknown) => void) | null;
  onclose: ((event?: unknown) => void) | null;
}

export function startEventSub(opts: {
  userAccessToken: string | null;
  log: Pick<Logger, "warn" | "info">;
  socketFactory: (url: string) => SocketLike;
  onChat: (message: ChatMessage) => void;
  onSettings: (event: Record<string, unknown>) => void;
  subscribe: (sessionId: string) => Promise<void>;
}): { mode: "eventsub" | "helix-only"; stop: () => void } {
  const mode = listenerMode(opts.userAccessToken);
  if (mode === "helix-only") {
    opts.log.warn(HELIX_ONLY_WARNING);
    return { mode, stop: () => undefined };
  }
  let stopped = false;
  let active: SocketLike | null = null;

  function connect(url: string): void {
    if (stopped) return;
    const socket = opts.socketFactory(url);
    active = socket;
    socket.onopen = () => opts.log.info("eventsub socket open");
    socket.onerror = () => opts.log.warn("eventsub socket error");
    socket.onmessage = (event) => {
      const frame = parseEventSubMessage(String(event.data));
      if (frame.type === "welcome") {
        void opts.subscribe(frame.sessionId).catch((error: unknown) => {
          opts.log.warn("eventsub subscribe failed", {
            error: error instanceof Error ? error.message : "subscribe_failed",
          });
        });
      } else if (frame.type === "reconnect") {
        socket.close();
        connect(frame.url);
      } else if (frame.type === "notification" && frame.subscriptionType === "channel.chat.message") {
        const message = chatMessageFromEvent(frame.event);
        if (message) opts.onChat(message);
      } else if (
        frame.type === "notification" &&
        frame.subscriptionType === "channel.chat_settings.update"
      ) {
        opts.onSettings(frame.event);
      }
    };
  }

  connect(EVENTSUB_URL);
  return {
    mode,
    stop() {
      stopped = true;
      active?.close();
    },
  };
}

export async function createChatSubscriptions(opts: {
  fetchImpl: typeof fetch;
  clientId: string;
  userAccessToken: string;
  sessionId: string;
  broadcasterIds: string[];
  moderatorUserId: string;
}): Promise<void> {
  let subscribed = 0;
  let failed = 0;
  for (const broadcasterId of opts.broadcasterIds) {
    try {
      await postSubscription(opts, {
        type: "channel.chat.message",
        version: "1",
        condition: { broadcaster_user_id: broadcasterId, user_id: opts.moderatorUserId },
        transport: { method: "websocket", session_id: opts.sessionId },
      });
      await postSubscription(opts, {
        type: "channel.chat_settings.update",
        version: "1",
        condition: { broadcaster_user_id: broadcasterId },
        transport: { method: "websocket", session_id: opts.sessionId },
      });
      subscribed += 1;
    } catch {
      failed += 1;
    }
  }
  if (subscribed === 0 && failed > 0) {
    throw new Error(`eventsub subscriptions failed for ${failed} channels`);
  }
}

async function postSubscription(
  opts: { fetchImpl: typeof fetch; clientId: string; userAccessToken: string },
  body: unknown,
): Promise<void> {
  const response = await opts.fetchImpl("https://api.twitch.tv/helix/eventsub/subscriptions", {
    method: "POST",
    headers: {
      "client-id": opts.clientId,
      authorization: `Bearer ${opts.userAccessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`eventsub subscription failed with status ${response.status}`);
  }
}
