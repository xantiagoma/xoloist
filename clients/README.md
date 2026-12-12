# Clients

One directory per language. Each is a normal project for its ecosystem (its own manifest,
lockfile, toolchain pin and README) and shares only the spec in [`../spec`](../spec/README.md).

| Language | Directory | Package |
| --- | --- | --- |
| TypeScript | [`typescript`](typescript/README.md) | npm `@xtandard/xoloist` |

## Adding a language

A client is done when every item below holds. Keep the PR to `clients/<lang>/` plus one workflow
file and the tables in this README and the root README.

1. **Directory** `clients/<lang>/` with:
   - the ecosystem's manifest and lockfile (`Cargo.toml`, `go.mod`, `build.zig.zon`, …);
   - `LICENSE` and `NOTICE`, byte-identical copies of the root ones (`task clients:check` verifies);
   - `mise.toml` pinning its toolchain, plus `bun` (the fake daemon runs on Bun);
   - `Taskfile.yml` with a `ci` task: install, format check, lint, typecheck/build, tests;
   - `README.md` for its registry page: same header, Disclaimer and License sections as
     [`typescript/README.md`](typescript/README.md);
   - `AGENTS.md` with its tooling, structure, patterns and gotchas, and a `CLAUDE.md` containing
     only `@AGENTS.md` (one source for every agent).
2. **Types** for every message in [`spec/schema/soloist.schema.json`](../spec/schema/soloist.schema.json).
   Generate them with an off-the-shelf tool when the ecosystem has one (quicktype, typify for
   Rust, …) or write them by hand; either way, server messages must be tolerant: unknown string
   values (`entity_type`, `status`, …) and extra fields must not fail parsing.
3. **Parsing**: a test parses every message in
   [`spec/fixtures/server-messages.json`](../spec/fixtures/server-messages.json).
4. **Conformance**: a test runs every case in
   [`spec/conformance/cases.json`](../spec/conformance/cases.json) against the fake daemon, skipping
   only cases whose `requires` names a feature the client does not implement (list the features it
   does implement in its README). Start the daemon once per test run
   (`bun ../../spec/fake-daemon/main.ts --port 0`, read the port from its first stdout line) and
   use a fresh session per case (`ws://127.0.0.1:<port>/s/<id>`). See
   [`typescript/test/conformance.test.ts`](typescript/test/conformance.test.ts) for a reference
   runner. **Do not write a per-language fake server**: missing behaviour goes into the shared
   fake daemon and a new conformance case.
5. **CI**: `.github/workflows/client-<lang>.yml`, copied from
   [`client-typescript.yml`](../.github/workflows/client-typescript.yml), running `task ci` and
   filtered on `clients/<lang>/**`, `spec/**` and the workflow file.
6. **Releases** like the TypeScript client: tags `clients/<lang>/vX.Y.Z` (the form Go requires for
   a module in a subdirectory), a release command that bumps, writes the client's `CHANGELOG.md`
   from the conventional commits touching `clients/<lang>/` or `spec/`, tags and pushes, and a
   `.github/workflows/release-<lang>.yml` on `clients/<lang>/v*` that publishes with the
   registry's trusted publishing (OIDC) where available and creates the GitHub release. No
   prompts, no browser, no long-lived tokens. Set it up in the same PR, or mark the client "not
   published" in the tables.

## API shape

Same concepts in every language, idiomatic names (camelCase in TypeScript, snake_case in Rust and
Python, MixedCaps in Go):

| Concept | TypeScript | Notes |
| --- | --- | --- |
| connect | `connectSoloist({ url })`, `client.connect()` | resolves with the initial `auth_state` |
| queries | `getAuthState`, `getState`, `getQueue(limit?)` | answered by their own event |
| controls | `play(uri?)`, `pause`, `skipNext`, `skipPrev`, `seek`, `setVolume`, `setShuffle`, `setRepeat(mode)`, `addToQueue`, `activate`, `deactivate` | resolve on `command_result` |
| applied | `{ applied: true }` on controls, `waitFor(predicate)` | wait for the snapshot, not the reply; register before sending |
| cancellation | `{ signal, timeoutMs }` per call | a timed-out command keeps its FIFO slot so its late answer is dropped |
| reconnect | `reconnect: true \| { backoff…, maxAttempts, resolveUrl }`, `status`, `onStatus` | listeners/streams survive drops; re-discover the port |
| events | `on`, `once`, `events()`, `snapshots()`, `nowPlayingUpdates()` | any idiomatic stream/callback form (async iterator, channel, Stream) |
| snapshot (optional feature `snapshot`) | `client.playback`, `nowPlaying()`, `can(action)` | last `playback_state` + deltas |
| helpers | `estimatePosition`, `nowPlaying`, `coverUrl` | pure; `estimatePosition` covered by `offline` conformance cases |
| errors | `RangeError`, `SoloistServerError`, `SoloistTimeoutError`, `SoloistConnectionError` | conformance kinds `invalid_argument`, `server_error`, `timeout`, `connection` |
| discovery | `@xtandard/xoloist/node`: `discoverSoloist`, `defaultDataDir` | reads `ws.addr` / `ws.port` from the data directory; rejects stale files (dead `soloist.pid`) |
| process management (optional) | `@xtandard/xoloist/daemon`: `findSoloist`, `soloistVersion`, `soloistStatus`, `setupApiKey`, `pairSoloist`, `startSoloist`, `stopSoloist`, `ensureSoloist` | `spec/README.md#process-behaviour`; test with `spec/fake-soloist/soloist`. Most useful in the IoT clients |

Answer matching is the same everywhere because the protocol has no request ids: the next `error`,
or the next event of the expected type, answers the oldest pending command.

### Constrained devices (IoT)

For Rust, Zig or Go on small devices, keep the core free of an async runtime where the ecosystem
allows it (e.g. a Rust core that parses and builds messages, with `tokio`/blocking transports
behind features), and keep the `snapshot` feature optional.
