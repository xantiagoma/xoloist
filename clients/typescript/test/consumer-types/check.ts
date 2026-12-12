// Type-checked against the PACKED package (see run.sh), as a user's project sees it.
import {
  connectSoloist,
  estimatePosition,
  type PlaybackStateEvent,
  type SoloistEvent,
} from "@xtandard/xoloist";
import { soloistVersion, type SoloistStatus } from "@xtandard/xoloist/daemon";
import { discoverSoloist } from "@xtandard/xoloist/node";

export async function main(): Promise<void> {
  const { url } = await discoverSoloist();
  const client = await connectSoloist({ url });
  const state: PlaybackStateEvent = await client.getState();
  const ms: number = estimatePosition(state.position);
  client.on("volume_changed", (event) => event.volume satisfies number);
  for await (const event of client.events()) event satisfies SoloistEvent;
  const expiresAt: Date = (await soloistVersion()).expiresAt;
  const status: SoloistStatus | undefined = undefined;
  void ms;
  void expiresAt;
  void status;
}
