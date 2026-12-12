import { AsyncChannel, Completer } from "@xtandard/lib";
import { SoloistConnectionError, SoloistServerError, SoloistTimeoutError } from "./errors.ts";
import {
  abortableIterator,
  backoffDelay,
  race,
  sleep,
  type BackoffOptions,
} from "./internal/async.ts";
import { nowPlaying, type NowPlaying } from "./now-playing.ts";
import { applyEvent, estimatePosition, type PlaybackSnapshot } from "./state.ts";
import type {
  AuthStateEvent,
  CoverSize,
  PlayerAction,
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
  /**
   * Reconnect automatically, with exponential backoff and jitter, when an established connection
   * drops (Soloist restarted, network hiccup). Listeners, `events()` and the other iterators keep
   * working across reconnects; the daemon resends `auth_state` and `playback_state`, so the
   * snapshot refreshes. Commands in flight when the connection drops still reject. Off by default.
   * The first {@link SoloistClient.connect} is not retried.
   */
  reconnect?: boolean | ReconnectOptions;
}

export interface ReconnectOptions extends BackoffOptions {
  /** Give up (and close for good) after this many failed attempts in a row. Default: never. */
  maxAttempts?: number;
  /**
   * Called before each attempt to get the URL to try, e.g. to re-read `ws.port` after Soloist
   * restarted on a new port (`connectLocalSoloist` does this). A rejection counts as a failed
   * attempt. Default: keep the current URL.
   */
  resolveUrl?: () => string | Promise<string>;
}

/** Why a socket closed. `reconnecting` is true when the client will try to reconnect. */
export type CloseInfo = { code: number; reason: string; reconnecting: boolean };

/**
 * `idle`: never connected · `connecting`: first connect · `open` · `reconnecting`: waiting for or
 * attempting a reconnect · `closed`: closed for good (by {@link SoloistClient.close}, or the
 * connection dropped without `reconnect`, or reconnect gave up).
 */
export type ConnectionStatus = "idle" | "connecting" | "open" | "reconnecting" | "closed";

/** Per-call options for commands. */
export interface CommandOptions {
  /** Abort waiting. The command may still have been sent and executed. */
  signal?: AbortSignal;
  /** Overrides the client's `timeoutMs` for this call. `0` disables. */
  timeoutMs?: number;
}

/** Options for control methods. */
export interface ControlOptions extends CommandOptions {
  /**
   * Resolve once the change is visible in {@link SoloistClient.playback}, not just accepted by the
   * daemon: e.g. `setVolume(30, { applied: true })` resolves after the snapshot's volume is 30.
   */
  applied?: boolean;
}

/** Options for waiting on state. */
export interface WaitOptions {
  signal?: AbortSignal;
  /** Reject with {@link SoloistTimeoutError} after this long. Default: no timeout. */
  timeoutMs?: number;
}

/** Options for the async iterators. */
export interface IterateOptions {
  /** Ends the iteration (cleanly, without throwing) when aborted. */
  signal?: AbortSignal;
}

type Listener<T extends SoloistEventType> = (event: EventOf<T>) => void;

interface Pending {
  command: string;
  expects: SoloistEventType;
  reply: Completer<SoloistEvent, Error>;
}

/** What "applied" means for a control command: a snapshot predicate, or the next full state. */
type Applied = ((state: PlaybackSnapshot) => boolean) | "next_state";

const OPEN = 1;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_SEEK_STEP_MS = 15_000;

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
 * `error`, or the next event of the expected type, answers the oldest pending command. A command
 * that timed out or was aborted keeps its place, so its late answer is discarded instead of being
 * taken for the next command's.
 */
export class SoloistClient {
  #url: string;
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
  #status: ConnectionStatus = "idle";
  #statusListeners = new Set<(status: ConnectionStatus) => void>();
  /** Fired when the client closes for good (not on a transient drop that will reconnect). */
  #endListeners = new Set<(info: CloseInfo) => void>();
  readonly #reconnect: ReconnectOptions | undefined;
  #closing = false;
  #reconnectAbort: AbortController | undefined;

