import { AsyncChannel, Completer } from "@xtandard/lib";
import { SoloistConnectionError, SoloistServerError, SoloistTimeoutError } from "./errors.ts";
import { applyEvent, type PlaybackSnapshot } from "./state.ts";
import type {
  AuthStateEvent,
  ControlCommand,
  EventOf,
  PlaybackStateEvent,
  QueueChangedEvent,
  ReplyOf,
  RepeatMode,
  SoloistCommand,
  SoloistEvent,
  SoloistEventType,
} from "./types.ts";

/** The subset of the WHATWG `WebSocket` the client uses. */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: "open" | "close" | "error" | "message",
    listener: (event: any) => void,
  ): void;
}

export type WebSocketConstructor = new (url: string) => WebSocketLike;

export interface SoloistClientOptions {
  /** Full URL, e.g. `ws://127.0.0.1:9090`. Takes precedence over `host` / `port`. */
  url?: string;
  /** Host the daemon's `--ws` listens on. Default `127.0.0.1`. */
  host?: string;
  /** Port the daemon's `--ws` listens on. Required unless `url` is given. */
  port?: number;
  /** WebSocket implementation. Defaults to `globalThis.WebSocket` (browsers, Bun, Deno, Node ≥ 22). */
  WebSocket?: WebSocketConstructor;
  /** How long to wait for the connection and for each command's answer. `0` disables. Default 10 000 ms. */
  timeoutMs?: number;
}

export type CloseInfo = { code: number; reason: string };

type Listener<T extends SoloistEventType> = (event: EventOf<T>) => void;

interface Pending {
  command: string;
  expects: SoloistEventType;
  reply: Completer<SoloistEvent, Error>;
  timer: ReturnType<typeof setTimeout> | undefined;
}

const OPEN = 1;
const DEFAULT_TIMEOUT_MS = 10_000;

const REPLY_TYPE: Record<SoloistCommand["command"], SoloistEventType> = {
  get_auth_state: "auth_state",
  get_state: "playback_state",
  get_queue: "queue_changed",
  play: "command_result",
  pause: "command_result",
  skip_next: "command_result",
  skip_prev: "command_result",
  seek: "command_result",
  set_volume: "command_result",
  set_shuffle: "command_result",
  set_repeat_context: "command_result",
  set_repeat_track: "command_result",
  add_to_queue: "command_result",
  activate: "command_result",
  deactivate: "command_result",
};

/** Builds `ws://host:port`, bracketing IPv6 hosts. */
export function soloistUrl(host: string, port: number): string {
  const h = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `ws://${h}:${port}`;
}

function resolveUrl(options: SoloistClientOptions): string {
  if (options.url) return options.url;
  if (options.port === undefined) throw new TypeError("xoloist: pass `url` or `port`");
  return soloistUrl(options.host ?? "127.0.0.1", options.port);
}

function isEvent(value: unknown): value is SoloistEvent {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

function assertInt(name: string, value: number, min: number, max = Number.MAX_SAFE_INTEGER): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`xoloist: ${name} must be an integer in [${min}, ${max}], got ${value}`);
  }
}

/**
 * A client for one Soloist daemon's WebSocket API (`soloist --ws ADDR:PORT`).
 *
 * Create it with {@link connectSoloist}, or construct it and call {@link SoloistClient.connect}.
 *
 * Commands carry no request id in the protocol, so the client matches answers in order: the next
 * `error`, or the next event of the expected type, answers the oldest pending command.
 */
export class SoloistClient {
  readonly url: string;
  readonly #WebSocket: WebSocketConstructor;
  readonly #timeoutMs: number;
  #socket: WebSocketLike | undefined;
  #connecting: Promise<AuthStateEvent> | undefined;
  #pending: Pending[] = [];
  #listeners = new Map<SoloistEventType | "*", Set<(event: SoloistEvent) => void>>();
  #closeListeners = new Set<(info: CloseInfo) => void>();
  #channel = AsyncChannel.broadcast<SoloistEvent>();
  #authState: AuthStateEvent | undefined;
  #playback: PlaybackSnapshot | undefined;

