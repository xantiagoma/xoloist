# xoloist (TypeScript client)

npm package `@xtandard/xoloist`, in `clients/typescript` of the xoloist repo (see the root CLAUDE.md for the
repo layout, the shared spec and how clients fit together). Typed TypeScript client for the Spotify Soloist WebSocket API (a local JSON WebSocket exposed by
`soloist --ws ADDR:PORT`). Unofficial. Protocol reference:
https://developer.spotify.com/personal/documentation/soloist/reference/websocket-api

## Tooling

- **Package manager**: Bun (`bun install`, `bun run <script>`, `bunx <pkg>`)
- **Toolchain**: Vite+ (`vp`): test, lint, fmt, build
- **Node**: managed via mise (`mise.toml`, Node 22.22.3; >= 22.18 needed for the TS config)

## Scripts

- `bun run test`: tests (vitest via `vp test run`)
- `bun run test:coverage`: tests with v8 coverage
- `bun run lint` / `bun run format`: oxlint / oxfmt
- `bun run check`: lint + format check + typecheck (incl. `*.test-d.ts`). Keep it green.
- `bun run build`: tsdown via `vp pack` → `dist/{index,entry-node}.{mjs,cjs,d.mts,d.cts}`
- `test/consumer-types/run.sh`: after a build, type-checks the packed package in a clean project
- `bun run example:now-playing`: needs a running daemon with `--ws`
- `bun run release` / `bun run release:dry`: see Releasing

`task ci` in this directory runs everything CI runs.

## Releasing

- `bun run release:dry` — show the next version and its notes, change nothing
- `bun run release` — runs check + tests, bumps `package.json`, prepends `CHANGELOG.md`, commits
  `chore(release): @xtandard/xoloist vX`, tags `clients/typescript/vX` and pushes. No prompts, no
  browser. Explicit version: `bun run release -- -r 0.1.0`.
- The tag push triggers `.github/workflows/release-typescript.yml`: checks, build, consumer types,
  `npm publish --provenance` (dist-tag = preid for prereleases, e.g. `alpha`; `latest` otherwise)
  and the GitHub release (prerelease for `-` versions) with this version's CHANGELOG section.
- `scripts/release.ts` is changelogen scoped to this client: only commits touching
  `clients/typescript/` or `spec/`, only `clients/typescript/v*` tags. Version rules: prerelease →
  next prerelease (`0.0.1-alpha.0` → `0.0.1-alpha.1`); breaking/feat → minor; else patch. Leave
  prerelease with `-r 0.1.0`.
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
  entry-node.ts   — `@xtandard/xoloist/node`: data-dir discovery (node:fs, node:os)
  client.ts       — SoloistClient: connection, FIFO answer matching, commands, events
  types.ts        — wire types: entities, events, commands, ReplyOf/EventOf
  state.ts        — applyEvent reducer, estimatePosition
  errors.ts       — SoloistError + Server/Timeout/Connection subclasses
test/
  global-setup.ts — starts the shared fake daemon (../../spec/fake-daemon, Bun) once per run
  helpers/fake-daemon.ts — opens an isolated fake-daemon session per test (HTTP control API)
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
- Validate numeric args (`RangeError`) before sending; let the daemon validate URIs.

## Testing

Vitest via `vp test run`; import from `vitest`, not `bun:test`. Tests talk to the shared fake
daemon (`spec/fake-daemon`), never a per-language mock: protocol behaviour belongs in the spec's
conformance cases so every client gets it. Bun must be on PATH. Register `once()`
before triggering the event it waits for (the initial `playback_state` arrives right after
`auth_state`).

## Before every commit

Update README.md, TSDoc, CLAUDE.md and tests along with code. Conventional Commits.
