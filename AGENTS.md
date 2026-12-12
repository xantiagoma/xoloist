# xoloist — notes for agents

Unofficial, personal-use clients for the local WebSocket API of **Spotify Soloist**, Spotify's
headless Spotify Connect receiver. One repo: a language-neutral `spec/` plus one project per
language in `clients/<lang>/`. Today: TypeScript (npm `@xtandard/xoloist`). Likely next: Rust,
Go or Zig for IoT devices.

## What is what (read first)

```
Spotify app ──Spotify Connect──▶ soloist (Spotify's binary) ──▶ speakers
                                      ▲
                         JSON over WebSocket (127.0.0.1, --ws ADDR:PORT)
                                      │
                                xoloist clients
```

- **Soloist plays the audio** (Core Audio / PipeWire / PulseAudio / WASAPI), logs in through
  Spotify Connect and appears in the Spotify app's device picker. It is a Spotify binary we do
  not build, bundle or redistribute.
- **xoloist is a remote control**: it sends commands and receives events over Soloist's local
  WebSocket. No audio, no Spotify servers, no credentials.
- The WebSocket API is off unless Soloist runs with `--ws`. It has no auth/TLS: loopback only.
- Soloist ≥ 1.4 stores its API key with `soloist setup-api-key` (stdin); `--api-key` is an
  override. **Builds expire 90 days after their build date** (`--version` prints it; exit code 10;
  no "latest" endpoint): devices must replace the executable at least quarterly. Process-level
  facts (startup, lock, shutdown, files, exit codes) are in `spec/README.md#process-behaviour`.

## Layout

- `spec/` — the protocol, language-neutral. Read `spec/README.md`: schema, fixtures, conformance
  case format, **observed behaviour of the real daemon**, fake daemon control API.
  - `schema/soloist.schema.json` — every message (server tolerant, client strict)
  - `fixtures/server-messages.json` — `recorded` (real Soloist 2.0.0, anonymized) + `synthetic`
  - `conformance/cases.json` — op → expected wire messages and outcome, run by every client
  - `fake-daemon/main.ts` — THE fake Soloist (Bun): WebSocket + HTTP control, isolated sessions
  - `fake-soloist/soloist` — fake `soloist` executable for process tests (version/expiry, data-dir
    lock, pid/ws files, SIGTERM, setup-api-key, --pair); serves the WebSocket via the fake daemon
  - `scripts/` — `check.ts` (spec consistency), `validate-trace.ts`, `sanitize-trace.ts`
- `clients/<lang>/` — a normal project per ecosystem (each client's README is its public API
  reference: protocol commands plus the client-side layer of reconnect, cancellation,
  `applied` waits, snapshot and streams; see `clients/README.md#api-shape`): `mise.toml`, `Taskfile.yml` (`ci` task),
  README (registry page), `AGENTS.md`, LICENSE/NOTICE copies. `clients/README.md` has the
  checklist for adding a language and the cross-language API shape.
- `docs/` — local-only background notes (gitignored).
- `tmp/` — gitignored scratch: the downloaded Soloist binary (`tmp/soloist/`), traces, live logs.

## Tasks

- `task spec:check` · `task clients:check` · `task clients:test` · `task ci` (all) ·
  `task fake-daemon` (on :9090)
- Per client: `task -d clients/typescript ci`, or the client's own scripts.
- **mise gotcha**: `mise install` / `mise exec` also try to install the user's *global* tools
  (an ffmpeg build that fails). Use `MISE_EXEC_AUTO_INSTALL=false MISE_NOT_FOUND_AUTO_INSTALL=false
  mise exec -- task ci`, install only this repo's tools (`mise install node@22.22.3 bun@1.4.5
  task@3.53.1`), or call `bun` directly.
- The fake daemon needs Bun on PATH, for every client's tests.

## Rules

- **Protocol knowledge lives in `spec/`.** Behaviour every client must have gets a conformance
  case. New fake-daemon behaviour goes in `spec/fake-daemon`, never in a per-language mock.
- **Mirror the real daemon.** When the real Soloist and the docs disagree, the real daemon wins:
  update `spec/README.md#observed-behaviour`, the fake daemon and the cases.
