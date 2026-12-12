/**
 * Node / Bun helpers: find a running Soloist daemon from the `ws.addr` and `ws.port` files it
 * writes into its data directory.
 *
 * Import from `@xtandard/xoloist/node`.
 *
 * @module node
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  connectSoloist,
  soloistUrl,
  type SoloistClient,
  type SoloistClientOptions,
} from "./client.ts";
import { SoloistConnectionError } from "./errors.ts";

export interface DataDirOptions {
  /** Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** Defaults to `os.homedir()`. */
  home?: string;
}

/**
 * The daemon's default data directory, as documented:
 * - Linux: `$STATE_DIRECTORY`, else `$XDG_DATA_HOME/soloist`, else `~/.local/share/soloist`
 * - macOS: `~/Library/Application Support/soloist`
 * - Windows: `%LOCALAPPDATA%\soloist\data`
 */
export function defaultDataDir(options: DataDirOptions = {}): string {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  if (platform === "darwin") return join(home, "Library", "Application Support", "soloist");
  if (platform === "win32") {
    return join(env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "soloist", "data");
  }
  if (env.STATE_DIRECTORY) return env.STATE_DIRECTORY;
  if (env.XDG_DATA_HOME) return join(env.XDG_DATA_HOME, "soloist");
  return join(home, ".local", "share", "soloist");
}

/** Whether a process with this pid exists (EPERM: exists, owned by someone else). */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The pid in `soloist.pid`, or `undefined` when the file is missing or invalid. */
export async function readSoloistPid(
  dataDir: string = defaultDataDir(),
): Promise<number | undefined> {
  try {
    const pid = Number((await readFile(join(dataDir, "soloist.pid"), "utf8")).trim());
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

export interface SoloistEndpoint {
  host: string;
  port: number;
  url: string;
}

/**
 * Reads `ws.addr` and `ws.port` from the data directory. Throws {@link SoloistConnectionError}
 * when they are missing (the daemon is not running or was started without `--ws`) or stale (left
 * by a crashed daemon: Soloist removes them on a clean exit, and `soloist.pid` names a dead
 * process).
 */
export async function discoverSoloist(
  options: { dataDir?: string } = {},
): Promise<SoloistEndpoint> {
  const dataDir = options.dataDir ?? defaultDataDir();
  let addr: string;
  let portText: string;
  try {
    [addr, portText] = await Promise.all([
      readFile(join(dataDir, "ws.addr"), "utf8"),
      readFile(join(dataDir, "ws.port"), "utf8"),
    ]);
  } catch (cause) {
    throw new SoloistConnectionError(
      `No Soloist WebSocket found in ${dataDir}: is the daemon running with --ws?`,
      { cause },
    );
  }
  const pid = await readSoloistPid(dataDir);
  if (pid !== undefined && !isProcessAlive(pid)) {
    throw new SoloistConnectionError(
      `Soloist is not running (stale ws.port in ${dataDir}: process ${pid} is gone)`,
    );
  }
  const host = addr.trim();
  const port = Number(portText.trim());
  if (!host || !Number.isInteger(port) || port <= 0) {
    throw new SoloistConnectionError(`Invalid ws.addr / ws.port in ${dataDir}`);
  }
  return { host, port, url: soloistUrl(host, port) };
}

/**
 * Discovers the local daemon and connects to it. With `reconnect`, every attempt re-reads the
 * data directory, so a Soloist restarted on a new port (`--ws 127.0.0.1:0`) is found again.
 */
export async function connectLocalSoloist(
  options: Omit<SoloistClientOptions, "url" | "host" | "port"> & { dataDir?: string } = {},
): Promise<SoloistClient> {
  const { dataDir, reconnect, ...clientOptions } = options;
  const { url } = await discoverSoloist({ dataDir });
  const rediscover = async () => (await discoverSoloist({ dataDir })).url;
  return connectSoloist({
    ...clientOptions,
    url,
    reconnect: reconnect
      ? { resolveUrl: rediscover, ...(reconnect === true ? {} : reconnect) }
      : undefined,
  });
}