  constructor(options: SoloistClientOptions) {
    this.#url = resolveUrl(options);
    const WS = options.WebSocket ?? (globalThis as { WebSocket?: WebSocketConstructor }).WebSocket;
    if (!WS) {
      throw new TypeError(
        "xoloist: no global WebSocket; pass the `WebSocket` option (e.g. from the `ws` package)",
      );
    }
    this.#WebSocket = WS;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#reconnect =
      options.reconnect === true ? {} : options.reconnect ? options.reconnect : undefined;
  }

  /** The daemon's WebSocket URL (updated by `reconnect.resolveUrl`). */
  get url(): string {
    return this.#url;
  }

  /** The connection status; see {@link ConnectionStatus}. */
  get status(): ConnectionStatus {
    return this.#status;
  }

  /** Listens for status changes. Returns a function that removes the listener. */
  onStatus(listener: (status: ConnectionStatus) => void): () => void {
    this.#statusListeners.add(listener);
    return () => this.#statusListeners.delete(listener);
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
   * again while connecting or connected returns the same promise. After the client closed, it
   * connects again (and the iterators start over).
   */
  connect(): Promise<AuthStateEvent> {
    if (this.#connecting) return this.#connecting;
    this.#closing = false;
    this.#reconnectAbort?.abort(); // connect now instead of waiting for the next attempt
    this.#reconnectAbort = undefined;
    if (this.#channel.closed) this.#channel.reset();
    this.#setStatus("connecting");
    return this.#open();
  }

  /**
   * Closes the connection for good: no reconnect. Pending commands reject with
   * {@link SoloistConnectionError}; iterators end.
   */
  close(code = 1000, reason = ""): void {
    this.#closing = true;
    this.#reconnectAbort?.abort();
    if (this.#socket) this.#socket.close(code, reason);
    else if (this.#status === "reconnecting") this.#end({ code, reason, reconnecting: false });
  }

  [Symbol.dispose](): void {
    this.close();
  }

  #open(): Promise<AuthStateEvent> {
    const socket = new this.#WebSocket(this.url);
    this.#socket = socket;
    let opened = false;
    // A Completer settles once; later resolve/reject calls are ignored.
    const ready = new Completer<AuthStateEvent, Error>();

    socket.addEventListener("message", (message: { data: unknown }) => {
      this.#handleMessage(message.data, (event) => {
        // Open before listeners see the first auth_state, so they observe status "open".
        if (event.type !== "auth_state" || opened) return;
        opened = true;
        this.#setStatus("open");
        ready.resolve(event);
      });
    });
    socket.addEventListener("error", () => {
      ready.reject(new SoloistConnectionError(`Could not connect to Soloist at ${this.url}`));
    });
    socket.addEventListener("close", (event: { code?: number; reason?: string }) => {
      const code = event.code ?? 1006;
      ready.reject(
        new SoloistConnectionError(`Soloist connection closed (${code}) before it was ready`),
      );
      this.#handleClose(socket, { code, reason: event.reason ?? "" }, opened);
    });

    this.#connecting = race(ready.promise(), {
      timeoutMs: this.#timeoutMs,
      onTimeout: () => {
        socket.close();
        return new SoloistTimeoutError("connect", this.#timeoutMs);
      },
    }).then(
      (auth) => auth,
      (error: unknown) => {
        if (this.#socket === socket) this.#connecting = undefined;
        throw error;
      },
    );
    return this.#connecting;
  }

  async #reconnectLoop(): Promise<void> {
    const options = this.#reconnect ?? {};
    const maxAttempts = options.maxAttempts ?? Number.POSITIVE_INFINITY;
    const abort = (this.#reconnectAbort = new AbortController());
    this.#setStatus("reconnecting");
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await sleep(backoffDelay(attempt, options), abort.signal);
        if (options.resolveUrl) this.#url = await options.resolveUrl();
        if (abort.signal.aborted) return;
        await this.#open();
        this.#reconnectAbort = undefined;
        return;
      } catch {
        if (abort.signal.aborted) return; // close() already ended the client
      }
    }
    this.#reconnectAbort = undefined;
    this.#end({ code: 1006, reason: "reconnect gave up", reconnecting: false });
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
   * client closes for good first (a drop that will reconnect keeps waiting).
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
    const offClose = this.#onEnd((info) =>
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
   * the client closes for good or `signal` aborts; `break` stops listening. With `reconnect` it
   * continues across reconnects.
   *
   * @example
   * ```ts
   * for await (const event of client.events("volume_changed")) console.log(event.volume);
   * ```
   */
  events(options?: IterateOptions): AsyncIterable<SoloistEvent>;
  events<T extends SoloistEventType>(type: T, options?: IterateOptions): AsyncIterable<EventOf<T>>;
  events(
    typeOrOptions?: SoloistEventType | IterateOptions,
    maybeOptions?: IterateOptions,
  ): AsyncIterable<SoloistEvent> {
    const type = typeof typeOrOptions === "string" ? typeOrOptions : undefined;
    const { signal } = (typeof typeOrOptions === "object" ? typeOrOptions : maybeOptions) ?? {};
    const channel = this.#channel;
    return {
      async *[Symbol.asyncIterator]() {
        const source = abortableIterator(channel[Symbol.asyncIterator](), signal);
        for await (const event of source) if (!type || event.type === type) yield event;
      },
    };
  }

  /**
   * The playback snapshot after every change: first the current one (if any), then one per event
   * that changes it. Same lifetime rules as {@link events}.
   *
   * @example
   * ```ts
   * for await (const state of client.snapshots()) render(state);
   * ```
   */
  async *snapshots(options: IterateOptions = {}): AsyncGenerator<PlaybackSnapshot> {
    const source = abortableIterator(this.#channel[Symbol.asyncIterator](), options.signal);
    let last = this.#playback;
    if (last) yield last;
    for await (const _ of source) {
      const current = this.#playback;
      if (current && current !== last) yield current;
      last = current;
    }
  }

  /** A display-ready view of what is playing, or `undefined` without a snapshot. */
  nowPlaying(options: { coverSize?: CoverSize } = {}): NowPlaying | undefined {
    return this.#playback && nowPlaying(this.#playback, options);
  }

  /**
   * {@link NowPlaying} on every change, and every `intervalMs` while playing (for progress bars;
   * default 1000, `0` disables ticks). Same lifetime rules as {@link events}.
   *
   * @example
   * ```ts
   * for await (const np of client.nowPlayingUpdates({ intervalMs: 500 })) {
   *   console.log(np.title, np.artists.join(", "), Math.round((np.progress ?? 0) * 100) + "%");
   * }
   * ```
   */
  async *nowPlayingUpdates(
    options: IterateOptions & { intervalMs?: number; coverSize?: CoverSize } = {},
  ): AsyncGenerator<NowPlaying> {
    const { intervalMs = 1000, coverSize, signal } = options;
    // One queue for both sources: snapshot changes and timer ticks.
    const wake = AsyncChannel.create<"change" | "tick">();
    let last = this.#playback;
    const offEvent = this.on("*", () => {
      if (this.#playback !== last) wake.push("change");
    });
    const offEnd = this.#onEnd(() => wake.close());
    const timer =
      intervalMs > 0
        ? setInterval(() => {
            if (this.#playback && this.#playback.position.speed > 0) wake.push("tick");
          }, intervalMs)
        : undefined;
    try {
      if (this.#channel.closed) return;
      if (last) yield nowPlaying(last, { coverSize });
      for await (const reason of abortableIterator(wake[Symbol.asyncIterator](), signal)) {
        const current = this.#playback;
        if (!current || (reason === "change" && current === last)) continue; // already yielded
        last = current;
        yield nowPlaying(current, { coverSize });
      }
    } finally {
      offEvent();
      offEnd();
      clearInterval(timer);
      wake.close();
    }
  }

  /**
   * Resolves with the playback snapshot once `predicate` holds, checking the current snapshot
   * first. Rejects on `signal`, `timeoutMs` ({@link SoloistTimeoutError}) or when the client
   * closes for good.
   *
   * @example
   * ```ts
   * await client.waitFor((s) => s.status === "paused", { timeoutMs: 5000 });
   * ```
   */
  waitFor(
    predicate: (state: PlaybackSnapshot) => boolean,
    options: WaitOptions = {},
  ): Promise<PlaybackSnapshot> {
    return this.#waitState((state) => predicate(state), "waitFor", options);
  }

  #waitState(
    check: (state: PlaybackSnapshot, event: SoloistEvent | undefined) => boolean,
    label: string,
    options: WaitOptions,
    checkCurrent = true,
  ): Promise<PlaybackSnapshot> {
    const done = new Completer<PlaybackSnapshot, unknown>();
    const test = (event?: SoloistEvent) => {
      const state = this.#playback;
      if (!state) return;
      try {
        if (check(state, event)) done.resolve(state);
      } catch (error) {
        done.reject(error);
      }
    };
    if (checkCurrent) test();
    const off = this.on("*", (event) => test(event));
    const offEnd = this.#onEnd((info) =>
      done.reject(new SoloistConnectionError(`Soloist connection closed (${info.code})`)),
    );
    return race(done.promise(), {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      onTimeout: () => new SoloistTimeoutError(label, options.timeoutMs!),
    }).finally(() => {
      off();
      offEnd();
    });
  }

  // -------------------------------------------------------------------------
  // Available actions
  // -------------------------------------------------------------------------

  /** Whether the current item allows `action` (from the snapshot's `available_actions`). */
  can(action: PlayerAction | (string & {})): boolean {
    return this.#playback?.available_actions[action] !== undefined;
  }

  /**
   * Sends a raw command and resolves with its answer: `auth_state`, `playback_state` or
   * `queue_changed` for queries, `command_result` for control commands. Rejects with
   * {@link SoloistServerError} when the daemon answers with `error`.
   */
  send<C extends SoloistCommand>(command: C, options: CommandOptions = {}): Promise<ReplyOf<C>> {
    const socket = this.#socket;
    if (!socket || socket.readyState !== OPEN) {
      return Promise.reject(
        new SoloistConnectionError("Soloist is not connected; call connect() first"),
      );
    }
    if (options.signal?.aborted) return Promise.reject(options.signal.reason);
    const pending: Pending = {
      command: command.command,
      expects: REPLY_TYPE[command.command],
      reply: new Completer<SoloistEvent, Error>(),
    };
    // On timeout/abort the entry stays queued: its late answer must not answer the next command.
    this.#pending.push(pending);
    socket.send(JSON.stringify(command));
    const timeoutMs = options.timeoutMs ?? this.#timeoutMs;
    return race(pending.reply.promise(), {
      signal: options.signal,
      timeoutMs,
      onTimeout: () => new SoloistTimeoutError(command.command, timeoutMs),
    }) as Promise<ReplyOf<C>>;
  }

  // -------------------------------------------------------------------------
  // Queries
  // -------------------------------------------------------------------------

  /** Login and active-device state. Works without a Connect login. */
  getAuthState(options?: CommandOptions): Promise<AuthStateEvent> {
    return this.send({ type: "command", command: "get_auth_state" }, options);
  }

  /** A full playback snapshot. Requires a Connect login. */
  getState(options?: CommandOptions): Promise<PlaybackStateEvent> {
    return this.send({ type: "command", command: "get_state" }, options);
  }

  /** The queue, `limit` entries per side (omitted or `0`: everything). Requires a Connect login. */
  getQueue(limit?: number, options?: CommandOptions): Promise<QueueChangedEvent> {
    if (limit === undefined) return this.send({ type: "command", command: "get_queue" }, options);
    assertInt("limit", limit, 0);
    return this.send({ type: "command", command: "get_queue", limit }, options);
  }

  // -------------------------------------------------------------------------
  // Controls: each resolves once the daemon accepts the command (`command_result`); the change
  // arrives as events. Pass `{ applied: true }` to resolve once it shows in `playback` instead.
  // -------------------------------------------------------------------------

  /**
   * Resumes playback, or starts `uri` (a track, album, playlist or episode). Applied: status
   * `playing` (resume), or the daemon's next full `playback_state` (with `uri`).
   */
  async play(uri?: string, options?: ControlOptions): Promise<void> {
    if (uri === undefined) {
      await this.#control(
        { type: "command", command: "play" },
        options,
        (s) => s.status === "playing",
      );
    } else {
      await this.#control({ type: "command", command: "play", uri }, options, "next_state");
    }
  }

  /** Pauses. Applied: status `paused`. */
  async pause(options?: ControlOptions): Promise<void> {
    await this.#control(
      { type: "command", command: "pause" },
      options,
      (s) => s.status === "paused",
    );
  }

  /** Skips to the next track. Applied: the daemon's next full `playback_state` (new item). */
  async skipNext(options?: ControlOptions): Promise<void> {
    await this.#control({ type: "command", command: "skip_next" }, options, "next_state");
  }

  /** Goes to the previous track, or restarts the current one. Applied: next `playback_state`. */
  async skipPrev(options?: ControlOptions): Promise<void> {
    await this.#control({ type: "command", command: "skip_prev" }, options, "next_state");
  }

  /** Seeks to `positionMs`. Applied: the daemon's next full `playback_state`. */
  async seek(positionMs: number, options?: ControlOptions): Promise<void> {
    assertInt("positionMs", positionMs, 0);
    await this.#control(
      { type: "command", command: "seek", position_ms: positionMs },
      options,
      "next_state",
    );
  }

