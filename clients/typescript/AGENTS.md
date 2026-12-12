# @xtandard/xoloist (TypeScript client) — notes for agents

The TypeScript client in `clients/typescript` of the xoloist repo. **Read the root `AGENTS.md`
first**: what Soloist is (it plays the audio; this library is only a remote control for its local
WebSocket), repo rules, verifying against a real Soloist, release model.
Protocol reference: https://developer.spotify.com/personal/documentation/soloist/reference/websocket-api
and `../../spec/README.md` (including the real daemon's observed behaviour).

The public API reference is `README.md` (Guide + API tables): reconnect, `{ signal, timeoutMs }`,
`{ applied: true }`, `waitFor`, `events` / `snapshots` / `nowPlayingUpdates`, `nowPlaying`, `can`,
`seekBy`. This file covers the internals and the traps behind them (Key Patterns).

## Tooling

- **Package manager**: Bun (`bun install`, `bun run <script>`, `bunx <pkg>`)
- **Toolchain**: Vite+ (`vp`): test, lint, fmt, build
- **Node**: managed via mise (`mise.toml`, Node 22.22.3; >= 22.18 needed for the TS config)

## Scripts

- `bun run test`: tests (vitest via `vp test run`; needs Bun on PATH for the fakes)
- `bun run test:coverage`: tests with v8 coverage
- `bun run lint` / `bun run format`: oxlint / oxfmt
- `bun run check`: lint + format check + typecheck (incl. `*.test-d.ts`). Keep it green.
- `bun run build`: tsdown via `vp pack` → `dist/{index,entry-node}.{mjs,cjs,d.mts,d.cts}`
- `test/consumer-types/run.sh`: after a build, type-checks the packed package in a clean project
- `bun run example:now-playing` / `bun run example:remote -- <cmd>`: need a running daemon with `--ws`
- `bun run example:demo`: web control panel on http://localhost:3737 (Bun.serve + HTML import;
  `examples/demo/`); uses every API incl. `/daemon`. It starts and owns a Soloist on launch, and
  its Start/Stop/Re-pair/API-key buttons act on the user's real Soloist. Served with
  `development: false`: Bun's HMR client crashes on `<link>` tags without `href` (injected by
  dark-mode browser extensions) and kills the page script
- `bun run release` / `bun run release:dry`: see Releasing
- `bun scripts/live-exercise.ts`: every command against a REAL Soloist (see the root AGENTS.md,
  "Verifying against a real Soloist"); changes playback

`task ci` in this directory runs everything CI runs.

## Releasing

- `bun run release:dry` — show the next version and its notes, change nothing
- `bun run release` — runs check + tests, bumps `package.json`, prepends `CHANGELOG.md`, commits
  `chore(release): @xtandard/xoloist vX`, tags `clients/typescript/vX` and pushes. No prompts, no
  browser. Explicit version: `bun run release -- -r 0.1.0`.
- The tag push triggers `.github/workflows/release-typescript.yml`: checks, build, consumer types,
  `npm publish --provenance` to `latest` and the GitHub release (marked latest) with this
  version's CHANGELOG section. Always plain 0.x versions: no prereleases, no dist-tags.
- `scripts/release.ts` is changelogen scoped to this client: only commits touching
  `clients/typescript/` or `spec/`, only `clients/typescript/v*` tags. Version rules (ZeroVer):
  breaking/feat → minor, else patch.
- npm auth is trusted publishing (OIDC), no NPM_TOKEN. Set up once on npmjs.com with
  `npx npm@11 trust github @xtandard/xoloist --repo xantiagoma/xoloist --file release-typescript.yml --allow-publish`.
- Re-publish a tag after a failure (idempotent: skips npm if the version exists):
  `gh workflow run release-typescript.yml -f tag=clients/typescript/v0.0.2`.

## Config

All tool configuration lives in `vite.config.ts`. Do NOT create separate vitest/oxlint/oxfmt configs.

## Project Structure