- **Recordings are personal data.** A `soloist ctl trace` contains the listener's history. Run it
  through `spec/scripts/sanitize-trace.ts` before anything enters the repo, and check no real
  names, URIs or cover URLs remain. The repo is public.
- **Never commit Soloist binaries** or anything from its release archives (`tmp/` is ignored).
- **Never ask for or handle the user's API key.** They store it with `soloist setup-api-key`
  themselves (e.g. a terminal running `nano` on a temp file piped into it); verify only that
  `credentials/api_key` exists in Soloist's data directory, never read it.
- **Naming / trademarks**: brand with its first letter swapped for "x" (Soloist → xoloist), no
  brand in package or repo names, "Spotify"/"Soloist" only descriptively. Every client keeps the
  Disclaimer section and the NOTICE file. npm rejected the unscoped `xoloist` (too similar to
  `kolorist`), hence the `@xtandard/` scope, as with `@xtandard/xyte`.
- **Reuse before writing**: TypeScript async primitives come from `@xtandard/lib` (`Completer`,
  `AsyncChannel`, …). Check it before hand-rolling helpers.
- Conventional Commits with a scope: `feat(typescript): …`, `fix(spec): …`, `docs(…)`.

## Verifying against a real Soloist

1. Download the current build for the machine into `tmp/soloist/` (URLs in the Soloist docs, e.g.
   `https://soloist-builds.spotifycdn.com/soloist_release_osx_arm64.tar.gz`) and extract it.
2. The user stores the API key: `tmp/soloist/soloist setup-api-key` (in their own terminal).
3. Start it in the background: `soloist --device-name "xoloist dev" --ws 127.0.0.1:0`; the port is
   written to `ws.port` in Soloist's data directory (macOS: `~/Library/Application Support/soloist`).
4. Record: `soloist ctl trace > tmp/soloist/trace.log`.
5. The user picks "xoloist dev" in the Spotify app and starts playback (audio comes out of that
   machine).
6. Run `clients/typescript/scripts/live-exercise.ts` (changes playback; restores volume/repeat).
7. `bun spec/scripts/validate-trace.ts tmp/soloist/trace.log` (must report 0 invalid), then
   `bun spec/scripts/sanitize-trace.ts …` for new fixtures; compare event order and error
   messages with `spec/README.md#observed-behaviour` and update spec + fake daemon.

Last verified: Soloist 2.0.0 (macOS arm64), 2026-12-12: all commands, 86 events, 0 invalid; device
switch away and back from the Spotify app; process behaviour (startup, second instance, SIGTERM,
files). Not verified yet: commands while another device is active; whether a running daemon stops
at expiry; behaviour with an invalid/revoked API key.

Restarting or stopping the user's Soloist interrupts their music: say so and get a go-ahead first.

## Releases

Per client, fully automated, plain ZeroVer 0.x versions straight to npm `latest` (no
prereleases, no dist-tags): tags `clients/<lang>/vX.Y.Z`, workflow
`.github/workflows/release-<lang>.yml`, trusted publishing (OIDC), GitHub release created by the
workflow. TypeScript: `bun run release` in `clients/typescript` (details in its AGENTS.md). No
step may prompt or open a browser.

## Decisions (and why)

- **TypeScript first, other languages on demand**: ~15 commands and ~12 events are cheap to write
  by hand; the cost per language is the async/WebSocket runtime and toolchain upkeep. No custom
  code generator; types for new languages come from the JSON Schema with off-the-shelf tools.
- **One fake daemon for all languages**: per-language mock servers drift (lesson from the
  multi-language xtandard-image clients).
- **No request ids in the protocol**: clients match answers FIFO (head pending command gets the
  next `error` or the next event of its expected type). Broadcasts of the same type can arrive
  first; harmless, same data.