  /**
   * Seeks relative to the estimated current position, clamped to [0, duration]. Needs a snapshot.
   */
  async seekBy(deltaMs: number, options?: ControlOptions): Promise<void> {
    const state = this.#playback;
    if (!state) throw new SoloistConnectionError("No playback state yet; seekBy needs a snapshot");
    const durationMs = state.item.decorations?.playback?.duration_ms;
    const target = estimatePosition(state.position, { durationMs }) + deltaMs;
    const clamped = Math.max(0, Math.min(durationMs ?? Number.POSITIVE_INFINITY, target));
    await this.seek(Math.round(clamped), options);
  }

  /** Seeks forward by the step Soloist advertises in `available_actions.seek_forward` (default 15 s). */
  seekForward(options?: ControlOptions): Promise<void> {
    return this.seekBy(this.#step("seek_forward"), options);
  }

  /** Seeks back by the step Soloist advertises in `available_actions.seek_backward` (default 15 s). */
  seekBackward(options?: ControlOptions): Promise<void> {
    return this.seekBy(-this.#step("seek_backward"), options);
  }

  /** Sets the volume, 0–100. Applied: the snapshot's volume is `volume`. */
  async setVolume(volume: number, options?: ControlOptions): Promise<void> {
    assertInt("volume", volume, 0, 100);
    await this.#control(
      { type: "command", command: "set_volume", volume },
      options,
      (s) => s.volume === volume,
    );
  }

  /** Turns shuffle on or off. Applied: the snapshot's `options.shuffle` matches. */
  async setShuffle(enabled: boolean, options?: ControlOptions): Promise<void> {
    await this.#control(
      { type: "command", command: "set_shuffle", enabled },
      options,
      (s) => s.options.shuffle === enabled,
    );
  }