  constructor(options: SoloistClientOptions) {
    this.url = resolveUrl(options);
    const WS = options.WebSocket ?? (globalThis as { WebSocket?: WebSocketConstructor }).WebSocket;
    if (!WS) {
      throw new TypeError(
        "xoloist: no global WebSocket; pass the `WebSocket` option (e.g. from the `ws` package)",
      );
    }
    this.#WebSocket = WS;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** Whether the socket is open. */
  get connected(): boolean {
    return this.#socket?.readyState === OPEN;
  }

  /** The latest `auth_state`, or `undefined` before the connection is up. */
  get authState(): AuthStateEvent | undefined {
    return this.#authState;
  }

  /**
   * The local playback snapshot: the last `playback_state` with later delta events applied.
   * `undefined` until the daemon sends a `playback_state` (on connect when logged in, or after
   * {@link getState}), and again after a logout.
   */
  get playback(): PlaybackSnapshot | undefined {
    return this.#playback;
  }

  /**
   * Opens the connection. Resolves with the `auth_state` the daemon sends on accept. Calling it
   * again while connecting or connected returns the same promise.
   */
  connect(): Promise<AuthStateEvent> {
    if (this.#connecting) return this.#connecting;
    if (this.#channel.closed) this.#channel.reset();
    const socket = new this.#WebSocket(this.url);
    this.#socket = socket;
    // A Completer settles once; later resolve/reject calls are ignored.
    const ready = new Completer<AuthStateEvent, Error>();
    const timer =
      this.#timeoutMs > 0
        ? setTimeout(() => {
            ready.reject(new SoloistTimeoutError("connect", this.#timeoutMs));
            socket.close();
          }, this.#timeoutMs)
        : undefined;

    socket.addEventListener("message", (message: { data: unknown }) => {
      const event = this.#handleMessage(message.data);
      if (event?.type === "auth_state") ready.resolve(event);
    });
    socket.addEventListener("error", () => {
      ready.reject(new SoloistConnectionError(`Could not connect to Soloist at ${this.url}`));
    });
    socket.addEventListener("close", (event: { code?: number; reason?: string }) => {
      const info = { code: event.code ?? 1006, reason: event.reason ?? "" };
      ready.reject(
        new SoloistConnectionError(`Soloist connection closed (${info.code}) before it was ready`),
      );
      this.#handleClose(socket, info);
    });

    this.#connecting = ready.promise().then(
      (auth) => {
        clearTimeout(timer);
        return auth;
      },
      (error: unknown) => {
        clearTimeout(timer);
        this.#connecting = undefined;
        throw error;
      },
    );
    return this.#connecting;
  }

  /** Closes the connection. Pending commands reject with {@link SoloistConnectionError}. */
  close(code = 1000, reason = ""): void {
    this.#socket?.close(code, reason);
  }

  [Symbol.dispose](): void {
    this.close();
  }

  /**
   * Listens for server events of one type, or `"*"` for all. Returns a function that removes the
   * listener.
   */
  on<T extends SoloistEventType>(type: T, listener: Listener<T>): () => void;
  on(type: "*", listener: (event: SoloistEvent) => void): () => void;
  on(type: SoloistEventType | "*", listener: (event: any) => void): () => void {
    let set = this.#listeners.get(type);
    if (!set) this.#listeners.set(type, (set = new Set()));
    set.add(listener);
    return () => set.delete(listener);
  }

  /** Listens for the connection closing. Returns a function that removes the listener. */
  onClose(listener: (info: CloseInfo) => void): () => void {
    this.#closeListeners.add(listener);
    return () => this.#closeListeners.delete(listener);
  }

  /**
   * Resolves with the next event of `type` that passes `filter`. Rejects if `signal` aborts or the
   * connection closes first.
   */
  once<T extends SoloistEventType>(
    type: T,
    options: { filter?: (event: EventOf<T>) => boolean; signal?: AbortSignal } = {},
  ): Promise<EventOf<T>> {
    const { filter, signal } = options;
    const next = new Completer<EventOf<T>, unknown>();
    if (signal?.aborted) {
      next.reject(signal.reason);
      return next.promise();
    }
    const onAbort = () => next.reject(signal!.reason);
    const off = this.on(type, ((event: EventOf<T>) => {
      if (!filter || filter(event)) next.resolve(event);
    }) as Listener<T>);
    const offClose = this.onClose((info) =>
      next.reject(new SoloistConnectionError(`Soloist connection closed (${info.code})`)),
    );
    signal?.addEventListener("abort", onAbort, { once: true });
    const cleanup = () => {
      off();
      offClose();
      signal?.removeEventListener("abort", onAbort);
    };
    return next.promise().finally(cleanup);
  }

  /**
   * Every server event as an async iterable, optionally only those of `type`. Iteration ends when
   * the connection closes; `break` stops listening.
   *
   * @example
   * ```ts
   * for await (const event of client.events("volume_changed")) console.log(event.volume);
   * ```
   */
  events(): AsyncIterable<SoloistEvent>;
  events<T extends SoloistEventType>(type: T): AsyncIterable<EventOf<T>>;
  events(type?: SoloistEventType): AsyncIterable<SoloistEvent> {
    const channel = this.#channel;
    if (type === undefined) return channel;
    return {
      async *[Symbol.asyncIterator]() {
        for await (const event of channel) if (event.type === type) yield event;
      },
    };
  }

  /**
   * Sends a raw command and resolves with its answer: `auth_state`, `playback_state` or
   * `queue_changed` for queries, `command_result` for control commands. Rejects with
   * {@link SoloistServerError} when the daemon answers with `error`.
   */
  send<C extends SoloistCommand>(command: C): Promise<ReplyOf<C>> {
    const socket = this.#socket;
    if (!socket || socket.readyState !== OPEN) {
      return Promise.reject(
        new SoloistConnectionError("Soloist is not connected; call connect() first"),
      );
    }
    const pending: Pending = {
      command: command.command,
      expects: REPLY_TYPE[command.command],
      reply: new Completer<SoloistEvent, Error>(),
      timer: undefined,
    };
    if (this.#timeoutMs > 0) {
      pending.timer = setTimeout(() => {
        this.#pending = this.#pending.filter((p) => p !== pending);
        pending.reply.reject(new SoloistTimeoutError(command.command, this.#timeoutMs));
      }, this.#timeoutMs);
    }
    this.#pending.push(pending);
    socket.send(JSON.stringify(command));
    return pending.reply.promise() as Promise<ReplyOf<C>>;
  }

  // -------------------------------------------------------------------------
  // Queries
  // -------------------------------------------------------------------------

  /** Login and active-device state. Works without a Connect login. */
  getAuthState(): Promise<AuthStateEvent> {
    return this.send({ type: "command", command: "get_auth_state" });
  }

  /** A full playback snapshot. Requires a Connect login. */
  getState(): Promise<PlaybackStateEvent> {
    return this.send({ type: "command", command: "get_state" });
  }

  /** The queue, `limit` entries per side (omitted or `0`: everything). Requires a Connect login. */
  getQueue(limit?: number): Promise<QueueChangedEvent> {
    if (limit === undefined) return this.send({ type: "command", command: "get_queue" });
    assertInt("limit", limit, 0);
    return this.send({ type: "command", command: "get_queue", limit });
  }

  // -------------------------------------------------------------------------
  // Controls: each resolves once the daemon accepts the command. The state change arrives later
  // as events (`playback_changed`, `volume_changed`, `options_changed`, ...).
  // -------------------------------------------------------------------------

  /** Resumes playback, or starts `uri` (a track, album, playlist or episode). */
  async play(uri?: string): Promise<void> {
    await this.#control(
      uri === undefined
        ? { type: "command", command: "play" }
        : { type: "command", command: "play", uri },
    );
  }

  async pause(): Promise<void> {
    await this.#control({ type: "command", command: "pause" });
  }

  async skipNext(): Promise<void> {
    await this.#control({ type: "command", command: "skip_next" });
  }

  /** Goes to the previous track, or restarts the current one. */
  async skipPrev(): Promise<void> {
    await this.#control({ type: "command", command: "skip_prev" });
  }

  async seek(positionMs: number): Promise<void> {
    assertInt("positionMs", positionMs, 0);
    await this.#control({ type: "command", command: "seek", position_ms: positionMs });
  }

  /** Sets the volume, 0–100. */
  async setVolume(volume: number): Promise<void> {
    assertInt("volume", volume, 0, 100);
    await this.#control({ type: "command", command: "set_volume", volume });
  }

  async setShuffle(enabled: boolean): Promise<void> {
    await this.#control({ type: "command", command: "set_shuffle", enabled });
  }

  async setRepeatContext(enabled: boolean): Promise<void> {
    await this.#control({ type: "command", command: "set_repeat_context", enabled });
  }

  async setRepeatTrack(enabled: boolean): Promise<void> {
    await this.#control({ type: "command", command: "set_repeat_track", enabled });
  }

  /**
   * Sets the repeat mode. The protocol has no single repeat command, so this sends the two
   * commands in the order the Soloist docs give.
   */
  async setRepeat(mode: RepeatMode): Promise<void> {
    if (mode === "track") {
      await this.setRepeatContext(false);
      await this.setRepeatTrack(true);
    } else {
      await this.setRepeatTrack(false);
      await this.setRepeatContext(mode === "context");
    }
  }

  /** Adds a track to the queue. Only track URIs are accepted. */
  async addToQueue(uri: string): Promise<void> {
    await this.#control({ type: "command", command: "add_to_queue", uri });
  }

  /** Makes this Soloist device the active Connect device. */
  async activate(): Promise<void> {
    await this.#control({ type: "command", command: "activate" });
  }

  /** Gives up active-device status. */
  async deactivate(): Promise<void> {
    await this.#control({ type: "command", command: "deactivate" });
  }

  // -------------------------------------------------------------------------

  #control(command: ControlCommand): Promise<ReplyOf<ControlCommand>> {
    return this.send(command);
  }

  #handleMessage(data: unknown): SoloistEvent | undefined {
    if (typeof data !== "string") return undefined;
    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      return undefined;
    }
    if (!isEvent(event)) return undefined;

    if (event.type === "auth_state") this.#authState = event;
    else if (event.type === "device_changed" && this.#authState) {
      this.#authState = {
        ...this.#authState,
        is_active: event.is_active,
        device_name: event.device_name,
      };
    }
    this.#playback = applyEvent(this.#playback, event);

    const head = this.#pending[0];
    if (head && (event.type === "error" || event.type === head.expects)) {
      this.#pending.shift();
      clearTimeout(head.timer);
      if (event.type === "error")
        head.reply.reject(new SoloistServerError(event.message, head.command));
      else head.reply.resolve(event);
    }

    this.#emit(event.type, event);
    this.#emit("*", event);
    this.#channel.push(event);
    return event;
  }

  #emit(key: SoloistEventType | "*", event: SoloistEvent): void {
    const set = this.#listeners.get(key);
    if (!set) return;
    for (const listener of Array.from(set)) {
      try {
        listener(event);
      } catch (error) {
        queueMicrotask(() => {
          throw error;
        });
      }
    }
  }

  #handleClose(socket: WebSocketLike, info: CloseInfo): void {
    if (socket !== this.#socket) return;
    this.#socket = undefined;
    this.#connecting = undefined;
    const pending = this.#pending;
    this.#pending = [];
    for (const p of pending) {
      clearTimeout(p.timer);
      p.reply.reject(
        new SoloistConnectionError(
          `Soloist connection closed (${info.code}) before "${p.command}" was answered`,
        ),
      );
    }
    this.#channel.close();
    for (const listener of Array.from(this.#closeListeners)) listener(info);
  }
}

/** Creates a client and waits until it is connected. */
export async function connectSoloist(options: SoloistClientOptions): Promise<SoloistClient> {
  const client = new SoloistClient(options);
  await client.connect();
  return client;
}
