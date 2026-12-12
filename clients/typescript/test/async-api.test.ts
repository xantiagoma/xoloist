// The async layer on top of the protocol: reconnect, cancellation, "applied" controls, waitFor
// and the async iterators. Runs against the shared fake daemon.
import { describe, expect, test } from "vitest";
import {
  SoloistClient,
  SoloistTimeoutError,
  type ConnectionStatus,
  type NowPlaying,
  type PlaybackSnapshot,
} from "../src/index.ts";
import { fakeDaemon, track, type FakeDaemon } from "./helpers/fake-daemon.ts";

const FAST_RECONNECT = { initialDelayMs: 10, maxDelayMs: 50 };

async function connected(
  daemon: FakeDaemon,
  options: ConstructorParameters<typeof SoloistClient>[0] = {},
): Promise<SoloistClient> {
  const client = new SoloistClient({ url: daemon.url, ...options });
  const first = client.once("playback_state");
  await client.connect();
  await first;
  return client;
}

describe("reconnect", () => {
  test("reconnects after a drop; listeners and events() keep working", async () => {
    const daemon = await fakeDaemon();
    using client = await connected(daemon, { reconnect: FAST_RECONNECT });
    const statuses: ConnectionStatus[] = [];
    client.onStatus((s) => statuses.push(s));
    const closes: boolean[] = [];
    client.onClose((info) => closes.push(info.reconnecting));

    const volumes: number[] = [];
    const reader = (async () => {
      for await (const e of client.events("volume_changed")) {
        volumes.push(e.volume);
        if (volumes.length === 2) break;
      }
    })();

    await client.setVolume(11);
    const reopened = client.waitFor(
      () => client.status === "open" && statuses.includes("reconnecting"),
    );
    await daemon.disconnect();
    await reopened;
    // The daemon resent auth_state + playback_state on the new socket.
    expect(client.connected).toBe(true);
    await client.setVolume(22);
    await reader;

    expect(volumes).toEqual([11, 22]);
    expect(closes).toEqual([true]);
    expect(statuses).toEqual(["reconnecting", "open"]);
  });

  test("close() during a reconnect ends everything for good", async () => {
    const daemon = await fakeDaemon();
    const client = await connected(daemon, {
      reconnect: { initialDelayMs: 5_000, maxDelayMs: 5_000 },
    });
    const ended = (async () => {
      for await (const _ of client.events()) {
        // drain
      }
      return "ended";
    })();
    const reconnecting = new Promise<void>((resolve) =>
      client.onStatus((s) => s === "reconnecting" && resolve()),
    );
    await daemon.disconnect();
    await reconnecting;
    client.close();
    await expect(ended).resolves.toBe("ended");
    expect(client.status).toBe("closed");
  });

  test("gives up after maxAttempts", async () => {
    const daemon = await fakeDaemon();
    const client = await connected(daemon, {
      // The next attempts go to a port where nothing listens.
      reconnect: { ...FAST_RECONNECT, maxAttempts: 2, resolveUrl: () => "ws://127.0.0.1:9" },
    });
    const closed = new Promise<void>((resolve) =>
      client.onStatus((s) => s === "closed" && resolve()),
    );
    await daemon.disconnect();
    await closed;
    expect(client.connected).toBe(false);
  });

  test("without reconnect, a drop closes for good", async () => {
    const daemon = await fakeDaemon();
    const client = await connected(daemon);
    const closes: boolean[] = [];
    client.onClose((info) => closes.push(info.reconnecting));
    const waiting = client.waitFor(() => false);
    await daemon.disconnect();
    await expect(waiting).rejects.toThrow(/closed/);
    expect(closes).toEqual([false]);
    expect(client.status).toBe("closed");
  });
});

describe("cancellation and timeouts", () => {
  test("an aborted command rejects with the signal's reason", async () => {
    const daemon = await fakeDaemon({ silent: true });
    using client = new SoloistClient({ url: daemon.url });
    await client.connect();
    const abort = new AbortController();
    const pausing = client.pause({ signal: abort.signal });
    abort.abort(new Error("user gave up"));
    await expect(pausing).rejects.toThrow("user gave up");
  });

  test("per-call timeoutMs overrides the client's", async () => {
    const daemon = await fakeDaemon({ silent: true });
    using client = new SoloistClient({ url: daemon.url, timeoutMs: 60_000 });
    await client.connect();
    await expect(client.getQueue(1, { timeoutMs: 30 })).rejects.toBeInstanceOf(SoloistTimeoutError);
  });

  test("a late answer to a timed-out command is not taken for the next command's", async () => {
    const daemon = await fakeDaemon({ silent: true });
    using client = new SoloistClient({ url: daemon.url });
    await client.connect();
    await expect(
      client.send({ type: "command", command: "pause" }, { timeoutMs: 20 }),
    ).rejects.toBeInstanceOf(SoloistTimeoutError);
    await daemon.scenario({ reject: { play: "nope" } });
    // The daemon now answers play with an error. Before it, a stray command_result arrives: it
    // belongs to the abandoned pause, so play must still see its own error.
    await daemon.broadcast({ type: "command_result", command: "pause" });
    await expect(client.play()).rejects.toThrow("nope");
  });
});

