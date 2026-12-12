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

## How it works

```
Spotify app ──Spotify Connect──▶ soloist (Spotify's daemon) ──▶ speakers
                                      ▲
                         JSON over WebSocket (127.0.0.1)
                                      │
                               @xtandard/xoloist
```

[Soloist](https://github.com/spotify/soloist) is Spotify's headless Spotify Connect receiver. It
logs in, streams, decodes and **plays the audio** (Core Audio on macOS, PipeWire/PulseAudio on
Linux, WASAPI on Windows), and shows up in the Spotify app's device picker.

xoloist is only a **remote control** for it: it connects to Soloist's local WebSocket API, sends
commands and receives events. It plays no audio, never talks to Spotify's servers and does not
include Soloist. You download and run Soloist yourself.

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

See [`examples/`](https://github.com/xantiagoma/xoloist/tree/main/clients/typescript/examples):
`now-playing.ts` follows playback, `remote.ts` is a tiny command-line remote.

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

## Running Soloist

### First run

1. Get an API key at <https://developer.spotify.com/dashboard/soloist> (Premium account).
2. `soloist setup-api-key` and paste it (stored in Soloist's data directory, not echoed).
3. `soloist --device-name "Living room" --ws 127.0.0.1:9090`.
4. In the Spotify app, on the same network, pick "Living room" in the device picker. The session
   is stored, so later runs log in by themselves.

With `--ws 127.0.0.1:0` the OS picks the port and Soloist writes it to `ws.port` in its data
directory; `connectLocalSoloist()` reads it. A fixed port is simpler for services.

### As a service (Raspberry Pi / Linux, systemd user unit)

`~/.config/systemd/user/soloist.service`:

```ini
[Unit]
Description=Soloist (Spotify Connect receiver)
After=network-online.target pipewire.service
Wants=network-online.target

[Service]
ExecStart=%h/.local/bin/soloist --device-name "Living room" --ws 127.0.0.1:9090
Restart=on-failure
# Exit code 10 means the Soloist build expired (builds expire after 90 days): download a new one.
RestartPreventExitStatus=10

[Install]
WantedBy=default.target
```

```bash
systemctl --user enable --now soloist
loginctl enable-linger "$USER"   # keep it running without a login session
```

Then connect with `connectSoloist({ port: 9090 })`. (Discovery with `connectLocalSoloist()` reads
`~/.local/share/soloist` by default; pass `dataDir` if the service uses `StateDirectory=` or
`--data-dir`.)

## Troubleshooting

| Symptom                                                               | Cause / fix                                                                                        |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `SoloistConnectionError: No Soloist WebSocket found in …`             | Soloist is not running, or was started without `--ws`, or uses another data directory (`dataDir`). |
| `SoloistConnectionError: Could not connect …`                         | Wrong host/port, or Soloist stopped. The WebSocket API only listens where `--ws` says.             |
| `SoloistServerError: command requires authentication`                 | Not logged in yet: pick the device in the Spotify app (`client.authState.logged_in`).              |
| `SoloistServerError: add_to_queue requires a valid Spotify track URI` | Only `spotify:track:…` URIs can be queued; play albums/playlists with `play(uri)`.                 |
| `SoloistTimeoutError`                                                 | Soloist accepted the connection but did not answer in `timeoutMs`; check `soloist ctl status`.     |
| Soloist exits with code 10                                            | The build expired (90 days after its build date): download the current release.                    |

## FAQ

**Does xoloist play the audio?** No, Soloist does. xoloist only controls it.

**Does it need my Spotify password or tokens?** No. Soloist handles login through Spotify
Connect, and its API key is only used to start Soloist. The WebSocket API has no credentials.

**Can I control Soloist on another machine?** Only if that Soloist binds its WebSocket to a
reachable address, which the Soloist docs advise against: the API has no authentication or TLS.
Prefer running your code next to Soloist, or tunnel (SSH) to its loopback port.

**Is the protocol stable?** It is Spotify's and can change. xoloist is checked against the
version in the repo's [`spec/README.md`](https://github.com/xantiagoma/xoloist/blob/main/spec/README.md#observed-behaviour).

## For AI agents using this library

- Soloist (not this library) plays audio; it must be running with `--ws` and logged in (the user
  picks the device in the Spotify app once). Check `client.authState?.logged_in` before commands.
- Prefer `connectLocalSoloist()` from `@xtandard/xoloist/node` on the same machine; otherwise
  `connectSoloist({ port })`.
- Control methods resolve when Soloist _accepts_ the command. To wait for the effect, register
  `client.once(…)` **before** sending (e.g. `volume_changed` can arrive before the reply).
- Read state with `client.getState()` or the live `client.playback` snapshot; compute the current
  position with `estimatePosition(state.position)`.
- Errors are typed (`SoloistServerError` carries Soloist's exact message); see Troubleshooting.
- Never ask the user for their Soloist API key: they store it with `soloist setup-api-key`.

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
