// A tiny command-line remote for a local Soloist (started with --ws).
//   bun examples/remote.ts now | play [uri] | pause | next | prev | vol <0-100> | seek <seconds>
//                         | ff | rew | shuffle on|off | repeat off|context|track | queue [n]
//                         | add <track uri>
// Controls wait until the change is applied ({ applied: true }), then print what is playing.
import type { Entity } from "../src/index.ts";
import { connectLocalSoloist } from "../src/entry-node.ts";

const [command = "now", arg] = process.argv.slice(2);
const name = (e: Entity) => e.decorations?.identity?.name ?? (e.uri || "nothing");
const applied = { applied: true };

using client = await connectLocalSoloist();
if (!client.authState?.logged_in) {
  console.error(`Not logged in: pick "${client.authState?.device_name}" in the Spotify app.`);
  process.exit(1);
}

switch (command) {
  case "now":
    break;
  case "play":
    await client.play(arg, applied);
    break;
  case "pause":
    await client.pause(applied);
    break;
  case "next":
    await client.skipNext(applied);
    break;
  case "prev":
    await client.skipPrev(applied);
    break;
  case "vol":
    await client.setVolume(Number(arg), applied);
    break;
  case "seek":
    await client.seek(Math.round(Number(arg) * 1000), applied);
    break;
  case "ff":
    await client.seekForward(applied);
    break;
  case "rew":
    await client.seekBackward(applied);
    break;
  case "shuffle":
    await client.setShuffle(arg === "on", applied);
    break;
  case "repeat":
    await client.setRepeat((arg ?? "off") as "off" | "context" | "track", applied);
    break;
  case "queue": {
    const q = await client.getQueue(Number(arg ?? 10));
    q.upcoming.forEach((entry, i) =>
      console.log(`${i + 1}. ${name(entry.item)} (${entry.source})`),
    );
    process.exit(0);
  }
  case "add":
    await client.addToQueue(arg!);
    break;
  default:
    console.error(`unknown command: ${command}`);
    process.exit(1);
}

const np =
  client.nowPlaying() ??
  (await client.waitFor(() => true, { timeoutMs: 5_000 }), client.nowPlaying()!);
console.log(
  `${np.status}: ${np.title ?? "nothing"} — ${np.artists.join(", ")} ` +
    `(${Math.round(np.positionMs / 1000)}s, volume ${np.volume}, shuffle ${client.playback?.options.shuffle}, repeat ${client.playback?.options.repeat})`,
);
