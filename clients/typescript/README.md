<h1 align="center">xoloist</h1>

<p align="center">
  Unofficial TypeScript client for the local WebSocket API of
  <a href="https://github.com/spotify/soloist">Spotify Soloist</a>, the headless Spotify Connect receiver.<br/>
  Control playback, read the queue and follow live events from Node, Bun, Deno or the browser.
</p>

<p align="center"><sub>Personal project. Not affiliated with Spotify. See <a href="#disclaimer">Disclaimer</a>.</sub></p>

> **0.x.** The API can still change between minor versions.

---

## Features

- **Fully typed protocol**: every command and event as a discriminated union, with exact wire field names
- **Promise API**: `await client.setVolume(50)` resolves when the daemon accepts the command and rejects on `error`
- **Live events**: `on()`, `once()` and `for await (const e of client.events())`
- **Local playback snapshot**: the last `playback_state` with later delta events applied (`client.playback`)
- **Position interpolation**: `estimatePosition()` from `position_sync`, as the Soloist docs describe
- **Discovery**: `@xtandard/xoloist/node` finds the daemon from the `ws.addr` / `ws.port` files in its data directory
- **Isomorphic core**: runs wherever there is a WHATWG `WebSocket` (Node ≥ 22, Bun, Deno, browsers)

## Install

```bash
bun add @xtandard/xoloist
# or
npm i @xtandard/xoloist
```

## Quick start

Save your Soloist API key once (Soloist ≥ 1.4 reads it from stdin without echoing it), then
start Soloist with its WebSocket API enabled (it is off by default) and pick the device in the
Spotify app:

```bash
soloist setup-api-key
soloist --device-name "Kitchen speaker" --ws 127.0.0.1:9090
```

```ts
import { connectSoloist } from "@xtandard/xoloist";

const client = await connectSoloist({ port: 9090 });

const state = await client.getState();
console.log(state.status, state.item.decorations?.identity?.name);

await client.setVolume(50);
await client.play("spotify:playlist:37i9dQZF1DXcBWIGoYBM5M");

client.on("track_changed", (event) => {
  console.log("Now playing", event.item.decorations?.identity?.name);
});
```

### Find the local daemon

With `--ws 127.0.0.1:0` the OS picks the port, and Soloist writes it into its data directory.
`@xtandard/xoloist/node` reads it for you:

```ts
import { connectLocalSoloist, discoverSoloist } from "@xtandard/xoloist/node";

const client = await connectLocalSoloist(); // default data dir for this OS
const { url } = await discoverSoloist({ dataDir: "/var/lib/soloist" });
```

## Guide

### Login state

The daemon sends `auth_state` on connect. Only `getAuthState()` works before a Spotify Connect
login; everything else rejects with `SoloistServerError("command requires authentication")`.

```ts
if (!client.authState?.logged_in) {
  await client.once("auth_state", { filter: (e) => e.logged_in });
}
```

### Events

```ts
const off = client.on("volume_changed", (e) => console.log(e.volume));
off();

client.on("*", (event) => console.log(event.type));

for await (const event of client.events("queue_changed")) {
  console.log(event.upcoming.map((entry) => entry.item.uri));
}
```

`events()` ends when the connection closes; `break` stops listening.

### Playback position

The daemon does not stream the position. It sends an anchor (`position_sync`) whenever it changes:

```ts
import { estimatePosition } from "@xtandard/xoloist";

const position = client.playback?.position;
if (position) console.log(estimatePosition(position, { durationMs: 200_000 }));
```

### Repeat

The protocol has separate `set_repeat_track` and `set_repeat_context` commands. `setRepeat(mode)`
sends them in the order the docs give.

```ts
await client.setRepeat("track"); // "off" | "context" | "track"
```

### Errors

