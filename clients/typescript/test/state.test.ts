import { describe, expect, test } from "vitest";
import { applyEvent, estimatePosition } from "../src/index.ts";
import defaults from "../../../spec/fake-daemon/default-state.json" with { type: "json" };
import type { PlaybackStateEvent } from "../src/index.ts";

const playbackState = () => structuredClone(defaults.playback_state) as PlaybackStateEvent;

describe("estimatePosition", () => {
  const position = { position_ms: 1_000, timestamp_ms: 10_000, speed: 1 };

  test("advances with elapsed time times speed", () => {
    expect(estimatePosition(position, { now: 12_500 })).toBe(3_500);
    expect(estimatePosition({ ...position, speed: 0 }, { now: 99_000 })).toBe(1_000);
    expect(estimatePosition({ ...position, speed: 2 }, { now: 11_000 })).toBe(3_000);
  });

  test("clamps to [0, durationMs]", () => {
    expect(estimatePosition(position, { now: 0 })).toBe(0);
    expect(estimatePosition(position, { now: 1_000_000, durationMs: 200_000 })).toBe(200_000);
  });
});

describe("applyEvent", () => {
  test("ignores deltas before the first playback_state", () => {
    expect(applyEvent(undefined, { type: "volume_changed", volume: 1 })).toBeUndefined();
  });

  test("applies deltas and leaves unrelated events alone", () => {
    const state = applyEvent(undefined, playbackState())!;
    expect(state).not.toHaveProperty("type");
    expect(applyEvent(state, { type: "command_result", command: "pause" })).toBe(state);
    const next = applyEvent(state, {
      type: "position_sync",
      position: { position_ms: 5, timestamp_ms: 6, speed: 0 },
    });
    expect(next?.position.position_ms).toBe(5);
    expect(state.position.position_ms).toBe(1_000);
  });
});
