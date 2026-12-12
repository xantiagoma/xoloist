import type { Equal, Expect } from "type-testing";
import type {
  AuthStateEvent,
  CommandResultEvent,
  EventOf,
  PlaybackStateEvent,
  QueueChangedEvent,
  ReplyOf,
  SoloistClient,
} from "../src/index.ts";

declare const client: SoloistClient;

export type ReplyGetState = Expect<
  Equal<ReplyOf<{ type: "command"; command: "get_state" }>, PlaybackStateEvent>
>;
export type ReplyGetQueue = Expect<
  Equal<ReplyOf<{ type: "command"; command: "get_queue"; limit: 3 }>, QueueChangedEvent>
>;
export type ReplyControl = Expect<
  Equal<ReplyOf<{ type: "command"; command: "set_volume"; volume: 3 }>, CommandResultEvent>
>;
export type EventOfAuth = Expect<Equal<EventOf<"auth_state">, AuthStateEvent>>;

const sent = client.send({ type: "command", command: "get_auth_state" });
export type SendNarrows = Expect<Equal<typeof sent, Promise<AuthStateEvent>>>;

client.on("volume_changed", (event) => {
  type _Volume = Expect<Equal<typeof event.volume, number>>;
});

// @ts-expect-error: set_volume needs `volume`
client.send({ type: "command", command: "set_volume" });
// @ts-expect-error: unknown command
client.send({ type: "command", command: "rewind" });
// @ts-expect-error: unknown event type
client.on("nope", () => {});
