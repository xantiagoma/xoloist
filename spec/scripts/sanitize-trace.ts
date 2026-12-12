/**
 * Turns a `soloist ctl trace` log into anonymized fixture candidates: one message per type and
 * variant, queues trimmed to 3 entries, and names, URIs, cover URLs, uids and the device name
 * replaced with fake values (structure untouched). ALWAYS run recordings through this before
 * committing them: a trace contains the listener's history.
 *
 *   bun spec/scripts/sanitize-trace.ts trace.log out.json
 */
const [input, output] = process.argv.slice(2) as [string, string];
const lines = (await Bun.file(input).text()).split("\n").filter(Boolean);
const events = lines.map((l) => JSON.parse(l.slice(l.indexOf(" ") + 1)));

const maps = new Map<string, Map<string, string>>();
const alias = (kind: string, value: string, make: (n: number) => string) => {
  let m = maps.get(kind);
  if (!m) maps.set(kind, (m = new Map()));
  if (!m.has(value)) m.set(value, make(m.size + 1));
  return m.get(value)!;
};
const id22 = (n: number, tag: string) => (tag + "0".repeat(22)).slice(0, 22 - String(n).length) + n;

function clean(o: any, key = ""): any {
  if (Array.isArray(o)) return o.map((x) => clean(x, key));
  if (o && typeof o === "object") {
    const out: any = {};
    for (const [k, v] of Object.entries(o)) out[k] = clean(v, k);
    if (out.identity?.name !== undefined) out.identity.name = alias("name", o.identity.name, (n) => `Name ${n}`);
    return out;
  }
  if (typeof o !== "string") return o;
  if (key === "uri" && o) {
    const m = /^spotify:([a-z]+):(.+)$/.exec(o);
    return m ? `spotify:${m[1]}:${alias("id", o, (n) => id22(n, m[1]!.slice(0, 2).toUpperCase() + "x"))}` : o;
  }
  if (key === "url") return alias("url", o, (n) => `https://i.scdn.co/image/example${n}`);
  if (key === "uid") return o.startsWith("spotify:") ? clean(o, "uri") : alias("uid", o, (n) => (o.startsWith("q") ? "q" : "") + `uid${n}`);
  if (key === "device_name") return "xoloist dev";
  return o;
}

// One per type, plus distinct variants; queues trimmed to 3 entries per side.
const seen = new Set<string>();
const picked: any[] = [];
for (const e of events) {
  const variant =
    e.type === "playback_state" ? `${e.status}|${e.item?.entity_type}|${e.is_active}` :
    e.type === "playback_changed" ? e.status :
    e.type === "auth_state" ? `${e.logged_in}|${e.is_active}` :
    e.type === "queue_changed" ? `${e.previous.length > 0}` :
    e.type === "options_changed" ? `${e.options.repeat}|${e.options.shuffle}` :
    e.type === "position_sync" ? `${e.position.speed}` :
    e.type === "context_changed" ? e.context?.entity_type : "";
  const k = `${e.type}:${variant}`;
  if (seen.has(k)) continue;
  seen.add(k);
  if (e.type === "queue_changed") { e.previous = e.previous.slice(0, 3); e.upcoming = e.upcoming.slice(0, 3); }
  picked.push(clean(e));
}
await Bun.write(output, JSON.stringify(picked, null, 2));
console.log(`${events.length} events → ${picked.length} fixtures`, [...seen].join(" "));
