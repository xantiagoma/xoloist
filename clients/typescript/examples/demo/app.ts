// Browser side of the demo: renders the server's state and sends actions over a WebSocket.
type State = {
  deviceName: string;
  connection: string;
  auth: { logged_in: boolean; is_active: boolean; device_name: string } | null;
  np: {
    uri: string;
    title?: string;
    artists: string[];
    album?: string;
    coverUrl?: string;
    durationMs?: number;
    positionMs: number;
    progress?: number;
    status: string;
    isPlaying: boolean;
    isActive: boolean;
    volume: number;
  } | null;
  options: { shuffle: boolean; repeat: string } | null;
  actions: string[];
  queue: { title: string; artists: string; source: string }[];
  daemon: {
    running: boolean;
    pid?: number;
    endpoint: string | null;
    stale: boolean;
    hasApiKey: boolean;
    dataDir: string;
  } | null;
  binary: string | null;
  version: { version: string; expiresAt: string; daysLeft: number; expired: boolean } | null;
  downloadUrl: string | null;
  busy: string | null;
  owned: { pid: number } | null;
  output: string[];
  log: { t: number; type: string; detail: string }[];
};

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const time = (ms = 0) =>
  `${Math.floor(ms / 60_000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

let state: State | undefined;
let ws: WebSocket;
let nextId = 1;
let draggingVolume = false;

function connect() {
  ws = new WebSocket(`ws://${location.host}/ws`);
  ws.onmessage = (message) => {
    const data = JSON.parse(message.data);
    if (data.type === "state") render((state = data));
    if (data.type === "result") {
      toast(
        data.ok
          ? `${data.action} ✓ ${data.ms} ms${data.detail ? ` — ${data.detail}` : ""}`
          : `${data.action} ✗ ${data.error}`,
        data.ok ? "ok" : "err",
      );
    }
  };
  ws.onclose = () => {
    $("badges").innerHTML = `<span class="badge err">demo server offline</span>`;
    setTimeout(connect, 1000);
  };
}

function act(action: string, value?: unknown) {
  ws.send(JSON.stringify({ id: nextId++, action, value }));
}

function toast(text: string, kind: "ok" | "err") {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = text;
  $("toasts").append(el);
  setTimeout(() => el.remove(), 4000);
}

function badge(text: string, kind = "") {
  return `<span class="badge ${kind}">${esc(text)}</span>`;
}

