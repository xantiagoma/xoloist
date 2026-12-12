/**
 * Wire types for the Soloist WebSocket API.
 *
 * Field names match the protocol exactly (snake_case). See
 * https://developer.spotify.com/personal/documentation/soloist/reference/websocket-api
 */

/** Widens a string-literal union while keeping editor autocomplete for the known members. */
export type LooseString<T extends string> = T | (string & {});

// ---------------------------------------------------------------------------
// Entities
// ---------------------------------------------------------------------------

export type EntityType = LooseString<
  "track" | "episode" | "artist" | "album" | "playlist" | "show" | "ad" | "unknown" | ""
>;

export type CoverSize = LooseString<"small" | "default" | "large" | "xlarge">;

export interface CoverImage {
  url: string;
  size: CoverSize;
}

export interface EntityDecorations {
  identity?: { name?: string };
  visual_identity?: { cover?: CoverImage[] };
  /** For example, the album of a track or the show of an episode. */
  parent?: { entity: Entity };
  creators?: Array<{ entity: Entity }>;
  playback?: {
    duration_ms?: number;
    /** For example `explicit` or `south_korea_19`. */
    content_ratings?: string[];
  };
}

/**
 * A Spotify entity (track, episode, album, playlist, ...).
 *
 * `uri` is `""` when there is no top-level entity; nested entities may omit it.
 */
export interface Entity {
  uri?: string;
  entity_type: EntityType;
  decorations?: EntityDecorations;
}

// ---------------------------------------------------------------------------
// Playback state
// ---------------------------------------------------------------------------

export type PlaybackStatus = LooseString<"idle" | "playing" | "paused" | "buffering">;

export type RepeatMode = "off" | "context" | "track";

export interface PlaybackPosition {
  position_ms: number;
  /** Unix epoch milliseconds on the daemon's clock when `position_ms` was sampled. */
  timestamp_ms: number;
  /** Playback rate. `0` means the position is not advancing. */
  speed: number;
}

export interface PlaybackOptions {
  shuffle: boolean;
  repeat: LooseString<RepeatMode>;
  playback_speed: number;
  modes: {
    context_enhancement?: LooseString<"NONE" | "RECOMMENDATION">;
    [mode: string]: unknown;
  };
}

/** Parameters of an available action. Empty for most actions. */
export interface ActionParams {
  /** Seek step for `seek_forward` / `seek_backward`, e.g. `15000`. */
  step_ms?: number;
  [param: string]: unknown;
}

export type PlayerAction =
  | "pause"
  | "play"
  | "seek"
  | "seek_forward"
  | "seek_backward"
  | "skip_next"
  | "skip_prev"
  | "add_to_queue"
  | "shuffle"
  | "set_repeat";

/** Actions the current item allows. A missing key means the action is not allowed right now. */
export type AvailableActions = Partial<Record<LooseString<PlayerAction>, ActionParams>>;

export type QueueSource = LooseString<"context" | "queue" | "autoplay">;

export interface QueueEntry {
  /** Stable entry id when available, otherwise the item URI. */
  uid: string;
  source: QueueSource;
  item: Entity;
}

// ---------------------------------------------------------------------------
// Server → client events
// ---------------------------------------------------------------------------

export interface AuthStateEvent {
  type: "auth_state";
  logged_in: boolean;
  is_active: boolean;
  device_name: string;
}

export interface PlaybackStateEvent {
  type: "playback_state";
  status: PlaybackStatus;
  item: Entity;
  context: Entity;
  position: PlaybackPosition;
  /** 0–100. */
  volume: number;
  is_active: boolean;
  options: PlaybackOptions;
  available_actions: AvailableActions;
}

export interface TrackChangedEvent {
  type: "track_changed";
  item: Entity;
}

export interface PlaybackChangedEvent {
  type: "playback_changed";
  status: PlaybackStatus;
}

