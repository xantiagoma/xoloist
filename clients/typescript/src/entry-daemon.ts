/**
 * Node / Bun helpers to manage the Soloist daemon process itself: find the executable, read its
 * version and expiry, check whether it is running, store an API key, pair, start, stop.
 *
 * Built for devices that run Soloist unattended (a speaker with a screen, a Raspberry Pi): your
 * app can show the status, warn before the build expires, take a new API key from its own UI and
 * restart or re-pair Soloist. Uses `node:child_process`, so it works in Node and Bun with no
 * extra dependency.
 *
 * Import from `@xtandard/xoloist/daemon`.
 *
 * @module daemon
 */
import { spawn, type ChildProcess } from "node:child_process";
import { constants, openSync, closeSync } from "node:fs";
import { access, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { AsyncChannel, Completer } from "@xtandard/lib";
import { connectSoloist, type SoloistClient, type SoloistClientOptions } from "./client.ts";
import {
  SoloistAlreadyRunningError,
  SoloistApiKeyMissingError,
  SoloistError,
  SoloistExpiredError,
  SoloistNotFoundError,
  SoloistProcessError,
  SoloistTimeoutError,
} from "./errors.ts";
import {
  defaultDataDir,
  discoverSoloist,
  isProcessAlive,
  readSoloistPid,
  type SoloistEndpoint,
} from "./entry-node.ts";
import { race, sleep } from "./internal/async.ts";

export {
  SoloistAlreadyRunningError,
  SoloistApiKeyMissingError,
  SoloistExpiredError,
  SoloistNotFoundError,
  SoloistProcessError,
} from "./errors.ts";
export { isProcessAlive, readSoloistPid } from "./entry-node.ts";

/** Soloist builds stop starting this many days after their build date (exit code 10). */
export const SOLOIST_BUILD_LIFETIME_DAYS = 90;

/** Exit code of an expired Soloist build. */
export const SOLOIST_EXIT_EXPIRED = 10;

/**
 * Spotify's downloads page. The Soloist terms say not to redistribute the binaries: link users
 * here (or to {@link soloistDownloadUrl}, Spotify's own CDN) instead of hosting them.
 */
export const SOLOIST_DOWNLOADS_PAGE =
  "https://developer.spotify.com/personal/documentation/soloist/reference/downloads-and-updates";

const DAY_MS = 86_400_000;
const OUTPUT_LINES = 50;

// ---------------------------------------------------------------------------
// Finding the executable, version, download URL
// ---------------------------------------------------------------------------

export interface FindOptions {
  /** Explicit path to the executable. Checked first. */
  binary?: string;
  /** Defaults to `process.env` (`SOLOIST_BIN`, `PATH`). */
  env?: Record<string, string | undefined>;
  /** Extra directories to search after `PATH`. */
  searchPaths?: string[];
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false;
    await access(path, process.platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Finds the `soloist` executable: `binary`, then `$SOLOIST_BIN`, then `PATH`, then common install
 * directories (`~/.local/bin`, `/usr/local/bin`, `/opt/homebrew/bin`, `/opt/soloist`). Throws
 * {@link SoloistNotFoundError}.
 */
export async function findSoloist(options: FindOptions = {}): Promise<string> {
  const env = options.env ?? process.env;
  const name = process.platform === "win32" ? "soloist.exe" : "soloist";
  const dirs = [
    ...(env.PATH ?? "").split(delimiter).filter(Boolean),
    ...(options.searchPaths ?? []),
    join(homedir(), ".local", "bin"),
    "/usr/local/bin",
    "/opt/homebrew/bin",
    "/opt/soloist",
  ];
  const candidates = [options.binary, env.SOLOIST_BIN, ...dirs.map((dir) => join(dir, name))];
  for (const candidate of candidates) {
    if (candidate && (await isExecutable(candidate))) return candidate;
  }
  throw new SoloistNotFoundError(
    options.binary
      ? `Soloist executable not found or not executable: ${options.binary}`
      : `Soloist executable not found (set SOLOIST_BIN or add it to PATH). Download: ${SOLOIST_DOWNLOADS_PAGE}`,
  );
}

export interface SoloistVersion {
  /** e.g. `2.0.0.24` */
  version: string;
  buildDate: Date;
  /** {@link SOLOIST_BUILD_LIFETIME_DAYS} after `buildDate`. */
  expiresAt: Date;
  /** Whole days until `expiresAt` (negative once expired). */
  daysLeft: number;
  expired: boolean;
  /** e.g. `macos/aarch64` */
  platform: string | undefined;
  /** The full `--version` line. */
  raw: string;
}

/**
 * Parses `soloist --version` output, e.g.
 * `soloist 2.0.0.24 build 1797012125 (20261211) (g9ed23c064a) (macos/aarch64)`. Pure.
 */
export function parseSoloistVersion(output: string, now: Date = new Date()): SoloistVersion {
  const raw = output.trim().split("\n")[0] ?? "";
  const match = /soloist\s+(\S+)\s+build\s+(\d+)(?:\s+\((\d{8})\))?/.exec(raw);
  if (!match) throw new SoloistError(`Unrecognized soloist --version output: ${raw}`);
  const [, version, timestamp, day] = match;
  let buildMs = Number(timestamp) * 1000;
  if (!(buildMs > 0) && day) {
    buildMs = Date.UTC(+day.slice(0, 4), +day.slice(4, 6) - 1, +day.slice(6, 8));
  }
  const expiresMs = buildMs + SOLOIST_BUILD_LIFETIME_DAYS * DAY_MS;
  const platform = [...raw.matchAll(/\(([^)]*)\)/g)].map((m) => m[1]).at(-1);
  return {
    version: version!,
    buildDate: new Date(buildMs),
    expiresAt: new Date(expiresMs),
    daysLeft: Math.floor((expiresMs - now.getTime()) / DAY_MS),
    expired: now.getTime() >= expiresMs,
    platform: platform?.includes("/") ? platform : undefined,
    raw,
  };
}

/** Runs `soloist --version` and parses it, including the build's expiry date. */
export async function soloistVersion(
  options: FindOptions & { now?: Date } = {},
): Promise<SoloistVersion> {
  const binary = await findSoloist(options);
  const { code, output } = await run(binary, ["--version"]);
  if (code !== 0) {
    throw new SoloistProcessError(`soloist --version exited with ${code}`, code, null, output);
  }
  return parseSoloistVersion(output.join("\n"), options.now);
}

/**
 * Spotify's official download URL for a platform (default: this machine), or `undefined` when
 * Spotify publishes no build for it (e.g. Intel macOS). There is no "latest version" endpoint:
 * these URLs always serve the current build, and {@link soloistVersion} tells how old the
 * installed one is. Per Spotify's terms, link users to these (or {@link SOLOIST_DOWNLOADS_PAGE});
 * don't host the binaries.
 */
export function soloistDownloadUrl(
  options: { platform?: NodeJS.Platform; arch?: string } = {},
): string | undefined {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const base = "https://soloist-builds.spotifycdn.com/soloist_release_";
  if (platform === "darwin") return arch === "arm64" ? `${base}osx_arm64.tar.gz` : undefined;
  if (platform === "win32") return arch === "x64" ? `${base}windows_x86_64.zip` : undefined;
  if (platform === "linux") {
    const name = { arm64: "arm64", arm: "arm32", x64: "x86_64" }[arch];
    return name ? `${base}${name}.tar.gz` : undefined;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

export interface SoloistStatus {
  dataDir: string;
  /** A Soloist process owns this data directory. */
  running: boolean;
  pid: number | undefined;
  /** The WebSocket endpoint, when running with `--ws`. */
  endpoint: SoloistEndpoint | undefined;
  /** `soloist.pid` / `ws.*` were left behind by a daemon that is gone (it crashed). */
  stale: boolean;
  /**
   * An API key is stored (`credentials/api_key` exists; observed in Soloist 2.0.0, not
   * documented). Only checks existence: never reads the key.
   */
  hasApiKey: boolean;
}

/**
 * What is going on in a data directory, from the files Soloist writes there. Does not connect;
 * for the login state, connect and read `client.authState`.
 */
export async function soloistStatus(options: { dataDir?: string } = {}): Promise<SoloistStatus> {
  const dataDir = options.dataDir ?? defaultDataDir();
  const pid = await readSoloistPid(dataDir);
  const running = pid !== undefined && isProcessAlive(pid);
  const exists = (name: string) =>
    access(join(dataDir, name)).then(
      () => true,
      () => false,
    );
  const [hasApiKey, hasPort] = await Promise.all([
    exists("credentials/api_key"),
    exists("ws.port"),
  ]);
  const endpoint = running ? await discoverSoloist({ dataDir }).catch(() => undefined) : undefined;
  return {
    dataDir,
    running,
    pid: running ? pid : undefined,
    endpoint,
    stale: !running && (pid !== undefined || hasPort),
    hasApiKey,
  };
}

// ---------------------------------------------------------------------------
// API key and pairing
// ---------------------------------------------------------------------------

export interface ProcessOptions extends FindOptions {
  /** Soloist's data directory. Default: {@link defaultDataDir}. Always passed as `--data-dir`. */
  dataDir?: string;
  signal?: AbortSignal;
}

/**
 * Stores an API key with `soloist setup-api-key` (written to stdin, never put on the command
 * line). For apps that take the key from their own UI; the key is not logged or kept.
 *
 * Get a key at https://developer.spotify.com/dashboard/soloist (Spotify Premium). After
 * replacing a key, restart Soloist.
 */
export async function setupApiKey(apiKey: string, options: ProcessOptions = {}): Promise<void> {
  if (!apiKey.trim()) throw new TypeError("xoloist: empty API key");
  const binary = await findSoloist(options);
  const dataDir = options.dataDir ?? defaultDataDir();
  const { code, output } = await run(binary, ["setup-api-key", "--data-dir", dataDir], {
    stdin: `${apiKey.trim()}\n`,
    signal: options.signal,
  });
  if (code !== 0) {
    const scrubbed = output.map((line) => line.replaceAll(apiKey.trim(), "***"));
    throw new SoloistProcessError(
      `soloist setup-api-key exited with ${code}`,
      code,
      null,
      scrubbed,
    );
  }
}

export interface PairOptions extends ProcessOptions {
  /** The name shown in the Spotify app's device picker. */
  deviceName: string;
  /** Overrides the stored key for this run (passed as `$SOLOIST_API_KEY`, not on the command line). */
  apiKey?: string;
  /** Give up after this long. Default: wait until the user picks the device. */
  timeoutMs?: number;
}

/**
 * Re-pairs: runs `soloist --pair`, which waits until the user picks `deviceName` in the Spotify
 * app, replaces the stored session and exits. Soloist must not be running on this data directory
 * (stop it first, start it again after). The daemon pairs by itself too on first use: this is for
 * switching accounts or recovering a lost session.
 */
export async function pairSoloist(options: PairOptions): Promise<void> {
  const binary = await findSoloist(options);
  const dataDir = options.dataDir ?? defaultDataDir();
  await assertNotRunning(dataDir);
  const args = ["--pair", "--device-name", options.deviceName, "--data-dir", dataDir];
  const { code, signal, output } = await run(binary, args, {
    env: apiKeyEnv(options.apiKey),
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    label: "pair",
  });
  if (code !== 0) throw exitError("soloist --pair", code, signal, output);
}

// ---------------------------------------------------------------------------
// Start / stop
// ---------------------------------------------------------------------------

export interface StartOptions extends ProcessOptions {
  /** The name shown in the Spotify app's device picker. */
  deviceName: string;
  /** WebSocket API address. Default `127.0.0.1:0` (OS-assigned port, read back from `ws.port`). */
  ws?: string;
  cacheDir?: string;
  /** Max cache size in MB (min 100, 0 = no limit). */
  cacheSizeMb?: number;
  /** 0–100. Soloist's default is 40. */
  initialVolume?: number;
  /** Output device for the audio driver (`--audio-device`). */
  audioDevice?: string;
  /** Overrides the stored key for this run (passed as `$SOLOIST_API_KEY`, not on the command line). */
  apiKey?: string;
  verbose?: boolean;
  /** More command-line arguments, appended as is. */
  args?: string[];
  /**
   * Let Soloist outlive this process (its own process group, no pipes). Its output goes to
   * `logFile` if given, else is discarded; `logs()` yields nothing.
   */
  detached?: boolean;
  logFile?: string;
  /** How long to wait for Soloist to write its pid and `ws.port`. Default 15 000 ms. */
  readyTimeoutMs?: number;
}

export interface SoloistExit {
  code: number | null;
  signal: string | null;
}

/** A Soloist daemon started by {@link startSoloist}. */
export interface SoloistProcess {
  readonly pid: number;
  readonly dataDir: string;
  readonly endpoint: SoloistEndpoint;
  /** Settles when the process exits (for any reason). */
  readonly exited: Promise<SoloistExit>;
  /** Soloist's output lines (stdout and stderr) from now on; ends when it exits. */
  logs(): AsyncIterable<string>;
  /** The last lines Soloist printed. */
  readonly output: readonly string[];
  /** Connects a client to this daemon. */
  connect(options?: Omit<SoloistClientOptions, "url" | "host" | "port">): Promise<SoloistClient>;
  /** SIGTERM, then SIGKILL after `timeoutMs` (default 5000). Resolves with the exit. */
  stop(options?: { timeoutMs?: number }): Promise<SoloistExit>;
  [Symbol.asyncDispose](): Promise<void>;
}

/**
 * Starts Soloist and resolves once its WebSocket API is up (it wrote its pid and `ws.port`).
 *
 * Checks first that no Soloist owns the data directory ({@link SoloistAlreadyRunningError}) and
 * that an API key is available ({@link SoloistApiKeyMissingError}). If Soloist exits while
 * starting, rejects with {@link SoloistExpiredError} (exit code 10) or {@link SoloistProcessError}
 * carrying its output.
 *
 * @example
 * ```ts
 * await using soloist = await startSoloist({ deviceName: "Living room" });
 * const client = await soloist.connect({ reconnect: true });
 * ```
 */
export async function startSoloist(options: StartOptions): Promise<SoloistProcess> {
  const binary = await findSoloist(options);
  const dataDir = options.dataDir ?? defaultDataDir();
  const status = await soloistStatus({ dataDir });
  if (status.running) {
    throw new SoloistAlreadyRunningError(
      `Soloist is already running for ${dataDir} (pid ${status.pid})`,
      status.pid,
    );
  }
  if (!status.hasApiKey && !options.apiKey && !process.env.SOLOIST_API_KEY) {
    throw new SoloistApiKeyMissingError(
      `No Soloist API key in ${dataDir}: store one with setupApiKey() or \`soloist setup-api-key\``,
    );
  }

  const args = ["--device-name", options.deviceName, "--data-dir", dataDir];
  args.push("--ws", options.ws ?? "127.0.0.1:0");
  if (options.cacheDir) args.push("--cache-dir", options.cacheDir);
  if (options.cacheSizeMb !== undefined) args.push("--cache-size", String(options.cacheSizeMb));
  if (options.initialVolume !== undefined) {
    args.push("--initial-volume", String(options.initialVolume));
  }
  if (options.audioDevice) args.push("--audio-device", options.audioDevice);
  if (options.verbose) args.push("--verbose");
  if (options.args) args.push(...options.args);

  const logFd = options.detached && options.logFile ? openSync(options.logFile, "a") : undefined;
  const child = spawn(binary, args, {
    env: { ...process.env, ...apiKeyEnv(options.apiKey) },
    stdio: options.detached
      ? ["ignore", logFd ?? "ignore", logFd ?? "ignore"]
      : ["ignore", "pipe", "pipe"],
    detached: options.detached ?? false,
  });
  if (logFd !== undefined) closeSync(logFd);
  const proc = watch(child);
  if (options.detached) child.unref();

  // Ready = Soloist wrote its own pid and the WebSocket port (it removes both on exit).
  let polling = true;
  const ready = (async () => {
    while (polling) {
      if ((await readSoloistPid(dataDir)) === child.pid) {
        const endpoint = await discoverSoloist({ dataDir }).catch(() => undefined);
        if (endpoint) return endpoint;
      }
      await sleep(50);
    }
    return new Promise<never>(() => {}); // stopped: the race already settled
  })();
  const failed = proc.exited.then(({ code, signal }) => {
    throw exitError("soloist", code, signal, proc.output);
  });
  const readyTimeoutMs = options.readyTimeoutMs ?? 15_000;
  let endpoint: SoloistEndpoint;
  try {
    endpoint = await race(Promise.race([ready, failed]), {
      signal: options.signal,
      timeoutMs: readyTimeoutMs,
      onTimeout: () => new SoloistTimeoutError("start", readyTimeoutMs),
    });
  } catch (error) {
    await terminate(child, proc.exited, 2_000);
    throw error;
  } finally {
    polling = false;
    failed.catch(() => {});
  }

  return {
    pid: child.pid!,
    dataDir,
    endpoint,
    exited: proc.exited,
    output: proc.output,
    logs: () => proc.logs,
    connect: (clientOptions = {}) => connectSoloist({ ...clientOptions, url: endpoint.url }),
    stop: ({ timeoutMs = 5_000 } = {}) => terminate(child, proc.exited, timeoutMs),
    async [Symbol.asyncDispose]() {
      await terminate(child, proc.exited, 5_000);
    },
  };
}

/**
 * Stops the Soloist that owns a data directory, also one this process did not start (e.g. a
 * service): SIGTERM, wait for it to exit, SIGKILL after `timeoutMs` (default 5000). Resolves
 * `false` when none was running.
 */
export async function stopSoloist(
  options: { dataDir?: string; timeoutMs?: number } = {},
): Promise<boolean> {
  const dataDir = options.dataDir ?? defaultDataDir();
  const pid = await readSoloistPid(dataDir);
  if (pid === undefined || !isProcessAlive(pid)) return false;
  process.kill(pid, "SIGTERM");
  const deadline = Date.now() + (options.timeoutMs ?? 5_000);
  while (isProcessAlive(pid)) {
    if (Date.now() > deadline) {
      process.kill(pid, "SIGKILL");
      break;
    }
    await sleep(50);
  }
  return true;
}

export interface EnsureOptions
  extends StartOptions, Omit<SoloistClientOptions, "url" | "host" | "port" | "WebSocket"> {
  WebSocket?: SoloistClientOptions["WebSocket"];
}

/**
 * Connects to the Soloist that owns the data directory, starting it first if none runs.
 * `process` is set when this call started it (stop it with `process.stop()`).
 */
export async function ensureSoloist(
  options: EnsureOptions,
): Promise<{ client: SoloistClient; process: SoloistProcess | undefined }> {
  const { timeoutMs, reconnect, WebSocket, ...startOptions } = options;
  const clientOptions = { timeoutMs, reconnect, WebSocket };
  const status = await soloistStatus({ dataDir: options.dataDir });
  if (status.running && status.endpoint) {
    return {
      client: await connectSoloist({ ...clientOptions, url: status.endpoint.url }),
      process: undefined,
    };
  }
  const started = await startSoloist(startOptions);
  try {
    return { client: await started.connect(clientOptions), process: started };
  } catch (error) {
    await started.stop();
    throw error;
  }
}

// ---------------------------------------------------------------------------
// internals
// ---------------------------------------------------------------------------

function apiKeyEnv(apiKey: string | undefined): Record<string, string> {
  return apiKey ? { SOLOIST_API_KEY: apiKey } : {};
}

async function assertNotRunning(dataDir: string): Promise<void> {
  const pid = await readSoloistPid(dataDir);
  if (pid !== undefined && isProcessAlive(pid)) {
    throw new SoloistAlreadyRunningError(
      `Soloist is running for ${dataDir} (pid ${pid}); stop it first`,
      pid,
    );
  }
}

function exitError(
  what: string,
  code: number | null,
  signal: string | null,
  output: readonly string[],
): SoloistError {
  const last = output.at(-1) ?? "";
  if (code === SOLOIST_EXIT_EXPIRED) {
    return new SoloistExpiredError(
      `The Soloist build expired (exit 10). Install a newer build: ${SOLOIST_DOWNLOADS_PAGE}`,
      code,
      signal,
      output,
    );
  }
  if (output.some((line) => line.includes("another session is running"))) {
    return new SoloistAlreadyRunningError(
      last || "Another Soloist owns this data directory",
      undefined,
    );
  }
  return new SoloistProcessError(
    `${what} exited with ${code ?? signal}${last ? `: ${last}` : ""}`,
    code,
    signal,
    output,
  );
}

interface Watched {
  exited: Promise<SoloistExit>;
  output: string[];
  logs: AsyncIterable<string>;
}

/** Collects a child's output lines (last {@link OUTPUT_LINES}, plus a live channel) and its exit. */
function watch(child: ChildProcess): Watched {
  const output: string[] = [];
  const channel = AsyncChannel.broadcast<string>();
  const onData = (stream: NodeJS.ReadableStream | null) => {
    let buffered = "";
    stream?.setEncoding("utf8");
    stream?.on("data", (chunk: string) => {
      buffered += chunk;
      const lines = buffered.split(/\r?\n/);
      buffered = lines.pop() ?? "";
      for (const line of lines) {
        output.push(line);
        if (output.length > OUTPUT_LINES) output.shift();
        channel.push(line);
      }
    });
  };
  onData(child.stdout);
  onData(child.stderr);
  const exited = new Completer<SoloistExit, never>();
  child.once("exit", (code, signal) => {
    channel.close();
    exited.resolve({ code, signal });
  });
  child.once("error", (error) => {
    output.push(String(error));
    channel.close();
    exited.resolve({ code: null, signal: null });
  });
  return { exited: exited.promise(), output, logs: channel };
}

async function terminate(
  child: ChildProcess,
  exited: Promise<SoloistExit>,
  timeoutMs: number,
): Promise<SoloistExit> {
  if (child.exitCode !== null || child.signalCode !== null) return exited;
  child.kill("SIGTERM");
  try {
    return await race(exited, { timeoutMs, onTimeout: () => new Error("kill") });
  } catch {
    child.kill("SIGKILL");
    return exited;
  }
}

/** Runs a short command to completion and collects its output. */
async function run(
  binary: string,
  args: string[],
  options: {
    stdin?: string;
    env?: Record<string, string>;
    signal?: AbortSignal;
    timeoutMs?: number;
    label?: string;
  } = {},
): Promise<{ code: number | null; signal: string | null; output: string[] }> {
  const child = spawn(binary, args, {
    env: { ...process.env, ...options.env },
    stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
  const proc = watch(child);
  if (options.stdin !== undefined) child.stdin?.end(options.stdin);
  try {
    const exit = await race(proc.exited, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      onTimeout: () =>
        new SoloistTimeoutError(options.label ?? args[0] ?? "soloist", options.timeoutMs!),
    });
    return { ...exit, output: proc.output };
  } catch (error) {
    await terminate(child, proc.exited, 2_000);
    throw error;
  }
}
