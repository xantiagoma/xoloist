# xoloist

Unofficial, personal-use clients for the local WebSocket API of Spotify Soloist (headless Spotify
Connect receiver). One repo: a language-neutral `spec/` plus one project per language in
`clients/<lang>/`. Only TypeScript exists today; Rust/Go/Zig (IoT) are the likely next ones.

## Layout

- `spec/` — JSON Schema (`schema/`), parse fixtures (`fixtures/`), conformance cases
  (`conformance/cases.json`) and THE fake daemon (`fake-daemon/main.ts`, Bun). Format and fake
  daemon control API: `spec/README.md`.
- `clients/<lang>/` — normal project per ecosystem with its own `mise.toml`, `Taskfile.yml` (`ci`
  task), README (registry page), CLAUDE.md, and LICENSE/NOTICE copies of the root ones.
- `clients/README.md` — the checklist for adding a language and the cross-language API shape.
- `docs/` — local-only background notes (gitignored): xtandard package conventions and the
  multi-language decision.

## Tasks (Task + mise)

- `task spec:check` — validate the spec files against the schema
- `task clients:check` — LICENSE/NOTICE copies identical, Taskfile/mise/README present
- `task clients:test` — `task ci` in every client
- `task ci` — all of the above
- `task fake-daemon` — run the fake daemon on :9090
- Don't run a bare `mise install` at the root expecting only these tools: the global mise config
  has unrelated tools. Use `mise install` inside this repo's directories.

## Rules

- Protocol knowledge lives in `spec/`. A behaviour every client must have gets a conformance case;
  new fake-daemon behaviour goes in `spec/fake-daemon`, never in a per-language mock.
- No brand in package/repo names; "Spotify"/"Soloist" only descriptively. Keep the Disclaimer
  section and NOTICE in every client. Never bundle or redistribute Soloist binaries.
- Language-specific conventions are in each client's CLAUDE.md
  (`clients/typescript/CLAUDE.md`).
- Conventional Commits with a client scope: `feat(typescript): …`, `fix(spec): …`.
- Releases are per client: tags `clients/<lang>/vX.Y.Z`, `.github/workflows/release-<lang>.yml`.
  TypeScript: `bun run release` in `clients/typescript` (details in its CLAUDE.md).
