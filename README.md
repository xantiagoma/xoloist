<h1 align="center">xoloist</h1>

<p align="center">
  Unofficial clients for the local WebSocket API of
  <a href="https://github.com/spotify/soloist">Spotify Soloist</a>, the headless Spotify Connect receiver
  for Raspberry Pi, Linux, macOS and Windows.
</p>

<p align="center"><sub>Personal project. Not affiliated with Spotify. See <a href="#disclaimer">Disclaimer</a>.</sub></p>

---

Soloist runs as a daemon (`soloist --device-name … --ws 127.0.0.1:9090`) and exposes a
small JSON-over-WebSocket API: ~15 commands (play, pause, seek, volume, queue, …) and ~12 events.
xoloist provides typed clients for it, tested against Soloist 2.0.0.

## How it works

```
Spotify app ──Spotify Connect──▶ soloist (Spotify's daemon) ──▶ speakers
                                      ▲
                         JSON over WebSocket (127.0.0.1)
                                      │
                                xoloist clients
```

Soloist plays the audio; the xoloist clients are remote controls for its local WebSocket API.
They play no audio, never talk to Spotify's servers and do not include Soloist.

## Clients

| Language | Directory | Package | Status |
| --- | --- | --- | --- |
| TypeScript | [`clients/typescript`](clients/typescript/README.md) | npm [`@xtandard/xoloist`](https://www.npmjs.com/package/@xtandard/xoloist) | 0.x |

More languages (Rust, Go or Zig for IoT devices are the likely next ones) plug in through
[`clients/README.md`](clients/README.md).

## Repository layout

```
spec/                     the protocol, language-neutral (spec/README.md)
  schema/                 JSON Schema of every message
  fixtures/               server messages every client must parse
  conformance/cases.json  operation → expected wire messages and outcome
  fake-daemon/            ONE fake Soloist daemon (Bun) that every client's tests use
clients/<language>/       one normal project per language, with its own mise.toml + Taskfile `ci`
Taskfile.yml              spec:check, clients:check, clients:test, fake-daemon
```

## Development

Toolchains are pinned with [mise](https://mise.jdx.dev); tasks use [Task](https://taskfile.dev).

```bash
mise install            # node, bun, task (each client's mise.toml adds its own)
task spec:check         # schema, fixtures and conformance cases are consistent
task clients:test       # every client's `task ci`
task fake-daemon        # run the fake daemon by hand on :9090
```

## Disclaimer

xoloist is a personal, non-commercial project. It is not a Spotify product and is not affiliated
with, endorsed by or sponsored by Spotify AB. "Spotify" and "Spotify Soloist" are trademarks of
Spotify AB and appear here only to describe compatibility with Soloist's documented local API.
xoloist does not include or redistribute Soloist; get it from Spotify and use it under Spotify's
terms. Compatibility is best effort: the protocol belongs to Spotify and can change.

## License

[MIT](LICENSE). See also [NOTICE](NOTICE).