export interface VolumeChangedEvent {
  type: "volume_changed";
  volume: number;
}

export interface DeviceChangedEvent {
  type: "device_changed";
  is_active: boolean;
  device_name: string;
}

export interface ContextChangedEvent {
  type: "context_changed";
  context: Entity;
}

export interface OptionsChangedEvent {
  type: "options_changed";
  options: PlaybackOptions;
}

export interface PositionSyncEvent {
  type: "position_sync";
  position: PlaybackPosition;
}

export interface QueueChangedEvent {
  type: "queue_changed";
  /** Most recent first. Broadcasts carry at most 10 entries per side. */
  previous: QueueEntry[];
  /** Next first. Broadcasts carry at most 10 entries per side. */
  upcoming: QueueEntry[];
}

/** The daemon accepted and dispatched a control command. It does not mean the state changed yet. */
export interface CommandResultEvent {
  type: "command_result";
  command: string;
}

/** Sent only to the client whose message caused it. The connection stays open. */
export interface ErrorEvent {
  type: "error";
  message: string;
}

export type SoloistEvent =
  | AuthStateEvent
  | PlaybackStateEvent
  | TrackChangedEvent
  | PlaybackChangedEvent
  | VolumeChangedEvent
  | DeviceChangedEvent
  | ContextChangedEvent
  | OptionsChangedEvent
  | PositionSyncEvent
  | QueueChangedEvent
  | CommandResultEvent
  | ErrorEvent;

export type SoloistEventType = SoloistEvent["type"];

/** The event whose `type` is `T`. */
export type EventOf<T extends SoloistEventType> = Extract<SoloistEvent, { type: T }>;

// ---------------------------------------------------------------------------
// Client → server commands
// ---------------------------------------------------------------------------

type Cmd<C extends string, F = {}> = { type: "command"; command: C } & F;

export type GetAuthStateCommand = Cmd<"get_auth_state">;
export type GetStateCommand = Cmd<"get_state">;
/** `limit` omitted or `0` returns the whole queue. */
export type GetQueueCommand = Cmd<"get_queue", { limit?: number }>;

export type PlayCommand = Cmd<"play", { uri?: string }>;
export type PauseCommand = Cmd<"pause">;
export type SkipNextCommand = Cmd<"skip_next">;
export type SkipPrevCommand = Cmd<"skip_prev">;
export type SeekCommand = Cmd<"seek", { position_ms: number }>;
export type SetVolumeCommand = Cmd<"set_volume", { volume: number }>;
export type SetShuffleCommand = Cmd<"set_shuffle", { enabled: boolean }>;
export type SetRepeatContextCommand = Cmd<"set_repeat_context", { enabled: boolean }>;
export type SetRepeatTrackCommand = Cmd<"set_repeat_track", { enabled: boolean }>;
export type AddToQueueCommand = Cmd<"add_to_queue", { uri: string }>;
export type ActivateCommand = Cmd<"activate">;
export type DeactivateCommand = Cmd<"deactivate">;

export type QueryCommand = GetAuthStateCommand | GetStateCommand | GetQueueCommand;

export type ControlCommand =
  | PlayCommand
  | PauseCommand
  | SkipNextCommand
  | SkipPrevCommand
  | SeekCommand
  | SetVolumeCommand
  | SetShuffleCommand
  | SetRepeatContextCommand
  | SetRepeatTrackCommand
  | AddToQueueCommand
  | ActivateCommand
  | DeactivateCommand;

export type SoloistCommand = QueryCommand | ControlCommand;

export type SoloistCommandName = SoloistCommand["command"];

/** The event a command is answered with (besides `error`). */
export type ReplyOf<C extends SoloistCommand> = C extends GetAuthStateCommand
  ? AuthStateEvent
  : C extends GetStateCommand
    ? PlaybackStateEvent
    : C extends GetQueueCommand
      ? QueueChangedEvent
      : CommandResultEvent;
