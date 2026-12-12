import { inject } from "vitest";
import type { SoloistCommand, SoloistEvent } from "../../src/index.ts";

/** Scenario accepted by the shared fake daemon (spec/README.md#fake-daemon). */
export interface Scenario {
  logged_in?: boolean;
  silent?: boolean;
  reject?: Record<string, string>;
  playback_state?: Record<string, unknown>;
  queue?: { previous: unknown[]; upcoming: unknown[] };
}

export interface FakeDaemon {
  /** WebSocket URL of this test's isolated session. */
  url: string;
  received(): Promise<SoloistCommand[]>;
  broadcast(event: SoloistEvent): Promise<void>;
  disconnect(): Promise<void>;
  /** Replaces the session's scenario (e.g. to stop being silent). */
  scenario(scenario: Scenario): Promise<void>;
}

/** Opens a fresh, isolated session on the shared fake daemon. */
export async function fakeDaemon(scenario: Scenario = {}): Promise<FakeDaemon> {
  const base = `http://${inject("fakeDaemon")}/s/${crypto.randomUUID()}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}/${path}`, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`fake daemon ${method} ${path}: ${res.status}`);
    return res.json();
  };
  await call("PUT", "scenario", scenario);
  return {
    url: base.replace(/^http/, "ws"),
    received: () => call("GET", "received") as Promise<SoloistCommand[]>,
    broadcast: async (event) => void (await call("POST", "broadcast", event)),
    disconnect: async () => void (await call("POST", "disconnect")),
    scenario: async (next) => void (await call("PUT", "scenario", next)),
  };
}

export const track = (id: string, name = id) => ({
  uri: `spotify:track:${id}`,
  entity_type: "track",
  decorations: { identity: { name }, playback: { duration_ms: 200_000 } },
});
