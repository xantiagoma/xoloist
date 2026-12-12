import { describe, expect, test } from "vitest";
import { coverUrl, nowPlaying, type Entity, type PlaybackSnapshot } from "../src/index.ts";
import { abortableIterator, backoffDelay, race, sleep } from "../src/internal/async.ts";

const cover = (size: string) => ({ url: `https://img/${size}`, size });

const song: Entity = {
  uri: "spotify:track:x",
  entity_type: "track",
  decorations: {
    identity: { name: "Song" },
    creators: [
      { entity: { entity_type: "artist", decorations: { identity: { name: "A" } } } },
      { entity: { entity_type: "artist", decorations: { identity: { name: "B" } } } },
    ],
    parent: {
      entity: {
        entity_type: "album",
        decorations: {
          identity: { name: "Album" },
          visual_identity: { cover: [cover("large"), cover("small")] },
        },
      },
    },
    playback: { duration_ms: 10_000, content_ratings: ["explicit"] },
  },
};

const state = (overrides: Partial<PlaybackSnapshot> = {}): PlaybackSnapshot => ({
  status: "playing",
  item: song,
  context: { uri: "spotify:playlist:p", entity_type: "playlist" },
  position: { position_ms: 2_000, timestamp_ms: 1_000, speed: 1 },
  volume: 50,
  is_active: true,
  options: { shuffle: false, repeat: "off", playback_speed: 1, modes: {} },
  available_actions: {},
  ...overrides,
});

describe("nowPlaying", () => {
  test("flattens the snapshot", () => {
    expect(nowPlaying(state(), { now: 4_000 })).toEqual({
      uri: "spotify:track:x",
      type: "track",
      title: "Song",
      artists: ["A", "B"],
      album: "Album",
      coverUrl: "https://img/large",
      explicit: true,
      durationMs: 10_000,
      positionMs: 5_000,
      progress: 0.5,
      status: "playing",
      isPlaying: true,
      isActive: true,
      contextUri: "spotify:playlist:p",
      volume: 50,
    });
  });

  test("clamps the position to the duration and handles an empty item", () => {
    expect(nowPlaying(state(), { now: 60_000 }).progress).toBe(1);
    const idle = nowPlaying(state({ status: "idle", item: { uri: "", entity_type: "" } }));
    expect(idle).toMatchObject({ uri: "", title: undefined, artists: [], progress: undefined });
  });
});

test("playing on another device: isPlaying but not isActive", () => {
  expect(nowPlaying(state({ is_active: false }))).toMatchObject({
    isPlaying: true,
    isActive: false,
  });
});

describe("coverUrl", () => {
  test("picks the requested size, else the next larger, else the largest", () => {
    expect(coverUrl(song, "small")).toBe("https://img/small");
    expect(coverUrl(song, "default")).toBe("https://img/large");
    expect(coverUrl(song, "xlarge")).toBe("https://img/large");
    expect(coverUrl({ entity_type: "track" })).toBeUndefined();
  });
});

describe("internal async helpers", () => {
  test("race: timeout, abort and pass-through", async () => {
    await expect(
      race(sleep(1_000), { timeoutMs: 5, onTimeout: () => new Error("t") }),
    ).rejects.toThrow("t");
    const abort = new AbortController();
    abort.abort(new Error("a"));
    await expect(race(Promise.resolve(1), { signal: abort.signal })).rejects.toThrow("a");
    await expect(race(Promise.resolve(1), { timeoutMs: 1_000 })).resolves.toBe(1);
  });

  test("backoffDelay grows, is capped and jittered", () => {
    for (let i = 0; i < 50; i++) {
      const d1 = backoffDelay(1, { initialDelayMs: 100 });
      expect(d1).toBeGreaterThanOrEqual(50);
      expect(d1).toBeLessThanOrEqual(100);
      expect(backoffDelay(30, { initialDelayMs: 100, maxDelayMs: 1_000 })).toBeLessThanOrEqual(
        1_000,
      );
    }
  });

  test("abortableIterator ends a pending next() and calls return()", async () => {
    let returned = false;
    const never: AsyncIterator<number> = {
      next: () => new Promise(() => {}),
      return: async () => {
        returned = true;
        return { done: true, value: undefined };
      },
    };
    const abort = new AbortController();
    const it = abortableIterator(never, abort.signal);
    const next = it.next();
    abort.abort();
    await expect(next).resolves.toEqual({ done: true, value: undefined });
    expect(returned).toBe(true);
  });
});
