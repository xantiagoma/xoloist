import type { PlaybackPosition, PlaybackStateEvent, SoloistEvent } from "./types.ts";

/** Local playback snapshot: the last `playback_state` with later delta events applied. */
export type PlaybackSnapshot = Omit<PlaybackStateEvent, "type">;

/**
 * Applies a server event to a playback snapshot and returns the new snapshot (or the same object
 * when the event does not affect playback). Pure; use it with any state container.
 *
 * Delta events that arrive before the first full `playback_state` are ignored, because there is
 * no snapshot to apply them to yet.
 */
export function applyEvent(
  state: PlaybackSnapshot | undefined,
  event: SoloistEvent,
): PlaybackSnapshot | undefined {
  if (event.type === "playback_state") {
    const { type: _, ...snapshot } = event;
    return snapshot;
  }
  if (event.type === "auth_state" && !event.logged_in) return undefined;
  if (!state) return state;
  switch (event.type) {
    case "track_changed":
      return { ...state, item: event.item };
    case "playback_changed":
      return { ...state, status: event.status };
    case "volume_changed":
      return { ...state, volume: event.volume };
    case "device_changed":
      return { ...state, is_active: event.is_active };
    case "context_changed":
      return { ...state, context: event.context };
    case "options_changed":
      return { ...state, options: event.options };
    case "position_sync":
      return { ...state, position: event.position };
    default:
      return state;
  }
}

/**
 * Estimates the current playback position from a position anchor, as the Soloist docs describe:
 * `position_ms + (now - timestamp_ms) * speed`, clamped at 0 (and at `durationMs` when given).
 *
 * `now` defaults to `Date.now()`. The anchor uses the daemon's clock, so a skewed local clock
 * skews the estimate.
 */
export function estimatePosition(
  position: PlaybackPosition,
  options: { now?: number; durationMs?: number } = {},
): number {
  const now = options.now ?? Date.now();
  const estimate = position.position_ms + (now - position.timestamp_ms) * position.speed;
  const upper = options.durationMs ?? Number.POSITIVE_INFINITY;
  return Math.min(Math.max(0, estimate), upper);
}
