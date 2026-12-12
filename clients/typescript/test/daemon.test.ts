// Process management against the shared fake `soloist` executable (spec/fake-soloist), which
// mirrors the real daemon's process behaviour (spec/README.md#process-behaviour).
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  ensureSoloist,
  findSoloist,
  pairSoloist,
  parseSoloistVersion,
  setupApiKey,
  SoloistAlreadyRunningError,
  SoloistApiKeyMissingError,
  soloistDownloadUrl,
  SoloistExpiredError,
  SoloistNotFoundError,
  soloistStatus,
  soloistVersion,
  startSoloist,
  stopSoloist,
} from "../src/entry-daemon.ts";
import { discoverSoloist } from "../src/entry-node.ts";

const binary = fileURLToPath(new URL("../../../spec/fake-soloist/soloist", import.meta.url));

let dataDir: string;
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "soloist-daemon-"));
});
afterEach(async () => {
  await stopSoloist({ dataDir });
  await rm(dataDir, { recursive: true, force: true });
  delete process.env.FAKE_SOLOIST_BUILD_DATE;
});

const withKey = async () => setupApiKey("test-key", { binary, dataDir });
const deadPid = () => spawnSync("true").pid!;

describe("version and downloads", () => {
  test("parses the real --version line and computes the expiry", () => {
    const v = parseSoloistVersion(
      "soloist 2.0.0.24 build 1797012125 (20261211) (g9ed23c064a) (macos/aarch64)\n",
      new Date("2027-01-01T00:00:00Z"),
    );
    expect(v.version).toBe("2.0.0.24");
    expect(v.buildDate.toISOString()).toBe("2026-12-11T18:02:05.000Z");
    expect(v.expiresAt.toISOString()).toBe("2027-03-11T18:02:05.000Z");
    expect(v.daysLeft).toBe(69);
    expect(v.expired).toBe(false);
    expect(v.platform).toBe("macos/aarch64");
    expect(parseSoloistVersion(v.raw, new Date("2027-04-01")).expired).toBe(true);
  });

  test("runs --version", async () => {
    process.env.FAKE_SOLOIST_BUILD_DATE = "20200101";
    const v = await soloistVersion({ binary });
    expect(v.buildDate.toISOString().slice(0, 10)).toBe("2020-01-01");
    expect(v.expired).toBe(true);
  });

  test("official download URLs per platform", () => {
    expect(soloistDownloadUrl({ platform: "linux", arch: "arm64" })).toMatch(
      /soloist_release_arm64\.tar\.gz$/,
    );
    expect(soloistDownloadUrl({ platform: "linux", arch: "arm" })).toMatch(/arm32\.tar\.gz$/);
    expect(soloistDownloadUrl({ platform: "linux", arch: "x64" })).toMatch(/x86_64\.tar\.gz$/);
    expect(soloistDownloadUrl({ platform: "darwin", arch: "arm64" })).toMatch(
      /osx_arm64\.tar\.gz$/,
    );
    expect(soloistDownloadUrl({ platform: "darwin", arch: "x64" })).toBeUndefined();
    expect(soloistDownloadUrl({ platform: "win32", arch: "x64" })).toMatch(/windows_x86_64\.zip$/);
  });
});

describe("findSoloist", () => {
  test("binary option, then SOLOIST_BIN, then PATH", async () => {
    expect(await findSoloist({ binary })).toBe(binary);
    expect(await findSoloist({ env: { SOLOIST_BIN: binary } })).toBe(binary);
    expect(await findSoloist({ env: { PATH: join(binary, "..") } })).toBe(binary);
  });

  test("throws SoloistNotFoundError", async () => {
    await expect(findSoloist({ binary: join(dataDir, "nope") })).rejects.toBeInstanceOf(
      SoloistNotFoundError,
    );
  });
});

