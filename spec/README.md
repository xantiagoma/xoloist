# Spec

The Soloist protocol as language-neutral files, plus the one fake daemon every client tests against.
Source: [Soloist WebSocket API reference](https://developer.spotify.com/personal/documentation/soloist/reference/websocket-api).

| Path | What |
| --- | --- |
| `schema/soloist.schema.json` | JSON Schema 2020-12. `$defs/ServerMessage` and `$defs/ClientMessage` are the two unions. Server messages are tolerant (extra fields, unknown string values); client commands are strict. Known values of open strings are in `examples`. |
| `fixtures/server-messages.json` | Server messages every client must parse: `recorded` (Soloist 2.0.0, `soloist ctl trace`, anonymized) and `synthetic` (tolerance cases). |
| `conformance/cases.json` | Client behaviour cases, below. |
| `fake-daemon/` | The fake daemon (`main.ts`) and its default state. |
| `fake-soloist/soloist` | A fake `soloist` executable (Bun script) for process-management tests: `--version`, `setup-api-key`, `--pair`, data-dir lock, pid/ws files, SIGTERM, exit 10. Serves the WebSocket with the fake daemon. |
| `scripts/check.ts` | `task spec:check`: validates fixtures, cases and default state against the schema. |

## Observed behaviour

Checked against Soloist 2.0.0 (macOS arm64, 2026-12-12) by running every command and recording
the events. All 86 recorded events validated against the schema. The fake daemon mirrors this.

- **On connect**: `auth_state`, then `playback_state` when logged in. Before login only
  `get_auth_state` works; everything else answers `error` "command requires authentication".
- **Ordering**: control commands answer `command_result` first, then their events, except
  `set_volume`, whose `volume_changed` arrives *before* its `command_result`.
- **pause / play**: `playback_changed`, `position_sync` (speed 0 / 1), then a full
  `playback_state`.
- **seek / skip_next / skip_prev**: `playback_changed` `buffering`, `position_sync` (speed 0),
  `playback_state`, then `playing`, `position_sync` (speed 1), `playback_state`. Skips also send
  `queue_changed` first.
- **Switching to another device in the Spotify app** (2.0.0): `device_changed` `is_active: false`,
  then nothing else changes: no `playback_changed`, `position_sync` keeps `speed: 1`. Soloist
  reports the Connect session wherever it plays; `is_active` is the only "not playing here"
  signal. **Switching back**: `playback_changed` `idle` + `context_changed` + `queue_changed`
  (empty) + `playback_state` (`idle`, empty item), then `track_changed`, `buffering`,
  `playing` (both `playback_state`s still `is_active: false`), and ~430 ms later
  `device_changed` `is_active: true`. The login and the device in the picker stay.
- **activate** (2.0.0): while the session plays on another device → `command_result`, then
  `buffering` / `playing` (`playback_state`s still `is_active: false`) and `device_changed`
  `is_active: true` ~1 s later; playback continues here. While paused → `command_result`,
  `device_changed` `is_active: true` right away; stays paused.
- **Stopping the active Soloist** (SIGTERM/SIGKILL) leaves the session paused; a restarted
  Soloist reports it as `paused`, `is_active: false`.
- **available_actions** (2.0.0): `pause` while playing or `play` while paused, `seek`,
  `seek_forward` / `seek_backward` (`step_ms: 15000`), `skip_next`, `skip_prev`, `add_to_queue`.
  `shuffle` and `set_repeat` are never listed, although those commands work.
- **set_shuffle / set_repeat_***: `options_changed` and `position_sync`; shuffle also reshuffles
  `queue_changed`. Each repeat command produces its own `options_changed`, so `setRepeat` shows
  an intermediate state.
- **add_to_queue**: `queue_changed`; the new entry's `uid` starts with `q` and `source` is
  `queue`.
- **Broadcasts are frequent**: `position_sync` many times per second around changes;
  `playback_state` after every playback change. A `get_state` / `get_queue` answer can be
  preceded by a broadcast of the same type (harmless: same data).
- **Validation** (exact messages):

| Input | `error.message` |
| --- | --- |
| malformed JSON, `type` ≠ `command`, missing or mistyped fields | `invalid JSON or missing required fields` |
| unknown command | `unknown command: <name>` |
| `set_volume` outside 0–100 or missing | `set_volume requires an explicit volume in the 0-100 range` |
| `set_volume` fractional (e.g. 1.5) | accepted and truncated (clients may reject earlier) |
| `seek` negative or missing | `seek requires an explicit non-negative position_ms` |
| `get_queue` negative `limit` | `get_queue limit must be non-negative` |
| `add_to_queue` non-track URI | `add_to_queue requires a valid Spotify track URI` |

## Process behaviour

Soloist 2.0.0 (macOS arm64, 2026-12-12) as a process, plus what the
[docs](https://developer.spotify.com/personal/documentation/soloist/reference/command-line#exit-codes)
say. `fake-soloist/soloist` mirrors this.

- **Build expiry**: builds expire 90 days after their build date, which `--version` prints:
  `soloist 2.0.0.24 build 1797012125 (20261211) (g9ed23c064a) (macos/aarch64)` (version, build
  epoch seconds, build day, commit, platform). An expired build exits with **code 10** at startup.
  Whether a daemon that is already running stops at expiry is not documented (unverified). There is
  no "latest version" endpoint: the download URLs (`https://soloist-builds.spotifycdn.com/
  soloist_release_{osx_arm64,arm64,arm32,x86_64}.tar.gz`, `…windows_x86_64.zip`) always serve the
  current build. The terms say not to redistribute the binaries; link to Spotify's page.
- **Exit codes**: 0 success (also `--help`, `--version`, `--pair`, clean shutdown); 1 general
  failure (bad arguments, unwritable dirs, data directory in use, …); 10 expired.
  `soloist ctl`: 0 ok, 1 bad arguments, 2 connection failed, 3 server error.
- **Startup**: `soloist.pid`, `ws.addr`, `ws.port` appear in the data directory ~0.15 s after
  launch; a stored session logs in by itself.
- **Data directory lock**: a second instance on the same data directory exits **1** in ~50 ms
  with `Error: another session is running for data directory "<dir>".` / `Stop the running
  session before starting soloist again.`, and leaves the running daemon's files alone.
- **Shutdown**: SIGTERM → `shutting down`, `api: websocket server stopped`, exit **0** in ~200 ms;
  `soloist.pid`, `ws.addr` and `ws.port` are **removed**. Files left behind mean a crash (check the
  pid).
- **API key**: `soloist setup-api-key` reads it from stdin and stores it as
  `credentials/api_key` in the data directory (observed; path undocumented). `--api-key` /
  `$SOLOIST_API_KEY` override it for one run. After revoking/replacing a key in the dashboard,
  restart Soloist.
- **Pairing**: normally the daemon pairs when the user picks it in the Spotify app (same network)
  and stores the session. `--pair` waits for that, **replaces** the stored session and exits 0;
  it needs the data directory free (stop the daemon first). There is no logout command.
- **`--ws` bind failure**: Soloist starts without the WebSocket API and logs a warning (docs).

## Conformance cases

```jsonc
{
  "id": "set_volume_too_high",          // unique
  "op": "set_volume",                   // operation, see below
  "args": { "volume": 101 },            // snake_case, wire field names
  "scenario": { "logged_in": false },   // optional fake-daemon scenario (below)
  "broadcast": [ /* server events */ ], // optional: pushed to the client before `op`
  "requires": ["snapshot"],             // optional: skip unless the client has these features
  "offline": true,                      // optional: pure function, no daemon
  "timeout_ms": 100,                    // optional: client command timeout for this case
  "disconnect": true,                   // optional: daemon drops the connection once the command arrives
  "expect": {
    "ok": true,                         // exactly one of ok / result / error
    "result": { /* subset */ },
    "error": "invalid_argument",        // invalid_argument | server_error | timeout | connection
    "message": "…",                     // optional, server_error message
    "sent": [ /* exact client messages the daemon received, in order */ ]
  }
}
```

Ops: `connect` (result: the initial `auth_state`), `get_auth_state`, `get_state`, `get_queue`,
`play`, `pause`, `skip_next`, `skip_prev`, `seek`, `set_volume`, `set_shuffle`, `set_repeat`
(`mode`: off/context/track; sends two commands), `add_to_queue`, `activate`, `deactivate`,
`snapshot` (feature `snapshot`; result: the client's playback snapshot or `null`),
`estimate_position` (offline: `position`, `now`, `duration_ms?`).

`result` is a **subset match**: objects match on the expected keys only; arrays must have the same
length and match element-wise; other values must be equal. Each case connects a fresh client and,
unless `scenario.logged_in` is false, waits for the initial `playback_state` before running `op`.

## Fake daemon

```bash
bun spec/fake-daemon/main.ts --port 0   # prints {"port":N,"url":"ws://127.0.0.1:N"}
```

- **WebSocket**: `ws://127.0.0.1:N/` or `ws://127.0.0.1:N/s/<session>`. Each session has its own
  state, so parallel tests don't interfere. On connect it sends `auth_state`, then `playback_state`
  when logged in, like Soloist.
- **Behaviour**: answers queries; acks control commands with `command_result`, then applies them and
  broadcasts the resulting event (`volume_changed`, `playback_changed`, `options_changed`,
  `position_sync`, `queue_changed`). Invalid fields, unknown commands, malformed JSON and commands
  without login get `{ "type": "error" }`.
- **Control API** (HTTP, same port; `<s>` = `/s/<session>` or empty for the default session):

| Request | Effect |
| --- | --- |
| `PUT <s>/scenario` `{ logged_in?, silent?, reject?: {command: message}, playback_state?, queue? }` | resets the session's state and received log |
| `POST <s>/broadcast` *event* | sends the event to every client in the session |
| `GET <s>/received` | client messages received, in order |
| `POST <s>/disconnect` | closes every connection in the session |
| `GET /health` | `{ "ok": true }` |