function render(s: State) {
  const np = s.np;
  const can = new Set(s.actions);

  $("badges").innerHTML = [
    badge(
      `connection: ${s.connection}`,
      s.connection === "open" ? "ok" : s.connection === "reconnecting" ? "warn" : "err",
    ),
    s.auth
      ? badge(s.auth.logged_in ? "logged in" : "not logged in", s.auth.logged_in ? "ok" : "warn")
      : "",
    s.auth
      ? badge(s.auth.is_active ? "active device" : "not active", s.auth.is_active ? "ok" : "warn")
      : "",
    s.version
      ? badge(`build expires in ${s.version.daysLeft} d`, s.version.daysLeft < 14 ? "warn" : "")
      : "",
  ].join("");

  // Soloist reports the Connect session even when another device plays it: only isActive says
  // the audio comes out of this machine.
  $("elsewhere").hidden = !np || np.isActive;
  $("elsewhere-text").textContent = np?.isPlaying
    ? "Playing on another device."
    : `"${s.deviceName}" is not the active device.`;
  $<HTMLImageElement>("cover").src = np?.coverUrl ?? "";
  $<HTMLImageElement>("cover").style.visibility = np?.coverUrl ? "visible" : "hidden";
  $("title").textContent =
    np?.title ??
    (s.auth && !s.auth.logged_in ? `Pick "${s.deviceName}" in the Spotify app` : "Nothing playing");
  $("artists").textContent = np?.artists.join(", ") ?? "";
  $("album").textContent = np?.album ?? "";
  $("status").textContent = np ? `${np.status}${np.isActive ? "" : " · elsewhere"}` : s.connection;
  $("pos").textContent = time(np?.positionMs);
  $("dur").textContent = time(np?.durationMs);
  $("fill").style.width = `${(np?.progress ?? 0) * 100}%`;
  $("toggle").textContent = np?.status === "playing" ? "⏸" : "▶";

  if (!draggingVolume && np) {
    $<HTMLInputElement>("volume").value = String(np.volume);
    $("volval").textContent = String(np.volume);
  }
  $("shuffle").classList.toggle("on", !!s.options?.shuffle);
  $("repeat").classList.toggle("on", !!s.options && s.options.repeat !== "off");
  $("repeat").textContent = `🔁 Repeat: ${s.options?.repeat ?? "off"}`;
  $("actions").textContent = s.actions.length ? `available_actions: ${s.actions.join(", ")}` : "";
  for (const [id, action] of [
    ["prev", "skip_prev"],
    ["next", "skip_next"],
  ] as const) {
    document.querySelector<HTMLButtonElement>(`[data-action="${id}"]`)!.disabled =
      !!np && !can.has(action);
  }

  $("queue").innerHTML = s.queue.length
    ? s.queue
        .map(
          (q) =>
            `<li><b>${esc(q.title)}</b> <span class="muted">${esc(q.artists)}</span> <span class="src">${esc(q.source)}</span></li>`,
        )
        .join("")
    : `<li class="muted">empty</li>`;

  const d = s.daemon;
  const v = s.version;
  const rows: [string, string][] = [
    [
      "Status",
      d
        ? d.running
          ? `running (pid ${d.pid})`
          : d.stale
            ? "not running (stale files)"
            : "not running"
        : "?",
    ],
    ["WebSocket", d?.endpoint ?? "—"],
    ["API key", d ? (d.hasApiKey ? "stored" : "missing") : "?"],
    ["Data dir", d?.dataDir ?? "—"],
    ["Executable", s.binary ?? "not found"],
    ["Version", v ? v.version : "—"],
    [
      "Expires",
      v
        ? `${new Date(v.expiresAt).toLocaleDateString()} (${v.expired ? "EXPIRED" : `${v.daysLeft} days`})`
        : "—",
    ],
    [
      "Download",
      s.downloadUrl
        ? `<a href="${esc(s.downloadUrl)}">${esc(s.downloadUrl.split("/").pop()!)}</a>`
        : "no build for this platform",
    ],
  ];
  $("daemon").innerHTML = rows
    .map(([k, val]) => `<dt>${k}</dt><dd>${k === "Download" ? val : esc(val)}</dd>`)
    .join("");
  $<HTMLButtonElement>("start").disabled = !!d?.running || !s.binary || !!s.busy;
  $<HTMLButtonElement>("stop").disabled = !d?.running || !!s.busy;
  $("busy").hidden = !s.busy;
  $("busy").textContent = s.busy ? `⏳ ${s.busy}…` : "";

  $("owned").textContent = s.owned
    ? `started by this demo (pid ${s.owned.pid})`
    : "not started by this demo";
  const out = $("output");
  const atBottom = out.scrollTop + out.clientHeight >= out.scrollHeight - 4;
  out.textContent = s.output.join("\n") || "—";
  if (atBottom) out.scrollTop = out.scrollHeight;

  const showSync = $<HTMLInputElement>("showsync").checked;
  $("log").innerHTML = s.log
    .filter((e) => showSync || e.type !== "position_sync")
    .slice(-30)
    .reverse()
    .map(
      (e) =>
        `<li><time>${new Date(e.t).toLocaleTimeString()}</time> <b>${e.type}</b> <span class="muted">${esc(e.detail)}</span></li>`,
    )
    .join("");
}

document.addEventListener("click", (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-action]");
  if (!button) return;
  if (button.dataset.confirm && !confirm(button.dataset.confirm)) return;
  act(
    button.dataset.action!,
    button.dataset.value !== undefined ? Number(button.dataset.value) : undefined,
  );
});

$("bar").addEventListener("click", (event) => {
  const duration = state?.np?.durationMs;
  if (!duration) return;
  const rect = $("bar").getBoundingClientRect();
  act("seek", ((event.clientX - rect.left) / rect.width) * duration);
});

const volume = $<HTMLInputElement>("volume");
volume.addEventListener("input", () => {
  draggingVolume = true;
  $("volval").textContent = volume.value;
});
volume.addEventListener("change", () => {
  draggingVolume = false;
  act("volume", Number(volume.value));
});

$("shuffle").addEventListener("click", () => act("shuffle", !state?.options?.shuffle));
$("repeat").addEventListener("click", () => {
  const order = ["off", "context", "track"];
  act("repeat", order[(order.indexOf(state?.options?.repeat ?? "off") + 1) % order.length]);
});
$("showsync").addEventListener("change", () => state && render(state));

$<HTMLFormElement>("playuri").addEventListener("submit", (event) => {
  event.preventDefault();
  const input = (event.target as HTMLFormElement).elements.namedItem("uri") as HTMLInputElement;
  if (input.value.trim()) act("play", input.value.trim());
});
$<HTMLFormElement>("apikey").addEventListener("submit", (event) => {
  event.preventDefault();
  const input = (event.target as HTMLFormElement).elements.namedItem("key") as HTMLInputElement;
  if (!input.value.trim() || !confirm("Save this API key? Soloist restarts if it is running."))
    return;
  act("apiKey", input.value.trim());
  input.value = "";
});

connect();
