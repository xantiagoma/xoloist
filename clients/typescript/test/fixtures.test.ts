// Every server message in spec/fixtures (recorded from Soloist 2.0.0, plus tolerance cases)
// reaches listeners intact and passes through the snapshot reducer.
import { expect, test } from "vitest";
import fixtures from "../../../spec/fixtures/server-messages.json" with { type: "json" };
import { applyEvent, SoloistClient, type SoloistEvent } from "../src/index.ts";
import { fakeDaemon } from "./helpers/fake-daemon.ts";

const messages = [...fixtures.recorded, ...fixtures.synthetic] as SoloistEvent[];

test("the client parses and emits every fixture", async () => {
  const daemon = await fakeDaemon({ logged_in: false });
  using client = new SoloistClient({ url: daemon.url });
  await client.connect();

  const received: SoloistEvent[] = [];
  const all = new Promise<void>((resolve) =>
    client.on("*", (event) => {
      received.push(event);
      if (received.length === messages.length) resolve();
    }),
  );
  for (const message of messages) await daemon.broadcast(message);
  await all;
  expect(received).toEqual(messages);
});

test("applyEvent accepts every fixture", () => {
  let state = applyEvent(
    undefined,
    messages.find((m) => m.type === "playback_state")!,
  );
  for (const message of messages) state = applyEvent(state, message) ?? state;
  expect(state).toBeDefined();
});
