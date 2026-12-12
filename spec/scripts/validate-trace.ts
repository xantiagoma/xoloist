/**
 * Validates a `soloist ctl trace` log (`<epoch_ms> <json>` per line) against the schema and
 * summarizes the event types, open-string values and keys seen.
 *
 *   bun spec/scripts/validate-trace.ts trace.log
 */
import Ajv2020 from "ajv/dist/2020.js";
import schema from "../schema/soloist.schema.json" with { type: "json" };
const ajv = new Ajv2020({ allErrors: true, strict: false });
ajv.addSchema(schema, "s");
const v = ajv.getSchema("s#/$defs/ServerMessage")!;
const lines = (await Bun.file(process.argv[2]!).text()).split("\n").filter(Boolean);
const counts: Record<string, number> = {};
const keys: Record<string, Set<string>> = {};
let bad = 0;
const walk = (o: any, p: string, t: string) => { if (o && typeof o === "object" && !Array.isArray(o)) for (const k of Object.keys(o)) { (keys[t] ??= new Set()).add(p + k); walk(o[k], p + k + ".", t); } else if (Array.isArray(o) && o[0]) walk(o[0], p + "[]." , t); };
const values: Record<string, Set<string>> = { entity_type: new Set(), status: new Set(), size: new Set(), source: new Set(), repeat: new Set(), actions: new Set(), ratings: new Set(), modes: new Set() };
const collect = (o: any) => { if (!o || typeof o !== "object") return; for (const [k, x] of Object.entries(o)) { if (k in values && typeof x === "string") values[k]!.add(x); if (k === "available_actions") Object.keys(x as object).forEach((a) => values.actions!.add(a + JSON.stringify((x as any)[a]))); if (k === "content_ratings") (x as string[]).forEach((r) => values.ratings!.add(r)); if (k === "modes") values.modes!.add(JSON.stringify(x)); collect(x); } };
for (const line of lines) {
  const json = line.slice(line.indexOf(" ") + 1);
  const e = JSON.parse(json);
  counts[e.type] = (counts[e.type] ?? 0) + 1;
  walk(e, "", e.type); collect(e);
  if (!v(e)) { bad++; if (bad < 5) console.log("INVALID", e.type, ajv.errorsText(v.errors).slice(0, 300)); }
}
console.log("events:", lines.length, "invalid:", bad, counts);
process.exitCode = bad ? 1 : 0;
for (const [k, s] of Object.entries(values)) console.log(k, [...s].join(" | ").slice(0, 400));
console.log("playback_state keys:", [...(keys.playback_state ?? [])].filter((k) => !k.includes("decorations")).join(", "));
console.log("decoration keys:", [...new Set([...(keys.playback_state ?? []), ...(keys.queue_changed ?? [])].filter((k) => k.includes("decorations")).map((k) => k.replace(/^.*?decorations/, "decorations")))].join(", "));
