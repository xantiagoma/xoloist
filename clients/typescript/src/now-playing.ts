import { estimatePosition, type PlaybackSnapshot } from "./state.ts";
import type { CoverSize, Entity, PlaybackStatus } from "./types.ts";

const COVER_ORDER = ["small", "default", "large", "xlarge"];

/**
 * The cover URL of `entity` (or of its parent, e.g. a track's album) closest to `size`: the
 * requested size if present, else the next larger one, else the largest available.
 */
export function coverUrl(
  entity: Entity | undefined,
  size: CoverSize = "default",
): string | undefined {
  const covers =
    entity?.decorations?.visual_identity?.cover ??
    entity?.decorations?.parent?.entity.decorations?.visual_identity?.cover;
  if (!covers?.length) return undefined;
  const rank = (s: string) => {
    const i = COVER_ORDER.indexOf(s);
    return i === -1 ? COVER_ORDER.length : i;
  };
  const wanted = rank(size);
  const sorted = [...covers].sort((a, b) => rank(a.size) - rank(b.size));
  return (sorted.find((c) => rank(c.size) >= wanted) ?? sorted.at(-1))?.url;
}

/** A flat, display-ready view of what is playing. */
export interface NowPlaying {
  /** Item URI (`""` when nothing is loaded). */
  uri: string;
  /** `track`, `episode`, `ad`, … */
  type: string;
  title: string | undefined;
  /** Artist names (tracks) or creators (episodes). */
  artists: string[];
  /** Album (tracks) or show (episodes) name. */
  album: string | undefined;
  coverUrl: string | undefined;
  explicit: boolean;
  durationMs: number | undefined;
  /** Estimated current position, clamped to the duration. */
  positionMs: number;
  /** `positionMs / durationMs` in [0, 1], or `undefined` without a duration. */
  progress: number | undefined;
  status: PlaybackStatus;
  /**
   * True while the position is advancing: playback is running in the Connect session, on this
   * device or on another one (see {@link NowPlaying.isActive}).
   */
  isPlaying: boolean;
  /**
   * Whether this Soloist is the active Connect device, i.e. the audio comes out of it. After the
   * user switches to another device in the Spotify app, Soloist keeps reporting the session
   * (`playing`, advancing position) with `isActive: false`.
   */
  isActive: boolean;
  /** URI of the playing context (playlist, album, …), `""` when none. */
  contextUri: string;
  volume: number;
}

/** Builds a {@link NowPlaying} view from a playback snapshot. Pure. */
export function nowPlaying(
  state: PlaybackSnapshot,
  options: { now?: number; coverSize?: CoverSize } = {},
): NowPlaying {
  const { item } = state;
  const d = item.decorations;
  const durationMs = d?.playback?.duration_ms;
  const positionMs = estimatePosition(state.position, { now: options.now, durationMs });
  return {
    uri: item.uri ?? "",
    type: item.entity_type,
    title: d?.identity?.name,
    artists: (d?.creators ?? [])
      .map((c) => c.entity.decorations?.identity?.name)
      .filter((n): n is string => !!n),
    album: d?.parent?.entity.decorations?.identity?.name,
    coverUrl: coverUrl(item, options.coverSize),
    explicit: d?.playback?.content_ratings?.includes("explicit") ?? false,
    durationMs,
    positionMs,
    progress: durationMs ? Math.min(1, positionMs / durationMs) : undefined,
    status: state.status,
    isPlaying: state.position.speed > 0,
    isActive: state.is_active,
    contextUri: state.context.uri ?? "",
    volume: state.volume,
  };
}