```
src/
  index.ts        — main barrel (isomorphic, no node: imports)
  entry-node.ts   — `@xtandard/xoloist/node`: data-dir discovery, stale-file check (node:fs, node:os)
  entry-daemon.ts — `@xtandard/xoloist/daemon`: find/version/status/setupApiKey/pair/start/stop
                    the soloist executable (node:child_process)
  client.ts       — SoloistClient: connection + reconnect, FIFO answer matching, commands,
                    applied waits, events and async iterators
  now-playing.ts  — nowPlaying / coverUrl: flat display view of a snapshot (pure)
  internal/async.ts — sleep, race (signal + timeout), backoffDelay, abortableIterator
  types.ts        — wire types: entities, events, commands, ReplyOf/EventOf
  state.ts        — applyEvent reducer, estimatePosition
  errors.ts       — SoloistError + Server/Timeout/Connection subclasses
test/
  global-setup.ts — starts the shared fake daemon (../../spec/fake-daemon, Bun) once per run
  helpers/fake-daemon.ts — opens an isolated fake-daemon session per test (HTTP control API,
                    scenario() to change it mid-test)
  async-api.test.ts — reconnect, cancellation, applied controls, waitFor, iterators
  daemon.test.ts  — process management against ../../spec/fake-soloist/soloist (temp data dirs)
  conformance.test.ts — runs ../../spec/conformance/cases.json
  *.test.ts, types.test-d.ts
  consumer-types/ — check.ts + run.sh
examples/         — runnable with bun, excluded from tests
```

## Key Patterns

- Wire types keep the protocol's snake_case names; method names are camelCase (`setVolume` → `set_volume`).
- Open string unions use `LooseString<…>` so unknown future values still type-check.
- Commands have no request id: answers are matched FIFO (head pending command gets the next `error`
  or the next event of its expected type, see `REPLY_TYPE` in `client.ts`).
- Async primitives come from `@xtandard/lib` (`Completer` for pending replies and connect,
  `AsyncChannel.broadcast` for `events()`). Don't reimplement these; check `@xtandard/lib` first.
- `@xtandard/lib` is the only runtime dependency, range `>=0.10.0 <1`.
- Validate numeric args (`RangeError`) before sending; let the daemon validate URIs. The client
  is deliberately stricter than Soloist (which accepts and truncates `volume: 1.5`).
- `client.playback` is `applyEvent` (pure reducer in `state.ts`) over the last `playback_state`
  plus deltas; a logout (`auth_state` with `logged_in: false`) clears it.
- Control methods resolve on `command_result` = accepted, not applied. Real event order matters:
  `set_volume`'s `volume_changed` arrives BEFORE its `command_result`; seek and skips go through
  `buffering`. `{ applied: true }` registers its waiter before sending (`#control` /
  `#appliedWaiter`); code waiting on events by hand must register `once()` before sending too.
  "Applied" is a snapshot predicate (volume, shuffle, repeat, play()/pause() status) or "the next
  full `playback_state`" (seek, skips, `play(uri)`, whose effect we can't predict exactly).
- A timed-out/aborted command stays in `#pending` (its Completer is just rejected) so its late
  answer is consumed instead of answering the next command. Don't "clean up" by removing it.
- Two lifetimes: a socket close (`onClose`, fires on every drop) vs the client ending for good
  (`#onEnd`: `close()`, drop without `reconnect`, reconnect gave up). `once`, `waitFor` and the
  iterators only end/reject on the latter, so they survive reconnects. The `events()` channel is
  closed only on the end, and reset by a later `connect()`.
- Status turns `open` BEFORE the first `auth_state` is emitted (`beforeEmit` in `#handleMessage`):
  Node's WebSocket delivers `auth_state` and `playback_state` in one tick, so setting it later
  makes listeners see a stale status.
- No `using` / `await using` in `src/`: Node 22 cannot parse it; don't rely on the build to down-level it.
  Use try/finally (tests may use `using`).
- `AbortSignal.any` (Node ≥ 20.3) combines the caller's signal with internal cancellation.
- Async helpers not in `@xtandard/lib` live in `src/internal/async.ts` (candidates to upstream).
- Daemon module: "ready" = `soloist.pid` holds the child's pid AND `ws.port` exists (Soloist
  writes both ~0.15 s after start and removes them on exit, so a leftover file can't fool it).
  Always pass `--data-dir` explicitly. API keys go through stdin (`setupApiKey`) or the
  `SOLOIST_API_KEY` env var, never argv (visible in `ps`), and are scrubbed from error output.
  Never read `credentials/api_key`; `hasApiKey` only checks it exists.
- Daemon tests must use a temp `dataDir` and the fake binary, never the user's real Soloist.
- Public API changes need: TSDoc, README (API tables, guide), `clients/README.md` API-shape table
  if the concept is cross-language, a conformance case if behaviour is protocol-level.

## Testing

Vitest via `vp test run`; import from `vitest`, not `bun:test`. Tests talk to the shared fake
daemon (`spec/fake-daemon`), never a per-language mock: protocol behaviour belongs in the spec's
conformance cases so every client gets it. Bun must be on PATH. Register `once()`
before triggering the event it waits for (the initial `playback_state` arrives right after
`auth_state`).

## Before every commit

Update README.md, TSDoc, this AGENTS.md (CLAUDE.md only imports it) and tests along with code.
Conventional Commits scoped `typescript` (or `spec`).
