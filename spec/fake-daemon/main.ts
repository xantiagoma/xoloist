#!/usr/bin/env bun
/**
 * Fake Soloist daemon shared by every client's tests (one implementation, any language).
 *
 *   bun spec/fake-daemon/main.ts [--port 0] [--host 127.0.0.1]
 *
 * Prints one JSON line `{"port": N, "url": "ws://127.0.0.1:N"}` on stdout once it listens.
 * Protocol and control API: spec/README.md#fake-daemon.
 */
import defaults from "./default-state.json" with { type: "json" };

type Json = Record<string, any>;

interface Scenario {
  logged_in?: boolean;
  /** Receive commands but never answer them. */
  silent?: boolean;
  /** command name → error message to answer with. */
  reject?: Record<string, string>;
  /** Shallow overrides of the default playback_state. */
  playback_state?: Json;
  queue?: { previous: Json[]; upcoming: Json[] };
}

interface Session {
  scenario: Scenario;
  playback: Json;
  queue: { previous: Json[]; upcoming: Json[] };
  received: Json[];
  sockets: Set<Bun.ServerWebSocket<{ session: string }>>;
}

const clone = <T>(value: T): T => structuredClone(value);
const sessions = new Map<string, Session>();

function newSession(scenario: Scenario = {}, sockets = new Set<Bun.ServerWebSocket<{ session: string }>>()): Session {
  return {
    scenario,
    playback: { ...clone(defaults.playback_state), ...clone(scenario.playback_state ?? {}) },
    queue: clone(scenario.queue ?? defaults.queue),
    received: [],
    sockets,
  };
}

function session(id: string): Session {
  let s = sessions.get(id);
  if (!s) sessions.set(id, (s = newSession()));
  return s;
}

const loggedIn = (s: Session) => s.scenario.logged_in ?? true;
const authState = (s: Session) => ({
  ...defaults.auth_state,
  logged_in: loggedIn(s),
  is_active: loggedIn(s) && s.playback.is_active,
});

const QUERY = new Set(["get_auth_state", "get_state", "get_queue"]);
const CONTROL = new Set([
  "play", "pause", "skip_next", "skip_prev", "seek", "set_volume", "set_shuffle",
  "set_repeat_context", "set_repeat_track", "add_to_queue", "activate", "deactivate",
]);

/** Field validation, mirroring the documented "missing/invalid fields" errors. */
function invalid(c: Json): string | undefined {
  const int = (v: unknown, min: number, max = Infinity) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
  switch (c.command) {
    case "seek": return int(c.position_ms, 0) ? undefined : "invalid position_ms";
    case "set_volume": return int(c.volume, 0, 100) ? undefined : "invalid volume";
    case "set_shuffle": case "set_repeat_context": case "set_repeat_track":
      return typeof c.enabled === "boolean" ? undefined : "invalid enabled";
    case "add_to_queue": return typeof c.uri === "string" && c.uri.startsWith("spotify:track:") ? undefined : "invalid uri";
    case "play": return c.uri === undefined || typeof c.uri === "string" ? undefined : "invalid uri";
    case "get_queue": return c.limit === undefined || int(c.limit, 0) ? undefined : "invalid limit";
  }
}

function broadcast(s: Session, event: Json): number {
  const text = JSON.stringify(event);
  for (const ws of s.sockets) ws.send(text);
  return s.sockets.size;
}