  async setRepeatContext(enabled: boolean, options?: ControlOptions): Promise<void> {
    await this.#control(
      { type: "command", command: "set_repeat_context", enabled },
      options,
      (s) => (s.options.repeat === "context") === enabled,
    );
  }

  async setRepeatTrack(enabled: boolean, options?: ControlOptions): Promise<void> {
    await this.#control(
      { type: "command", command: "set_repeat_track", enabled },
      options,
      (s) => (s.options.repeat === "track") === enabled,
    );
  }

  /**
   * Sets the repeat mode. The protocol has no single repeat command, so this sends the two
   * commands in the order the Soloist docs give. Applied: the snapshot's `options.repeat` is `mode`.
   */
  async setRepeat(mode: RepeatMode, options: ControlOptions = {}): Promise<void> {
    const { applied, ...rest } = options;
    const waiter = applied
      ? this.#appliedWaiter((s) => s.options.repeat === mode, "set_repeat", rest)
      : undefined;
    try {
      if (mode === "track") {
        await this.setRepeatContext(false, rest);
        await this.setRepeatTrack(true, rest);
      } else {
        await this.setRepeatTrack(false, rest);
        await this.setRepeatContext(mode === "context", rest);
      }
    } catch (error) {
      waiter?.cancel();
      throw error;
    }
    await waiter?.promise;
  }

  /** Adds a track to the queue. Only track URIs are accepted. */
  async addToQueue(uri: string, options?: CommandOptions): Promise<void> {
    await this.#control({ type: "command", command: "add_to_queue", uri }, options);
  }

  /** Makes this Soloist device the active Connect device. */
  async activate(options?: CommandOptions): Promise<void> {
    await this.#control({ type: "command", command: "activate" }, options);
  }

  /** Gives up active-device status. */
  async deactivate(options?: CommandOptions): Promise<void> {
    await this.#control({ type: "command", command: "deactivate" }, options);
  }

  // -------------------------------------------------------------------------

  async #control(
    command: ControlCommand,
    options: ControlOptions = {},
    applied?: Applied,
  ): Promise<void> {
    const { applied: wantApplied, ...rest } = options;
    // Register before sending: the effect can arrive before the reply (volume_changed does).
    const waiter =
      wantApplied && applied ? this.#appliedWaiter(applied, command.command, rest) : undefined;
    try {
      await this.send(command, rest);
    } catch (error) {
      waiter?.cancel();
      throw error;
    }
    await waiter?.promise;
  }

  #appliedWaiter(
    applied: Applied,
    label: string,
    options: CommandOptions,
  ): { promise: Promise<PlaybackSnapshot>; cancel: () => void } {
    const cancel = new AbortController();
    const signal = options.signal
      ? AbortSignal.any([options.signal, cancel.signal])
      : cancel.signal;
    const timeoutMs = options.timeoutMs ?? this.#timeoutMs;
    const promise =
      applied === "next_state"
        ? this.#waitState(
            (_, event) => event?.type === "playback_state",
            label,
            { signal, timeoutMs },
            false,
          )
        : this.#waitState(applied, label, { signal, timeoutMs });
    promise.catch(() => {}); // observed by the caller only after send() succeeds
    return { promise, cancel: () => cancel.abort() };
  }

  #step(action: "seek_forward" | "seek_backward"): number {
    const step = this.#playback?.available_actions[action]?.step_ms;
    return typeof step === "number" && step > 0 ? step : DEFAULT_SEEK_STEP_MS;
  }

  #setStatus(status: ConnectionStatus): void {
    if (this.#status === status) return;
    this.#status = status;
    for (const listener of Array.from(this.#statusListeners)) listener(status);
  }

  #onEnd(listener: (info: CloseInfo) => void): () => void {
    this.#endListeners.add(listener);
    return () => this.#endListeners.delete(listener);
  }

  #end(info: CloseInfo): void {
    this.#setStatus("closed");
    this.#channel.close();
    for (const listener of Array.from(this.#endListeners)) listener(info);
  }

  #handleMessage(
    data: unknown,
    beforeEmit?: (event: SoloistEvent) => void,
  ): SoloistEvent | undefined {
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
      if (event.type === "error")
        head.reply.reject(new SoloistServerError(event.message, head.command));
      else head.reply.resolve(event);
    }

    beforeEmit?.(event);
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

  #handleClose(
    socket: WebSocketLike,
    closed: Omit<CloseInfo, "reconnecting">,
    opened: boolean,
  ): void {
    if (socket !== this.#socket) return;
    this.#socket = undefined;
    this.#connecting = undefined;
    const pending = this.#pending;
    this.#pending = [];
    for (const p of pending) {
      p.reply.reject(
        new SoloistConnectionError(
          `Soloist connection closed (${closed.code}) before "${p.command}" was answered`,
        ),
      );
    }
    // A failed attempt inside the reconnect loop: the loop decides what comes next.
    if (this.#reconnectAbort && !opened) return;
    const reconnecting = opened && this.#reconnect !== undefined && !this.#closing;
    const info = { ...closed, reconnecting };
    for (const listener of Array.from(this.#closeListeners)) listener(info);
    if (reconnecting) void this.#reconnectLoop();
    else this.#end(info);
  }
}

/** Creates a client and waits until it is connected. */
export async function connectSoloist(options: SoloistClientOptions): Promise<SoloistClient> {
  const client = new SoloistClient(options);
  await client.connect();
  return client;
}
