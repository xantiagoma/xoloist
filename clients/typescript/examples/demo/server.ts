// A small web control panel for a local Soloist: live now-playing, controls, queue, connection
// and daemon state (version/expiry, start/stop, re-pair, API key), and the raw event log.
//   bun run example:demo            → http://localhost:3737
// Finds the soloist executable via $SOLOIST_BIN, PATH or the repo's tmp/soloist/.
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

/** Keeps a client connected: discovers Soloist when it (re)appears; the client reconnects itself. */
async function connectLoop() {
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
      return runDaemon("starting", async () => {
        const started = await startSoloist({
          binary,
          deviceName: DEVICE_NAME,
          detached: true, // keep Soloist running when the demo stops
          logFile: `${repoSoloist}/demo-soloist.log`,
        });
        return `started (pid ${started.pid})`;
      });
    case "stop":
      return runDaemon("stopping", async () =>
        (await stopSoloist()) ? "stopped" : "was not running",
      );
    case "pair":
      return runDaemon("pairing: pick the device in the Spotify app", async () => {
        const wasRunning = await stopSoloist();
        await pairSoloist({ binary, deviceName: DEVICE_NAME, timeoutMs: 120_000 });
        if (wasRunning) await startSoloist({ binary, deviceName: DEVICE_NAME, detached: true });
        return "paired";
      });
    case "apiKey":
      return runDaemon("saving API key", async () => {
        const wasRunning = await stopSoloist();
        await setupApiKey(String(value), { binary });
        if (wasRunning) await startSoloist({ binary, deviceName: DEVICE_NAME, detached: true });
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
  development: { hmr: true, console: true },
});

console.log(`xoloist demo → http://localhost:${PORT}`);
void connectLoop();
