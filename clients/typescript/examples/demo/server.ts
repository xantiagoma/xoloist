// A small web control panel that runs everything: it starts and owns its own Soloist daemon
// (unless one already runs), then shows live now-playing, controls, queue, connection and daemon
// state (version/expiry, start/stop, re-pair, API key), Soloist's output and the event log.
//   bun run example:demo            → http://localhost:3737
// Finds the soloist executable via $SOLOIST_BIN, PATH or the repo's tmp/soloist/. Stopping the
// demo (Ctrl-C) stops the Soloist it started.
import { fileURLToPath } from "node:url";
import type { ServerWebSocket } from "bun";
import type { NowPlaying, SoloistClient, SoloistEvent } from "../../src/index.ts";
import { connectLocalSoloist } from "../../src/entry-node.ts";
import {
  findSoloist,
  pairSoloist,
  setupApiKey,
  soloistDownloadUrl,
  soloistStatus,
  soloistVersion,
  startSoloist,
  stopSoloist,
  type SoloistProcess,
  type SoloistStatus,
  type SoloistVersion,
} from "../../src/entry-daemon.ts";
import index from "./index.html";

const DEVICE_NAME = process.env.SOLOIST_DEVICE_NAME ?? "xoloist dev";
const PORT = Number(process.env.PORT ?? 3737);
const repoSoloist = fileURLToPath(new URL("../../../../tmp/soloist", import.meta.url));
const findOptions = { searchPaths: [repoSoloist] };

// ---------------------------------------------------------------------------- state

let client: SoloistClient | undefined;
let binary: string | undefined;
let version: SoloistVersion | undefined;
let daemon: SoloistStatus | undefined;
let busy: string | undefined; // long daemon action in progress (start, stop, pair)
let owned: SoloistProcess | undefined; // the Soloist this demo started
const output: string[] = []; // its last output lines
let queue: { title: string; artists: string; source: string }[] = [];
const log: { t: number; type: string; detail: string }[] = [];

const sockets = new Set<ServerWebSocket<unknown>>();
const send = (message: unknown) => {
  const text = JSON.stringify(message);
  for (const ws of sockets) ws.send(text);
};

function snapshot() {
  const np: NowPlaying | undefined = client?.nowPlaying({ coverSize: "large" });
  const playback = client?.playback;
  return {
    type: "state",
    deviceName: DEVICE_NAME,
    connection: client?.status ?? "disconnected",
    auth: client?.authState ?? null,
    np: np ?? null,
    options: playback
      ? { shuffle: playback.options.shuffle, repeat: playback.options.repeat }
      : null,
    actions: playback ? Object.keys(playback.available_actions) : [],
    queue,
    daemon: daemon ? { ...daemon, endpoint: daemon.endpoint?.url ?? null } : null,
    binary: binary ?? null,
    version: version
      ? {
          version: version.version,
          expiresAt: version.expiresAt,
          daysLeft: version.daysLeft,
          expired: version.expired,
        }
      : null,
    downloadUrl: soloistDownloadUrl() ?? null,
    busy: busy ?? null,
    owned: owned ? { pid: owned.pid } : null,
    output: output.slice(-20),
    log: log.slice(-60),
  };
}
const broadcast = () => send(snapshot());

function describe(event: SoloistEvent): string {
  switch (event.type) {
    case "volume_changed":
      return String(event.volume);
    case "playback_changed":
      return event.status;
    case "device_changed":
      return `active: ${event.is_active}`;
    case "auth_state":
      return `logged in: ${event.logged_in}, active: ${event.is_active}`;
    case "position_sync":
      return `${Math.round(event.position.position_ms / 1000)}s ×${event.position.speed}`;
    case "options_changed":
      return `shuffle ${event.options.shuffle}, repeat ${event.options.repeat}`;
    case "queue_changed":
      return `${event.upcoming.length} upcoming`;
    case "command_result":
      return event.command;
    case "error":
      return event.message;
    case "track_changed":
      return event.item.decorations?.identity?.name ?? event.item.uri ?? "";
    case "playback_state":
      return `${event.status}, active: ${event.is_active}`;
    default:
      return "";
  }
}

function setQueue(upcoming: { source: string; item: { uri?: string; decorations?: any } }[]) {
  queue = upcoming.slice(0, 8).map((entry) => ({
    title: entry.item.decorations?.identity?.name ?? entry.item.uri ?? "?",
    artists: (entry.item.decorations?.creators ?? [])
      .map((c: any) => c.entity.decorations?.identity?.name)
      .filter(Boolean)
      .join(", "),
    source: entry.source,
  }));
}

// ---------------------------------------------------------------------------- daemon + client

async function refreshDaemon() {
  daemon = await soloistStatus();
  try {
    binary ??= await findSoloist(findOptions);
    version = await soloistVersion({ binary });
  } catch {
    binary = undefined;
    version = undefined;
  }
}

async function attach(next: SoloistClient) {
  client = next;
  next.onStatus(async () => {
    await refreshDaemon();
    broadcast();
  });
  next.on("*", (event) => {
    log.push({ t: Date.now(), type: event.type, detail: describe(event) });
    if (log.length > 200) log.splice(0, log.length - 200);
    if (event.type === "queue_changed") setQueue(event.upcoming);
    if (event.type !== "position_sync") broadcast();
  });
  if (next.authState?.logged_in)
    setQueue((await next.getQueue(8).catch(() => ({ upcoming: [] }))).upcoming);
  broadcast();
  // Live progress for the UI: one update per change and every 500 ms while playing.
  void (async () => {
    for await (const _ of next.nowPlayingUpdates({ intervalMs: 500 })) broadcast();
  })();
}