/** Applies an accepted control command and broadcasts the resulting events, like the daemon would. */
function apply(s: Session, c: Json): void {
  const p = s.playback;
  const options = () => broadcast(s, { type: "options_changed", options: p.options });
  switch (c.command) {
    case "play":
      p.status = "playing";
      return void broadcast(s, { type: "playback_changed", status: p.status });
    case "pause":
      p.status = "paused";
      return void broadcast(s, { type: "playback_changed", status: p.status });
    case "set_volume":
      p.volume = c.volume;
      return void broadcast(s, { type: "volume_changed", volume: p.volume });
    case "seek":
      p.position = { position_ms: c.position_ms, timestamp_ms: Date.now(), speed: p.status === "playing" ? 1 : 0 };
      return void broadcast(s, { type: "position_sync", position: p.position });
    case "set_shuffle":
      p.options.shuffle = c.enabled;
      return options();
    case "set_repeat_track":
      p.options.repeat = c.enabled ? "track" : p.options.repeat === "track" ? "off" : p.options.repeat;
      return options();
    case "set_repeat_context":
      p.options.repeat = c.enabled ? "context" : p.options.repeat === "context" ? "off" : p.options.repeat;
      return options();
    case "add_to_queue":
      s.queue.upcoming.unshift({ uid: c.uri, source: "queue", item: { uri: c.uri, entity_type: "track" } });
      return void broadcast(s, { type: "queue_changed", previous: s.queue.previous.slice(0, 10), upcoming: s.queue.upcoming.slice(0, 10) });
  }
}

function handle(ws: Bun.ServerWebSocket<{ session: string }>, raw: string): void {
  const s = session(ws.data.session);
  const send = (event: Json) => ws.send(JSON.stringify(event));
  let c: Json;
  try {
    c = JSON.parse(raw);
  } catch {
    return send({ type: "error", message: "malformed JSON" });
  }
  s.received.push(c);
  if (s.scenario.silent) return;
  if (c?.type !== "command") return send({ type: "error", message: "unknown message type" });
  if (!QUERY.has(c.command) && !CONTROL.has(c.command)) return send({ type: "error", message: "unknown command" });
  const bad = invalid(c);
  if (bad) return send({ type: "error", message: bad });
  const rejection = s.scenario.reject?.[c.command];
  if (rejection) return send({ type: "error", message: rejection });
  if (c.command === "get_auth_state") return send(authState(s));
  if (!loggedIn(s)) return send({ type: "error", message: "command requires authentication" });
  if (c.command === "get_state") return send(s.playback);
  if (c.command === "get_queue") {
    const n = c.limit || Infinity;
    return send({ type: "queue_changed", previous: s.queue.previous.slice(0, n), upcoming: s.queue.upcoming.slice(0, n) });
  }
  send({ type: "command_result", command: c.command });
  apply(s, c);
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}

const server = Bun.serve<{ session: string }>({
  hostname: arg("host") ?? "127.0.0.1",
  port: Number(arg("port") ?? 0),
  async fetch(req, server) {
    const url = new URL(req.url);
    const parts = url.pathname.split("/").filter(Boolean);
    // ws://host:port/ (session "") or ws://host:port/s/<id>
    const id = parts[0] === "s" ? (parts[1] ?? "") : "";
    const action = parts[0] === "s" ? parts[2] : parts[0];

    if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      return server.upgrade(req, { data: { session: id } }) ? undefined : json({ error: "upgrade failed" }, 400);
    }
    if (url.pathname === "/health") return json({ ok: true });
    const s = session(id);
    if (action === "scenario" && req.method === "PUT") {
      sessions.set(id, newSession((await req.json()) as Scenario, s.sockets));
      return json({ ok: true });
    }
    if (action === "broadcast" && req.method === "POST") return json({ sent: broadcast(s, (await req.json()) as Json) });
    if (action === "received" && req.method === "GET") return json(s.received);
    if (action === "disconnect" && req.method === "POST") {
      for (const ws of s.sockets) ws.close(1001, "fake daemon disconnect");
      return json({ ok: true });
    }
    return json({ error: "not found" }, 404);
  },
  websocket: {
    open(ws) {
      const s = session(ws.data.session);
      s.sockets.add(ws);
      ws.send(JSON.stringify(authState(s)));
      if (loggedIn(s)) ws.send(JSON.stringify(s.playback));
    },
    message(ws, message) {
      handle(ws, typeof message === "string" ? message : new TextDecoder().decode(message));
    },
    close(ws) {
      sessions.get(ws.data.session)?.sockets.delete(ws);
    },
  },
});

console.log(JSON.stringify({ port: server.port, url: `ws://${server.hostname}:${server.port}` }));
