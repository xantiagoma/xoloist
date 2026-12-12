// Shows what Soloist is playing with a live progress bar, and survives Soloist restarts.
//   soloist --device-name "Kitchen" --ws 127.0.0.1:0
//   bun run example:now-playing
import { connectLocalSoloist } from "../src/entry-node.ts";

const client = await connectLocalSoloist({ reconnect: true });
client.onStatus((status) => console.log(`\n[${status}]`));
console.log(`Connected to "${client.authState?.device_name}"`);

if (!client.authState?.logged_in) {
  console.log("Not logged in yet: pick this device in the Spotify app.");
  await client.once("auth_state", { filter: (e) => e.logged_in });
}

// Ctrl-C ends the loop cleanly.
const stop = new AbortController();
process.once("SIGINT", () => stop.abort());

const time = (ms = 0) =>
  `${Math.floor(ms / 60_000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;
let lastUri = "";
for await (const np of client.nowPlayingUpdates({ intervalMs: 500, signal: stop.signal })) {
  if (np.uri !== lastUri) {
    lastUri = np.uri;
    console.log(
      `\n▶ ${np.title ?? "nothing"} — ${np.artists.join(", ")}${np.album ? ` (${np.album})` : ""}`,
    );
  }
  const bar = "━".repeat(Math.round((np.progress ?? 0) * 30)).padEnd(30, "─");
  process.stdout.write(
    `\r${np.isPlaying ? "▶" : "⏸"} ${time(np.positionMs)} ${bar} ${time(np.durationMs)}  vol ${np.volume}  `,
  );
}
client.close();