describe("status, API key", () => {
  test("setupApiKey stores the key; status only reports that it exists", async () => {
    expect((await soloistStatus({ dataDir })).hasApiKey).toBe(false);
    await withKey();
    expect(await soloistStatus({ dataDir })).toMatchObject({
      running: false,
      stale: false,
      hasApiKey: true,
      endpoint: undefined,
    });
  });

  test("files left by a crashed daemon are reported as stale and not used", async () => {
    await writeFile(join(dataDir, "soloist.pid"), String(deadPid()));
    await writeFile(join(dataDir, "ws.addr"), "127.0.0.1");
    await writeFile(join(dataDir, "ws.port"), "9");
    expect(await soloistStatus({ dataDir })).toMatchObject({ running: false, stale: true });
    await expect(discoverSoloist({ dataDir })).rejects.toThrow(/stale/);
  });
});

describe("start / stop", () => {
  test("refuses to start without an API key", async () => {
    await expect(startSoloist({ binary, dataDir, deviceName: "t" })).rejects.toBeInstanceOf(
      SoloistApiKeyMissingError,
    );
  });

  test("starts, connects, refuses a second instance, stops cleanly", async () => {
    await withKey();
    const soloist = await startSoloist({ binary, dataDir, deviceName: "Test speaker" });
    expect(await soloistStatus({ dataDir })).toMatchObject({ running: true, pid: soloist.pid });

    const client = await soloist.connect();
    expect(client.authState?.logged_in).toBe(true);
    client.close();

    await expect(startSoloist({ binary, dataDir, deviceName: "again" })).rejects.toBeInstanceOf(
      SoloistAlreadyRunningError,
    );

    expect(await soloist.stop()).toEqual({ code: 0, signal: null });
    expect(soloist.output.join("\n")).toContain("shutting down");
    expect(await readdir(dataDir)).not.toContain("ws.port");
    expect((await soloistStatus({ dataDir })).running).toBe(false);
  });

  test("an expired build rejects with SoloistExpiredError (exit 10)", async () => {
    await withKey();
    process.env.FAKE_SOLOIST_BUILD_DATE = "20200101";
    const starting = startSoloist({ binary, dataDir, deviceName: "t" });
    await expect(starting).rejects.toBeInstanceOf(SoloistExpiredError);
    await expect(starting).rejects.toMatchObject({ exitCode: 10 });
  });

  test("ensureSoloist starts once, then reuses the running daemon", async () => {
    await withKey();
    const first = await ensureSoloist({ binary, dataDir, deviceName: "t" });
    expect(first.process).toBeDefined();
    const second = await ensureSoloist({ binary, dataDir, deviceName: "t" });
    expect(second.process).toBeUndefined();
    expect(second.client.url).toBe(first.client.url);
    first.client.close();
    second.client.close();
    await first.process!.stop();
  });

  test("stopSoloist stops a detached daemon this process did not keep", async () => {
    await withKey();
    const logFile = join(dataDir, "soloist.log");
    const soloist = await startSoloist({
      binary,
      dataDir,
      deviceName: "t",
      detached: true,
      logFile,
    });
    expect(await stopSoloist({ dataDir })).toBe(true);
    await soloist.exited;
    expect(await stopSoloist({ dataDir })).toBe(false);
  });

  test("logs() streams the daemon's output", async () => {
    await withKey();
    await using soloist = await startSoloist({ binary, dataDir, deviceName: "t" });
    const lines: string[] = [];
    const reading = (async () => {
      for await (const line of soloist.logs()) lines.push(line);
    })();
    await soloist.stop();
    await reading;
    expect(lines.some((line) => line.includes("shutting down"))).toBe(true);
  });
});

describe("pairSoloist", () => {
  test("runs --pair to completion", async () => {
    await withKey();
    await pairSoloist({ binary, dataDir, deviceName: "t" });
    expect(await readdir(join(dataDir, "credentials"))).toContain("session");
  });

  test("refuses while the daemon runs on the same data directory", async () => {
    await withKey();
    await using _soloist = await startSoloist({ binary, dataDir, deviceName: "t" });
    await expect(pairSoloist({ binary, dataDir, deviceName: "t" })).rejects.toBeInstanceOf(
      SoloistAlreadyRunningError,
    );
  });
});

test("the fake executable is wired (sanity)", async () => {
  await mkdir(dataDir, { recursive: true });
  expect(spawnSync(binary, ["--version"]).status).toBe(0);
});