| Error                    | When                                                                  |
| ------------------------ | --------------------------------------------------------------------- |
| `SoloistServerError`     | the daemon answered with `{ type: "error" }` (`.message`, `.command`) |
| `SoloistTimeoutError`    | no answer within `timeoutMs` (default 10 s, `0` disables)             |
| `SoloistConnectionError` | could not connect, not connected, or closed while waiting             |
| `RangeError`             | invalid argument (e.g. volume outside 0–100), thrown before sending   |

All except `RangeError` extend `SoloistError`.

### Event order

Soloist answers most control commands with `command_result` first and then their events, but
`set_volume` sends `volume_changed` first. Register `once()` before sending if you wait for the
event. The observed sequences are in the repo's
[`spec/README.md`](https://github.com/xantiagoma/xoloist/blob/main/spec/README.md#observed-behaviour).

### How answers are matched

Soloist commands carry no request id. The client matches answers in order: the next `error`, or the
next event of the expected type, answers the oldest pending command. A control command resolves on
`command_result`, which means _accepted_, not _applied_: watch the events for the actual change.

### Other runtimes

On Node < 22, pass a `WebSocket` implementation:

```ts
import WebSocket from "ws";
const client = await connectSoloist({ port: 9090, WebSocket });
```

## API

### `connectSoloist(options)` / `new SoloistClient(options)`

| Option      | Default                |                                                       |
| ----------- | ---------------------- | ----------------------------------------------------- |
| `url`       |                        | e.g. `ws://127.0.0.1:9090`; overrides `host` / `port` |
| `host`      | `127.0.0.1`            |                                                       |
| `port`      |                        | required unless `url` is set                          |
| `WebSocket` | `globalThis.WebSocket` |                                                       |
| `timeoutMs` | `10000`                | for connecting and for each command                   |

### `SoloistClient`

| Member                                                                                                      |                                                          |
| ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `connect()`                                                                                                 | opens the socket, resolves with the initial `auth_state` |
| `close()` / `[Symbol.dispose]()`                                                                            | closes; pending commands reject                          |
| `connected`, `authState`, `playback`                                                                        | current state                                            |
| `getAuthState()`, `getState()`, `getQueue(limit?)`                                                          | queries                                                  |
| `play(uri?)`, `pause()`, `skipNext()`, `skipPrev()`, `seek(ms)`                                             | transport                                                |
| `setVolume(0–100)`, `setShuffle(bool)`, `setRepeat(mode)`, `setRepeatTrack(bool)`, `setRepeatContext(bool)` | options                                                  |
| `addToQueue(trackUri)`, `activate()`, `deactivate()`                                                        | queue / device                                           |
| `send(command)`                                                                                             | raw typed command                                        |
| `on(type \| "*", listener)`, `once(type, { filter, signal })`, `events(type?)`, `onClose(listener)`         | events                                                   |

### Helpers

- `estimatePosition(position, { now?, durationMs? })`
- `applyEvent(snapshot, event)`: the pure reducer behind `client.playback`
- `soloistUrl(host, port)`
- `@xtandard/xoloist/node`: `defaultDataDir()`, `discoverSoloist({ dataDir? })`, `connectLocalSoloist(options)`

## Security

The Soloist WebSocket API has no authentication or TLS. Bind it to loopback (`--ws 127.0.0.1:…`).
The API key is only used to start the daemon; this client never needs it.

## Other languages

This is one client of the [xoloist](https://github.com/xantiagoma/xoloist) repository. Every
client is tested against the same protocol schema, conformance cases and fake daemon.

## Disclaimer

xoloist is a personal, non-commercial project. It is not a Spotify product and is not affiliated
with, endorsed by or sponsored by Spotify AB. "Spotify" and "Spotify Soloist" are trademarks of
Spotify AB and appear here only to describe compatibility with Soloist's documented local API.
xoloist does not include or redistribute Soloist; get it from Spotify and use it under Spotify's
terms. Compatibility is best effort: the protocol belongs to Spotify and can change.

## License

[MIT](./LICENSE). See also [NOTICE](./NOTICE).
