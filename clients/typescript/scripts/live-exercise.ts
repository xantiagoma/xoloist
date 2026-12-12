/**
 * Exercises every command against a REAL local Soloist (started with --ws, logged in, playing)
 * and logs replies, errors and events with timings; also sends invalid raw messages to record
 * the daemon's exact error messages. It changes playback (pause, skips, volume, shuffle,
 * repeat, adds the current track to the queue) and restores volume and repeat at the end.
 *
 *   bun scripts/live-exercise.ts > live.log
 */
import { connectLocalSoloist, discoverSoloist } from "../src/entry-node.ts";
import type { SoloistEvent } from "../src/index.ts";

const t0 = Date.now();
const log = (...a: unknown[]) => console.log(`[${String(Date.now() - t0).padStart(5)}ms]`, ...a);
const client = await connectLocalSoloist();
client.on("*", (e: SoloistEvent) => log("event", e.type, JSON.stringify(e).slice(0, 300)));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function step(name: string, fn: () => Promise<unknown>) {
  log(">>", name);
  try {
    const r = await fn();
    log("<<", name, "ok", r === undefined ? "" : JSON.stringify(r).slice(0, 400));
  } catch (e) {
    log("<<", name, "ERROR", (e as Error).name, (e as Error).message);
  }
  await wait(1200);
}

log("auth", JSON.stringify(client.authState));
const s = await client.getState();
log("STATE", JSON.stringify(s));
const original = {
  volume: s.volume,
  shuffle: s.options.shuffle,
  repeat: s.options.repeat,
  uri: s.item.uri,
};

await step("getQueue()", () => client.getQueue());
await step("getQueue(3)", () => client.getQueue(3));
await step("pause", () => client.pause());
await step("play (resume)", () => client.play());
await step("setVolume(-5)", () => client.setVolume(Math.max(0, original.volume - 5)));
await step("seek 30000", () => client.seek(30_000));
await step("setShuffle(!)", () => client.setShuffle(!original.shuffle));
await step("setShuffle(orig)", () => client.setShuffle(original.shuffle));
await step("setRepeat track", () => client.setRepeat("track"));
await step("setRepeat context", () => client.setRepeat("context"));
await step("setRepeat off", () => client.setRepeat("off"));
await step("addToQueue(current track)", () => client.addToQueue(original.uri!));
await step("addToQueue(album uri)", () =>
  client.addToQueue("spotify:album:4aawyAB9vmqN3uQ7FjRGTy"),
);
await step("getQueue(3) after add", () => client.getQueue(3));
await step("skipNext", () => client.skipNext());
await step("skipPrev", () => client.skipPrev());

// Raw protocol probes: what the real daemon answers to bad input.
const { url } = await discoverSoloist();
const ws = new WebSocket(url);
await new Promise((r) => ws.addEventListener("open", r));
ws.addEventListener("message", (m) => {
  const e = JSON.parse(String(m.data));
  if (["error", "command_result"].includes(e.type)) log("raw<-", JSON.stringify(e));
});
for (const raw of [
  "not json",
  JSON.stringify({ type: "nope" }),
  JSON.stringify({ type: "command", command: "rewind" }),
  JSON.stringify({ type: "command", command: "set_volume", volume: 101 }),
  JSON.stringify({ type: "command", command: "set_volume", volume: 1.5 }),
  JSON.stringify({ type: "command", command: "set_volume" }),
  JSON.stringify({ type: "command", command: "seek", position_ms: -1 }),
  JSON.stringify({ type: "command", command: "get_queue", limit: -1 }),
  JSON.stringify({ type: "command", command: "set_shuffle", enabled: "yes" }),
  JSON.stringify({ type: "command", command: "play", uri: 5 }),
]) {
  log("raw->", raw);
  ws.send(raw);
  await wait(700);
}
ws.close();

// Restore.
await step("restore volume", () => client.setVolume(original.volume));
await step(`restore repeat ${original.repeat}`, () => client.setRepeat(original.repeat as "off"));
await step("final state", () => client.getState());
client.close();
