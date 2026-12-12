/**
 * TypeScript client for the Spotify Soloist WebSocket API. Isomorphic: runs anywhere with a
 * WHATWG `WebSocket` (browsers, Bun, Deno, Node ≥ 22).
 *
 * Import from `@xtandard/xoloist`. For daemon discovery from its data directory, see
 * `@xtandard/xoloist/node`.
 *
 * @module
 */

export { SoloistClient, connectSoloist, soloistUrl } from "./client.ts";
export type {
  CloseInfo,
  SoloistClientOptions,
  WebSocketConstructor,
  WebSocketLike,
} from "./client.ts";
export {
  SoloistConnectionError,
  SoloistError,
  SoloistServerError,
  SoloistTimeoutError,
} from "./errors.ts";
export { applyEvent, estimatePosition } from "./state.ts";
export type { PlaybackSnapshot } from "./state.ts";
export type * from "./types.ts";
