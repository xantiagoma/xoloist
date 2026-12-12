# Spec

The Soloist protocol as language-neutral files, plus the one fake daemon every client tests against.
Source: [Soloist WebSocket API reference](https://developer.spotify.com/personal/documentation/soloist/reference/websocket-api).

| Path | What |
| --- | --- |
| `schema/soloist.schema.json` | JSON Schema 2020-12. `$defs/ServerMessage` and `$defs/ClientMessage` are the two unions. Server messages are tolerant (extra fields, unknown string values); client commands are strict. Known values of open strings are in `examples`. |
| `fixtures/server-messages.json` | Server messages every client must parse. **Synthetic** (from the docs); replace with recordings from a real daemon (`soloist ctl trace`) when possible. |
| `conformance/cases.json` | Client behaviour cases, below. |
| `fake-daemon/` | The fake daemon (`main.ts`) and its default state. |
| `scripts/check.ts` | `task spec:check`: validates fixtures, cases and default state against the schema. |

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
