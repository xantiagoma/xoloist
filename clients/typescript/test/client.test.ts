// Behaviour beyond the shared conformance cases (test/conformance.test.ts): URL building, the
// event API, closing and cancellation.
import { describe, expect, test } from "vitest";
import {
  connectSoloist,
  SoloistClient,
  SoloistConnectionError,
  soloistUrl,
  type SoloistEvent,
} from "../src/index.ts";
import { fakeDaemon, track, type FakeDaemon } from "./helpers/fake-daemon.ts";

/** Connects and waits for the initial playback_state (subscribing before it can arrive). */
async function connectWithPlayback(daemon: FakeDaemon, timeoutMs?: number): Promise<SoloistClient> {
  const client = new SoloistClient({ url: daemon.url, timeoutMs });
  const first = client.once("playback_state");
  await client.connect();
  await first;
  return client;
}

describe("connect", () => {
  test("builds the URL from host and port", () => {
    expect(new SoloistClient({ port: 9090 }).url).toBe("ws://127.0.0.1:9090");
    expect(soloistUrl("::1", 9090)).toBe("ws://[::1]:9090");
    expect(() => new SoloistClient({})).toThrow(TypeError);
  });

  test("send before connect rejects", async () => {
    const client = new SoloistClient({ port: 9 });
    await expect(client.pause()).rejects.toBeInstanceOf(SoloistConnectionError);
  });

  test("connect() is idempotent while connecting", async () => {
    const daemon = await fakeDaemon();
    using client = new SoloistClient({ url: daemon.url });
    expect(client.connect()).toBe(client.connect());
    await client.connect();
    expect(client.connected).toBe(true);
  });

  test("fails with a connection error when nothing listens", async () => {
    const client = new SoloistClient({ url: "ws://127.0.0.1:9", timeoutMs: 2_000 });
    await expect(client.connect()).rejects.toBeInstanceOf(SoloistConnectionError);
  });
});

describe("events", () => {
  test("on() and once() with a filter; the daemon's own events update the snapshot", async () => {
    const daemon = await fakeDaemon();
    using client = await connectWithPlayback(daemon);

    const seen: SoloistEvent["type"][] = [];
    const off = client.on("*", (event) => seen.push(event.type));
    const volume = client.once("volume_changed", { filter: (e) => e.volume === 70 });
    const changed = client.once("track_changed");

    await client.setVolume(60);
    await client.setVolume(70);
    await daemon.broadcast({ type: "track_changed", item: track("next") });

    expect((await volume).volume).toBe(70);
    await changed;
    off();

    // Like Soloist 2.0.0, set_volume broadcasts volume_changed before its command_result.
    expect(seen).toEqual([
      "volume_changed",
      "command_result",
      "volume_changed",
      "command_result",
      "track_changed",
    ]);
    expect(client.playback).toMatchObject({ volume: 70, item: { uri: "spotify:track:next" } });
  });

  test("events() yields filtered events and ends when the connection closes", async () => {
    const daemon = await fakeDaemon();
    const client = await connectWithPlayback(daemon);

    const volumes: number[] = [];
    const done = (async () => {
      for await (const event of client.events("volume_changed")) volumes.push(event.volume);
    })();
    await Promise.resolve();

    const last = client.once("volume_changed", { filter: (e) => e.volume === 20 });
    await daemon.broadcast({ type: "playback_changed", status: "paused" });
    await daemon.broadcast({ type: "volume_changed", volume: 10 });
    await daemon.broadcast({ type: "volume_changed", volume: 20 });
    await last;

    const closed = new Promise((resolve) => client.onClose(resolve));
    client.close();
    await closed;
    await done;
    expect(volumes).toEqual([10, 20]);
  });

  test("closing rejects pending commands and once()", async () => {
    const daemon = await fakeDaemon({ silent: true });
    const client = await connectWithPlayback(daemon, 0);
    const pending = client.pause();
    const waiting = client.once("track_changed");
    client.close();
    await expect(pending).rejects.toBeInstanceOf(SoloistConnectionError);
    await expect(waiting).rejects.toBeInstanceOf(SoloistConnectionError);
  });

  test("once() honours an AbortSignal", async () => {
    const daemon = await fakeDaemon();
    using client = await connectSoloist({ url: daemon.url });
    const controller = new AbortController();
    const waiting = client.once("track_changed", { signal: controller.signal });
    controller.abort(new Error("stop"));
    await expect(waiting).rejects.toThrow("stop");
  });

  test("the client can reconnect after a disconnect", async () => {
    const daemon = await fakeDaemon();
    using client = await connectWithPlayback(daemon);
    const closed = new Promise((resolve) => client.onClose(resolve));
    await daemon.disconnect();
    await closed;
    expect(client.connected).toBe(false);
    await client.connect();
    expect((await client.getState()).volume).toBe(40);
  });
});
