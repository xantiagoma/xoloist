import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, inject, test } from "vitest";
import { connectLocalSoloist, defaultDataDir, discoverSoloist } from "../src/entry-node.ts";
import { SoloistConnectionError } from "../src/index.ts";

describe("defaultDataDir", () => {
  const home = "/home/me";
  test.each([
    [{ platform: "darwin" as const, env: {} }, "/home/me/Library/Application Support/soloist"],
    [{ platform: "linux" as const, env: {} }, "/home/me/.local/share/soloist"],
    [{ platform: "linux" as const, env: { XDG_DATA_HOME: "/xdg" } }, "/xdg/soloist"],
    [
      { platform: "linux" as const, env: { STATE_DIRECTORY: "/state", XDG_DATA_HOME: "/xdg" } },
      "/state",
    ],
    [{ platform: "win32" as const, env: { LOCALAPPDATA: "/appdata" } }, "/appdata/soloist/data"],
  ])("%o", (options, expected) => {
    expect(defaultDataDir({ ...options, home }).replaceAll("\\", "/")).toBe(expected);
  });
});

describe("discoverSoloist", () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  test("reads ws.addr and ws.port and connects", async () => {
    const [host, port] = inject("fakeDaemon").split(":") as [string, string];
    dir = await mkdtemp(join(tmpdir(), "soloist-"));
    await writeFile(join(dir, "ws.addr"), `${host}\n`);
    await writeFile(join(dir, "ws.port"), `${port}\n`);
    expect(await discoverSoloist({ dataDir: dir })).toEqual({
      host,
      port: Number(port),
      url: `ws://${host}:${port}`,
    });

    using client = await connectLocalSoloist({ dataDir: dir });
    expect(client.authState?.logged_in).toBe(true);
  });

  test("with reconnect, every attempt re-reads the data directory", async () => {
    const [host, port] = inject("fakeDaemon").split(":") as [string, string];
    dir = await mkdtemp(join(tmpdir(), "soloist-"));
    await writeFile(join(dir, "ws.addr"), host);
    await writeFile(join(dir, "ws.port"), port);
    const client = await connectLocalSoloist({
      dataDir: dir,
      reconnect: { initialDelayMs: 5, maxDelayMs: 10, maxAttempts: 2 },
    });
    // Soloist "stopped": its files are gone. The daemon itself still listens, so only a client
    // that re-reads the directory gives up instead of reconnecting.
    await rm(join(dir, "ws.port"));
    const closed = new Promise<void>((resolve) =>
      client.onStatus((status) => status === "closed" && resolve()),
    );
    await fetch(`http://${host}:${port}/disconnect`, { method: "POST" });
    await closed;
    expect(client.connected).toBe(false);
  });

  test("throws a connection error when the files are missing", async () => {
    dir = await mkdtemp(join(tmpdir(), "soloist-"));
    await expect(discoverSoloist({ dataDir: dir })).rejects.toBeInstanceOf(SoloistConnectionError);
  });
});
