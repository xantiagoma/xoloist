// Prints what Soloist is playing and follows changes.
//   soloist --device-name "Kitchen" --api-key "$SOLOIST_API_KEY" --ws 127.0.0.1:0
//   bun run example:now-playing
import { estimatePosition } from "../src/index.ts";
import { connectLocalSoloist } from "../src/entry-node.ts";

const client = await connectLocalSoloist();
console.log(`Connected to "${client.authState?.device_name}"`);

if (!client.authState?.logged_in) {
  console.log("Not logged in yet: pick this device in the Spotify app.");
  await client.once("auth_state", { filter: (e) => e.logged_in });
}

const state = await client.getState();
const name = (s = state.item) => s.decorations?.identity?.name ?? s.uri ?? "nothing";
console.log(`${state.status}: ${name()} @ ${Math.round(estimatePosition(state.position) / 1000)}s`);

for await (const event of client.events()) {
  if (event.type === "track_changed") console.log("▶", name(event.item));
  if (event.type === "playback_changed") console.log("status:", event.status);
  if (event.type === "volume_changed") console.log("volume:", event.volume);
}