/** Starts a Soloist owned by this demo and streams its output into the UI. */
async function startOwned(): Promise<SoloistProcess> {
  const started = await startSoloist({ binary, deviceName: DEVICE_NAME });
  owned = started;
  output.push(`--- started soloist (pid ${started.pid}) ---`);
  void (async () => {
    for await (const line of started.logs()) {
      output.push(line);
      if (output.length > 200) output.splice(0, output.length - 200);
      broadcast();
    }
  })();
  void started.exited.then(({ code, signal }) => {
    output.push(`--- soloist exited (${code ?? signal}) ---`);
    if (owned === started) owned = undefined;
    broadcast();
  });
  return started;
}

/** Stops whichever Soloist owns the data directory (ours, or one started elsewhere). */
async function stopAny(): Promise<boolean> {
  if (owned) {
    await owned.stop();
    return true;
  }
  return stopSoloist();
}

/**
 * Runs everything: starts Soloist if none runs, then keeps a client connected (it reconnects by
 * itself; this loop only reattaches after the client closed for good or never connected).
 */
async function connectLoop() {
  await refreshDaemon();
  if (!daemon?.running && binary && daemon?.hasApiKey) {
    try {
      await startOwned();
    } catch (error) {
      output.push(`--- could not start soloist: ${(error as Error).message} ---`);
    }
  }
  for (;;) {
    if (!client || client.status === "closed") {
      try {
        await attach(await connectLocalSoloist({ reconnect: true }));
      } catch {
        client = undefined;
      }
    }
    await refreshDaemon();
    broadcast();
    await Bun.sleep(2_000);
  }
}

// ---------------------------------------------------------------------------- actions

type Action = { id: number; action: string; value?: unknown };

async function runDaemon<T>(label: string, fn: () => Promise<T>): Promise<T> {
  busy = label;
  broadcast();
  try {
    return await fn();
  } finally {
    busy = undefined;
    await refreshDaemon();
    broadcast();
  }
}

async function perform({ action, value }: Action): Promise<string | void> {
  const applied = { applied: true, timeoutMs: 8_000 };
  const c = () => {
    if (!client?.connected) throw new Error("Not connected to Soloist");
    return client;
  };
  switch (action) {
    case "toggle":
      return c().playback?.status === "playing" ? c().pause(applied) : c().play(undefined, applied);
    case "next":
      return c().skipNext(applied);
    case "prev":
      return c().skipPrev(applied);
    case "seek":
      return c().seek(Math.round(Number(value)), applied);
    case "seekBy":
      return c().seekBy(Number(value), applied);
    case "volume":
      return c().setVolume(Number(value), applied);
    case "shuffle":
      return c().setShuffle(Boolean(value), applied);
    case "repeat":
      return c().setRepeat(value as "off" | "context" | "track", applied);
    case "play":
      return c().play(String(value), applied);
    case "activate":
      return c().activate();
    case "deactivate":
      return c().deactivate();
    case "start":
      return runDaemon("starting", async () => `started (pid ${(await startOwned()).pid})`);
    case "stop":
      return runDaemon("stopping", async () => ((await stopAny()) ? "stopped" : "was not running"));
    case "pair":
      return runDaemon("pairing: pick the device in the Spotify app", async () => {
        const wasRunning = await stopAny();
        await pairSoloist({ binary, deviceName: DEVICE_NAME, timeoutMs: 120_000 });
        if (wasRunning) await startOwned();
        return "paired";
      });
    case "apiKey":
      return runDaemon("saving API key", async () => {
        const wasRunning = await stopAny();
        await setupApiKey(String(value), { binary });
        if (wasRunning) await startOwned();
        return "API key saved";
      });
    case "refresh":
      await refreshDaemon();
      return;
    default:
      throw new Error(`unknown action ${action}`);
  }
}

// ---------------------------------------------------------------------------- server

Bun.serve({
  port: PORT,
  hostname: "127.0.0.1", // the panel can start/stop Soloist and set its key: local only
  routes: { "/": index },
  fetch(req, server) {
    if (new URL(req.url).pathname === "/ws" && server.upgrade(req)) return;
    return new Response("not found", { status: 404 });
  },
  websocket: {
    open(ws) {
      sockets.add(ws);
      ws.send(JSON.stringify(snapshot()));
    },
    close(ws) {
      sockets.delete(ws);
    },
    async message(ws, raw) {
      const request = JSON.parse(String(raw)) as Action;
      const started = performance.now();
      try {
        const detail = await perform(request);
        const ms = Math.round(performance.now() - started);
        ws.send(
          JSON.stringify({
            type: "result",
            id: request.id,
            action: request.action,
            ok: true,
            ms,
            detail,
          }),
        );
      } catch (error) {
        const e = error as Error;
        ws.send(
          JSON.stringify({
            type: "result",
            id: request.id,
            action: request.action,
            ok: false,
            error: `${e.name}: ${e.message}`,
          }),
        );
      }
      broadcast();
    },
  },
  // No dev client: Bun's HMR runtime crashes on <link> tags without href (injected by some
  // browser extensions, e.g. dark-mode ones) and takes the app down with it.
  development: false,
});

console.log(`xoloist demo → http://localhost:${PORT}`);
void connectLoop();

// Ctrl-C / SIGTERM: stop the Soloist this demo started, then exit.
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.once(sig, async () => {
    client?.close();
    await owned?.stop();
    process.exit(0);
  });
}
