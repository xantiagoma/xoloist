/**
 * Validates the spec's own files: every fixture and conformance message against the JSON Schema,
 * the conformance case shape, and the fake daemon's default state.
 *
 *   bun spec/scripts/check.ts
 */
import Ajv2020 from "ajv/dist/2020.js";
import schema from "../schema/soloist.schema.json" with { type: "json" };
import fixtures from "../fixtures/server-messages.json" with { type: "json" };
import conformance from "../conformance/cases.json" with { type: "json" };
import defaults from "../fake-daemon/default-state.json" with { type: "json" };

const ajv = new Ajv2020({ allErrors: true, strict: false });
ajv.addSchema(schema, "soloist");
const server = ajv.getSchema("soloist#/$defs/ServerMessage")!;
const client = ajv.getSchema("soloist#/$defs/ClientMessage")!;

const errors: string[] = [];
const check = (validate: typeof server, value: unknown, where: string) => {
  if (!validate(value)) errors.push(`${where}: ${ajv.errorsText(validate.errors)}\n  ${JSON.stringify(value)}`);
};

const fixtureMessages = [...fixtures.recorded, ...fixtures.synthetic];
fixtureMessages.forEach((m, i) => check(server, m, `fixtures/server-messages.json #${i}`));
check(server, defaults.auth_state, "fake-daemon/default-state.json auth_state");
check(server, defaults.playback_state, "fake-daemon/default-state.json playback_state");
check(server, { type: "queue_changed", ...defaults.queue }, "fake-daemon/default-state.json queue");

const OPS = new Set([
  "connect", "get_auth_state", "get_state", "get_queue", "play", "pause", "skip_next", "skip_prev", "seek",
  "set_volume", "set_shuffle", "set_repeat", "add_to_queue", "activate", "deactivate", "snapshot", "estimate_position",
]);
const OUTCOMES = new Set(["invalid_argument", "server_error", "timeout", "connection"]);
const ids = new Set<string>();

for (const c of conformance.cases as any[]) {
  const where = `conformance/cases.json ${c.id}`;
  if (ids.has(c.id)) errors.push(`${where}: duplicate id`);
  ids.add(c.id);
  if (!OPS.has(c.op)) errors.push(`${where}: unknown op ${c.op}`);
  const e = c.expect ?? {};
  const outcomes = ["ok", "result", "error"].filter((k) => k in e);
  if (outcomes.length !== 1) errors.push(`${where}: expect needs exactly one of ok / result / error`);
  if (e.error && !OUTCOMES.has(e.error)) errors.push(`${where}: unknown error kind ${e.error}`);
  if (!c.offline && !Array.isArray(e.sent)) errors.push(`${where}: expect.sent is required for online cases`);
  (e.sent ?? []).forEach((m: unknown, i: number) => check(client, m, `${where} sent #${i}`));
  (c.broadcast ?? []).forEach((m: unknown, i: number) => check(server, m, `${where} broadcast #${i}`));
}

if (errors.length) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log(`spec OK: ${fixtures.recorded.length} recorded + ${fixtures.synthetic.length} synthetic fixtures, ${conformance.cases.length} conformance cases`);
