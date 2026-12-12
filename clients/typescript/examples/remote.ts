// A tiny command-line remote for a local Soloist (started with --ws).
//   bun examples/remote.ts now | play [uri] | pause | next | prev | vol <0-100> | seek <seconds>
//                         | shuffle on|off | repeat off|context|track | queue [n] | add <track uri>
import { estimatePosition, type Entity } from "../src/index.ts";
import { connectLocalSoloist } from "../src/entry-node.ts";

const [command = "now", arg] = process.argv.slice(2);
const name = (e: Entity) => e.decorations?.identity?.name ?? (e.uri || "nothing");
const artists = (e: Entity) => e.decorations?.creators?.map((c) => name(c.entity)).join(", ");

using client = await connectLocalSoloist();
if (!client.authState?.logged_in) {
  console.error(`Not logged in: pick "${client.authState?.device_name}" in the Spotify app.`);
  process.exit(1);
}

switch (command) {
  case "now": {
    const s = await client.getState();
    const at = Math.round(estimatePosition(s.position) / 1000);
    console.log(
      `${s.status}: ${name(s.item)} — ${artists(s.item) ?? ""} (${at}s, volume ${s.volume})`,
    );
    break;
  }
  case "play":
    await client.play(arg);
    break;
  case "pause":
    await client.pause();
    break;
  case "next":
    await client.skipNext();
    break;
  case "prev":
    await client.skipPrev();
    break;
  case "vol":
    await client.setVolume(Number(arg));
    break;
  case "seek":
    await client.seek(Math.round(Number(arg) * 1000));
    break;
  case "shuffle":
    await client.setShuffle(arg === "on");
    break;
  case "repeat":
    await client.setRepeat((arg ?? "off") as "off" | "context" | "track");
    break;
  case "queue": {
    const q = await client.getQueue(Number(arg ?? 10));
    q.upcoming.forEach((entry, i) =>
      console.log(`${i + 1}. ${name(entry.item)} (${entry.source})`),
    );
    break;
  }
  case "add":
    await client.addToQueue(arg!);
    break;
  default:
    console.error(`unknown command: ${command}`);
    process.exit(1);
}