describe("applied controls", () => {
  test("setVolume resolves after the snapshot changed (volume_changed comes before the reply)", async () => {
    const daemon = await fakeDaemon();
    using client = await connected(daemon);
    await client.setVolume(33, { applied: true });
    expect(client.playback?.volume).toBe(33);
  });

  test("pause, shuffle and repeat wait for the snapshot", async () => {
    const daemon = await fakeDaemon();
    using client = await connected(daemon);
    await client.pause({ applied: true });
    expect(client.playback?.status).toBe("paused");
    await client.setShuffle(true, { applied: true });
    expect(client.playback?.options.shuffle).toBe(true);
    await client.setRepeat("track", { applied: true });
    expect(client.playback?.options.repeat).toBe("track");
    await client.setRepeat("off", { applied: true });
    expect(client.playback?.options.repeat).toBe("off");
  });

  test("skipNext and seek wait for the next full playback_state", async () => {
    const daemon = await fakeDaemon({
      queue: {
        previous: [],
        upcoming: [{ uid: "u1", source: "context", item: track("2".repeat(22), "Next") }],
      },
    });
    using client = await connected(daemon);
    await client.skipNext({ applied: true });
    expect(client.playback?.item.decorations?.identity?.name).toBe("Next");
    await client.seek(42_000, { applied: true });
    expect(client.playback?.position.position_ms).toBe(42_000);
  });

  test("seekForward uses the advertised step, clamped to the duration", async () => {
    const daemon = await fakeDaemon({
      playback_state: {
        item: track("1".repeat(22)),
        position: { position_ms: 190_000, timestamp_ms: Date.now(), speed: 0 },
        available_actions: { seek_forward: { step_ms: 20_000 }, seek_backward: { step_ms: 5_000 } },
      },
    });
    using client = await connected(daemon);
    expect(client.can("seek_forward")).toBe(true);
    expect(client.can("skip_next")).toBe(false);
    await client.seekForward({ applied: true });
    expect(client.playback?.position.position_ms).toBe(200_000); // duration of track()
    await client.seekBackward({ applied: true });
    expect(client.playback?.position.position_ms).toBe(195_000);
  });

  test("a rejected command does not leave the applied waiter hanging", async () => {
    const daemon = await fakeDaemon({ reject: { set_volume: "nope" } });
    using client = await connected(daemon);
    await expect(client.setVolume(5, { applied: true })).rejects.toThrow("nope");
  });

  test("waitFor times out with SoloistTimeoutError", async () => {
    const daemon = await fakeDaemon();
    using client = await connected(daemon);
    await expect(client.waitFor((s) => s.volume === 101, { timeoutMs: 20 })).rejects.toBeInstanceOf(
      SoloistTimeoutError,
    );
  });
});

describe("device switch (observed in Soloist 2.0.0)", () => {
  test("switching to another device only flips is_active; the session keeps playing", async () => {
    const daemon = await fakeDaemon({ playback_state: { status: "playing", is_active: true } });
    using client = await connected(daemon);
    const inactive = client.waitFor((s) => !s.is_active);
    await daemon.broadcast({ type: "device_changed", is_active: false, device_name: "x" });
    await daemon.broadcast({
      type: "position_sync",
      position: { position_ms: 5_000, timestamp_ms: Date.now(), speed: 1 },
    });
    await inactive;
    expect(client.authState?.is_active).toBe(false);
    expect(client.nowPlaying()).toMatchObject({
      status: "playing",
      isPlaying: true,
      isActive: false,
    });
  });
});

describe("iterators", () => {
  test("snapshots() yields the current snapshot, then every change", async () => {
    const daemon = await fakeDaemon();
    using client = await connected(daemon);
    const seen: PlaybackSnapshot[] = [];
    const abort = new AbortController();
    const reader = (async () => {
      for await (const s of client.snapshots({ signal: abort.signal })) {
        seen.push(s);
        if (s.volume === 44) abort.abort();
      }
    })();
    await client.setVolume(44);
    await reader;
    expect(seen.at(0)?.volume).not.toBe(44);
    expect(seen.at(-1)?.volume).toBe(44);
  });

  test("events() ends cleanly when its signal aborts", async () => {
    const daemon = await fakeDaemon();
    using client = await connected(daemon);
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 20);
    const seen: string[] = [];
    for await (const e of client.events({ signal: abort.signal })) seen.push(e.type);
    expect(abort.signal.aborted).toBe(true);
  });

  test("nowPlayingUpdates() yields on changes and ticks while playing", async () => {
    const daemon = await fakeDaemon({
      playback_state: {
        status: "playing",
        item: track("1".repeat(22), "Song"),
        position: { position_ms: 1_000, timestamp_ms: Date.now(), speed: 1 },
      },
    });
    using client = await connected(daemon);
    const updates: NowPlaying[] = [];
    for await (const np of client.nowPlayingUpdates({ intervalMs: 10 })) {
      updates.push(np);
      if (updates.length === 3) break;
    }
    expect(updates[0]?.title).toBe("Song");
    expect(updates[0]?.isPlaying).toBe(true);
    expect(updates[2]!.positionMs).toBeGreaterThanOrEqual(updates[0]!.positionMs);
    expect(client.nowPlaying()?.title).toBe("Song");
  });
});
