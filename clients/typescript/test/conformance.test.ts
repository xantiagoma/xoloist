/**
 * Runs the language-neutral conformance cases (spec/conformance/cases.json) against the shared
 * fake daemon. Format: spec/README.md#conformance-cases.
 */
import { describe, expect, test } from "vitest";
import cases from "../../../spec/conformance/cases.json" with { type: "json" };
import {
  estimatePosition,
  SoloistClient,
  SoloistConnectionError,
  SoloistServerError,
  SoloistTimeoutError,
  type RepeatMode,
} from "../src/index.ts";
import { fakeDaemon } from "./helpers/fake-daemon.ts";

/** Features this client implements (cases with other `requires` are skipped). */
const FEATURES = new Set(["snapshot"]);

interface Case {
  id: string;
  op: string;
  args?: Record<string, any>;
  scenario?: Record<string, unknown>;
  broadcast?: any[];
  requires?: string[];
  offline?: boolean;
  disconnect?: boolean;
  timeout_ms?: number;
  expect: { ok?: true; result?: unknown; error?: string; message?: string; sent?: unknown[] };
}

/** Recursive subset match: objects by expected keys, arrays by length and element-wise. */
function subset(actual: unknown, expected: unknown, path = "$"): void {
  if (Array.isArray(expected)) {
    expect(actual, path).toBeInstanceOf(Array);
    expect((actual as unknown[]).length, `${path}.length`).toBe(expected.length);
    expected.forEach((e, i) => subset((actual as unknown[])[i], e, `${path}[${i}]`));
  } else if (expected !== null && typeof expected === "object") {
    expect(actual, path).toBeTypeOf("object");
    for (const [k, v] of Object.entries(expected)) subset((actual as any)?.[k], v, `${path}.${k}`);
  } else {
    expect(actual, path).toEqual(expected);
  }
}

function errorKind(error: unknown): string {
  if (error instanceof RangeError) return "invalid_argument";
  if (error instanceof SoloistServerError) return "server_error";
  if (error instanceof SoloistTimeoutError) return "timeout";
  if (error instanceof SoloistConnectionError) return "connection";
  throw error;
}

async function run(client: SoloistClient, c: Case): Promise<unknown> {
  const a = c.args ?? {};
  switch (c.op) {
    case "connect":
      return client.authState;
    case "get_auth_state":
      return client.getAuthState();
    case "get_state":
      return client.getState();
    case "get_queue":
      return client.getQueue(a.limit);
    case "play":
      return client.play(a.uri);
    case "pause":
      return client.pause();
    case "skip_next":
      return client.skipNext();
    case "skip_prev":
      return client.skipPrev();
    case "seek":
      return client.seek(a.position_ms);
    case "set_volume":
      return client.setVolume(a.volume);
    case "set_shuffle":
      return client.setShuffle(a.enabled);
    case "set_repeat":
      return client.setRepeat(a.mode as RepeatMode);
    case "add_to_queue":
      return client.addToQueue(a.uri);
    case "activate":
      return client.activate();
    case "deactivate":
      return client.deactivate();
    case "snapshot":
      return client.playback ?? null;
    default:
      throw new Error(`unknown op ${c.op}`);
  }
}

const all = cases.cases as Case[];

describe("conformance", () => {
  for (const c of all) {
    const skip = c.requires?.some((f) => !FEATURES.has(f));
    test.skipIf(skip)(c.id, async () => {
      if (c.offline) {
        if (c.op !== "estimate_position") throw new Error(`unknown offline op ${c.op}`);
        const a = c.args!;
        return subset(
          estimatePosition(a.position, { now: a.now, durationMs: a.duration_ms }),
          c.expect.result,
        );
      }

      const daemon = await fakeDaemon(c.scenario);
      const client = new SoloistClient({ url: daemon.url, timeoutMs: c.timeout_ms ?? 2_000 });
      const initial = (c.scenario?.logged_in ?? true) ? client.once("playback_state") : undefined;
      await client.connect();
      await initial;
      try {
        if (c.broadcast?.length) {
          const last = c.broadcast.at(-1);
          const seen = client.once(last.type);
          for (const event of c.broadcast) await daemon.broadcast(event);
          await seen;
        }

        const pending = run(client, c).then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        );
        if (c.disconnect) {
          // Let the command reach the daemon before dropping the connection.
          await expect.poll(() => daemon.received().then((r) => r.length)).toBeGreaterThan(0);
          await daemon.disconnect();
        }
        const outcome: { value?: unknown; error?: unknown } = await pending;

        if (c.expect.error) {
          expect(outcome.error, "expected an error").toBeDefined();
          expect(errorKind(outcome.error)).toBe(c.expect.error);
          if (c.expect.message) expect((outcome.error as Error).message).toBe(c.expect.message);
        } else {
          if (outcome.error) throw outcome.error;
          if ("result" in c.expect) subset(outcome.value, c.expect.result);
        }
        if (c.expect.sent) expect(await daemon.received()).toEqual(c.expect.sent);
      } finally {
        client.close();
      }
    });
  }
});
