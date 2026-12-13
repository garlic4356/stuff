"use strict";

/* --------------------------------------------------------------------------
 * Four-page frontend served by airsoft-ops (default) or any static host:
 *   /      (index.html, data-page="home")  — MAIN page: Carte → Calendrier →
 *                                            Tableaux (Leaflet loads here)
 *   /agent (agent.html, data-page="agent") — historique + activité de l'agent
 *   /chat  (chat.html, data-page="chat")   — discussion avec l'agent (chat
 *                                            runs only through the
 *                                            same-origin API: POSTs never
 *                                            carry CORS; assistant transcript
 *                                            records may carry an `activity`
 *                                            array → a collapsed tool-activity
 *                                            block inside their bubble)
 *   /a-propos (a-propos.html, data-page="a-propos") — légende + sources:
 *                                            the shared notes/sources moved
 *                                            out of the footers; renderSources
 *                                            fills #sources-list HERE only
 * The old /associations page is gone: the server 301-redirects it to /.
 * Routing knobs come from web/config.js (window.AIRSOFT_SITE, loaded before
 * this script): dataUrl points at the data JSON ("/api/data" on the server,
 * "./data.json" on a static host), apiBase prefixes every other API call
 * ("" = same-origin; a static deploy points it at the VPS). The home page
 * needs only the data file — status is fetched for the pill and fails
 * silently. No framework, no build. All displayed values come from the data:
 * display only, never modified in language or meaning.
 * ------------------------------------------------------------------------ */

/* ------------------------------ Site configuration ------------------------------ */

/** Runtime routing knobs (web/config.js). Defaults (or absent/invalid config)
 *  reproduce the same-origin behavior served by the Rust server. */
const SITE = window.AIRSOFT_SITE || {};
/** Where the data JSON lives — fetched with cache:"no-cache" so a fresh
 *  publish shows up without a hard reload. */
const DATA_URL = (typeof SITE.dataUrl === "string" && SITE.dataUrl) || "/api/data";
/** Base URL of the VPS API for every non-data call; "" = same-origin. */
const API_BASE = (typeof SITE.apiBase === "string" ? SITE.apiBase : "").replace(/\/+$/, "");
const apiUrl = (p) => API_BASE + p;          // API endpoint under apiBase
const REMOTE_MODE = API_BASE.length > 0;     // static site, API on another origin
const STATIC_DATA = DATA_URL !== "/api/data"; // data is a published file, not the server API

const STATUS_ORDER = { actif: 0, a_verifier: 1, ferme: 2 };
const STATUS_LABEL = { actif: "Actif", a_verifier: "À vérifier", ferme: "Fermé" };
const STATUS_COLOR = { actif: "#4e9a4e", a_verifier: "#d29422", ferme: "#c14a3a" };

/** "Soon" window, in days from today (inclusive) — shared by the timeline cards,
 *  the "Prochaines parties" column and the pulsing map markers. */
const SOON_DAYS = 14;

/** Timeline-filter anchors (map geometry, a legitimate hard-code): each entry's
 *  pinned coords are measured against these. Keys match the data-zone attributes. */
const ANCHORS = {
  rennes: { lat: 48.1173, lon: -1.6778, label: "Rennes" },
  caen: { lat: 49.1829, lon: -0.3707, label: "Caen" },
  nanterre: { lat: 48.8919, lon: 2.2060, label: "Nanterre" },
};

/** Canonical region list — order matches the data root keys
 *  (data.json root order rennes → caen → nanterre). Every loop over the
 *  entry buckets uses this array instead of a duplicated literal. */
const REGIONS = ["rennes", "caen", "nanterre"];
/** French display labels per region id. */
const REGION_LABELS = { rennes: "Rennes", caen: "Caen", nanterre: "Nanterre" };

/** Default max distance (km) for the timeline zone filter. */
const DEFAULT_MAX_KM = 150;

/** History entries requested from GET /api/history. */
const HISTORY_LIMIT = 30;

/** Polling while the update agent runs. */
const AGENT_POLL_MS = 5000;
const AGENT_POLL_MAX_MS = 15 * 60 * 1000;

/** Live agent-activity block (GET /api/agent/workflow + SSE stream). */
const WORKFLOW_PATH = "/api/agent/workflow";
const WORKFLOW_STREAM_PATH = "/api/agent/workflow/stream";
const WORKFLOW_POLL_MS = 2000;                 // fallback polling cadence
const WORKFLOW_POLL_MAX_MS = 50 * 60 * 1000;   // bound mirrors the server run-timeout (45 m default + margin)
const WORKFLOW_ERR_LIMIT = 2;                  // consecutive SSE errors → polling fallback
const WORKFLOW_COLLAPSE_MS = 4000;             // finished live view → collapsed details
const WORKFLOW_PREVIEW_MAX = 160;              // toolResult preview inline vs expandable

/* Écran de l'agent (agent page): live viewport screenshot the server captures
 * after every browser tool command. Same stream shape as the workflow (named
 * snapshot frame, then one unnamed frame per capture) and the same SSE +
 * poll-fallback machinery — it reuses the workflow constants above. The
 * backend serves these endpoints SAME-ORIGIN ONLY (deliberately not
 * CORS-readable): a static deploy degrades to a French note instead. */
const SCREEN_PATH = "/api/agent/browser/screen";
const SCREEN_STREAM_PATH = SCREEN_PATH + "/stream";

/* Prise en main (operator takeover): POST /api/agent/browser/input carries
 * one input to the agent's browser (kind goto|click|drag|type|key|reload).
 * Same same-origin-only posture as the screen channels above (no CORS, no auth
 * token client-side) and REMOTE_MODE-hidden like every UI POST. Frame clicks
 * map onto the frame's NATURAL pixel space, which the server guarantees to
 * be the page viewport 1:1 (content-area mapping). */
const SCREEN_INPUT_PATH = "/api/agent/browser/input";

/* Interactive chat with the agent (chat page): the conversation transcript is
 * GET /api/agent/chat, POST starts a chat run through the shared single-run
 * guard (409 while a run is active) and POST /clear wipes it idempotently.
 * POSTs never work on a static deploy (no auth token, no CORS) → the whole
 * section stays hidden there (REMOTE_MODE). The waiting watch reuses the
 * workflow SSE + poll-fallback constants above. */
const CHAT_PATH = "/api/agent/chat";
const CHAT_CLEAR_PATH = "/api/agent/chat/clear";
/** Operator stop of the watched run (POST — same-origin page only). */
const AGENT_STOP_PATH = "/api/agent/stop";
const CHAT_ACTIVITY_MAX = 120;                 // argsPreview chars kept in an activity line
const CHAT_REWATCH_LIMIT = 3;                  // finish→rewatch cycles before stopping (hot-loop guard)

/* Chat usage & cost display (chat page): GET /api/agent/chat carries a
 * constant "usage" totals object (plus an optional "usage" on each assistant
 * record) — in-memory server-side data, lost on restart, reset by a chat
 * clear. costSource values are pinned upstream (see AGENTS.md): the tooltip
 * names where the USD figure comes from (server-reported, rig catalog list
 * price, operator rates, or none → tokens-only display). */
const USAGE_SOURCE_TITLES = {
  provider: "coût signalé par le fournisseur",
  catalog: "prix catalogue standard (estimation)",
  operator: "estimation opérateur (--price-in/--price-out)",
  mixed: "coûts mêlés — plusieurs sources au fil de la session",
};
const USAGE_SOURCE_TITLE_NONE = "coût inconnu (compteurs tokens seulement)";

/* Weekday schedule editor (agent page): POST /api/agent/schedule is a partial
 * update ({disabled?, days?, time?} — absent keys keep the server values), 200
 * → {ok, schedule, nextRunAt}, 400 (0 day while enabled / bad time), 401, 503.
 * No 409: saving during a running agent is safe by contract. Like the update
 * trigger, the editor POSTs same-origin only (REMOTE_MODE hides it — no auth
 * token ships with the static site). */
const SCHEDULE_PATH = "/api/agent/schedule";

/* Connexions (agent credentials, agent page): GET /api/agent/credentials lists
 * the stored connections {name, hasLogin, hasPassword, hasTotp} — names +
 * field presence only, never values. POST upserts ONE credential (a key ABSENT
 * from the body keeps the stored value) and POST /delete removes one
 * (idempotent); both work with or without a configured agent. Like every UI
 * POST they are same-origin only (no auth token ships with the site) and carry
 * no Authorization header. */
const CREDENTIALS_PATH = "/api/agent/credentials";
const CREDENTIALS_DELETE_PATH = CREDENTIALS_PATH + "/delete";

/* Mémoire de l'agent (notes, agent page): list/edit/forget the agent's
 * self-memory research notes. GET lists the active notes (+ retiredCount),
 * POST upserts ONE note through the same remember semantics the agent tools
 * use (editing an existing note = the same scope/key pair, a new text — the
 * old one is superseded into the note's history) and POST /delete forgets
 * one (idempotent; the note is archived in the store, not destroyed). Both
 * work with or without a configured agent; same-origin only like every UI
 * POST (no auth token ships with the site). */
const NOTES_PATH = "/api/agent/notes";
const NOTES_DELETE_PATH = NOTES_PATH + "/delete";

/* Navigateur de l'agent (browser profile reset, agent page): shows the
 * resolved profile path from /api/status (agent.browserProfile — null =
 * transient "off" profile) and POST /api/agent/browser/clear wipes it
 * (closes the browser, deletes the profile dir; stored connexions are
 * kept). Same-origin only like every UI POST (no auth token ships with
 * the static site); the server answers 409 while a run is active. */
const BROWSER_CLEAR_PATH = "/api/agent/browser/clear";

/* « Ma prochaine partie » (nextgame tracker, home card + agent schedule
 * editor): ONE upcoming game the owner picked; a daily agent fetch reads
 * its source page and records inscription (registered/capacity) and
 * cancellation snapshots. GET
 * /api/nextgame serves {selection, snapshot, snapshots[], fetch} and works
 * regardless of the agent state; POST /api/nextgame selects a game (body
 * {region, entryId, eventDate, sourceUrl?} — an explicit "sourceUrl": null
 * clears the stored URL, an absent key keeps it), POST /api/nextgame/clear
 * wipes the tracker whole (idempotent) and POST
 * /api/agent/nextgame/schedule edits the daily fetch time (partial update
 * {disabled?, time?}; 503 when the agent is unconfigured, never 409).
 * Same-origin only — the fragment is merged WITHOUT the CORS layer (like
 * the browser-screen routes) and the POSTs sit under the auth umbrella →
 * REMOTE_MODE keeps every piece hidden. */
const NEXTGAME_PATH = "/api/nextgame";
const NEXTGAME_CLEAR_PATH = NEXTGAME_PATH + "/clear";
const NEXTGAME_SCHEDULE_PATH = "/api/agent/nextgame/schedule";

/** POST /api/agent/update — the « Lancer la mise à jour » trigger. */
const AGENT_UPDATE_PATH = "/api/agent/update";

/* ------------------------------ Shared POST plumbing ------------------------------ */

/* The operator POSTs (schedule, connexions, notes, nextgame, chat, stop,
 * browser reset, update trigger) share one request shape — JSON.stringify →
 * res.ok branch → per-status French line → network-failure catch — and two
 * pieces of vocabulary written once here: the auth-denied sentence and the
 * network-failure prefix. postJson() normalizes the request, and
 * describeStatus() turns each failed answer into the handler's French line;
 * the handlers keep only their success-path specifics. */

/** Tail of the shared auth-denied sentence (« Accès refusé — <action> … »). */
const AUTH_TOKEN_TAIL = "exige le jeton d'authentification du serveur";

/** « Accès refusé — <action> + the shared token tail + "."" — `action`
 *  carries the per-handler part of the sentence. */
function authDeniedMsg(action) {
  return `Accès refusé — ${action} ${AUTH_TOKEN_TAIL}.`;
}

/** Prefix of every POST network-failure line (written once). */
const SERVER_UNREACHABLE_PREFIX = "Serveur injoignable";

/** The shared network-failure line: prefix, then the detail — « Serveur
 *  injoignable — planification non enregistrée. »-shaped. `sep` only
 *  exists for the takeover's legacy parenthetical form. */
function serverUnreachableMsg(detail, { sep = " — " } = {}) {
  return `${SERVER_UNREACHABLE_PREFIX}${sep}${detail}.`;
}

/** Shared 503 wording of the agent-side POSTs while the agent is unconfigured. */
const AGENT_UNAVAILABLE_MSG = "Agent indisponible pour le moment.";

/**
 * One POST api call (same-origin, no Authorization header): JSON body when a
 * payload is given, plain POST otherwise. Body parsed once (null when the
 * answer carries no/malformed JSON); network failures normalize to
 * { ok:false, status:0, body:null, networkError:true } — never throws.
 */
async function postJson(path, payload) {
  const init = { method: "POST" };
  if (payload !== undefined) {
    init.headers = { "Content-Type": "application/json" };
    init.body = JSON.stringify(payload);
  }
  let res;
  try {
    res = await fetch(apiUrl(path), init);
  } catch {
    return { ok: false, status: 0, body: null, networkError: true };
  }
  let body = null;
  try { body = await res.json(); } catch { /* empty / non-JSON body */ }
  return { ok: res.ok, status: res.status, body, networkError: false };
}

/**
 * French line of one FAILED postJson() answer, from the shared per-status
 * vocabulary: `auth` names the action for the shared 401 sentence (or
 * `unauthorized` overrides it wholesale), `refused` pins the handler's own
 * fixed 400 line, `passthrough` ({statuses = [400], fallback}) surfaces the
 * server's body.error with the local fallback as last resort, `busy` /
 * `unavailable` carry the handler's 409/503 lines, and everything else —
 * including the statuses the handler branches on today only via its generic
 * case — reaches fail(status). fail is required.
 */
function describeStatus(res, spec) {
  if (res.networkError) return spec.network ?? spec.fail(0);
  const s = res.status;
  if (s === 401) {
    return spec.unauthorized ?? (spec.auth ? authDeniedMsg(spec.auth) : spec.fail(s));
  }
  if (spec.busy != null && s === 409) return spec.busy;
  if (spec.unavailable != null && s === 503) return spec.unavailable;
  if (spec.passthrough && (spec.passthrough.statuses === "any" || (spec.passthrough.statuses ?? [400]).includes(s))) {
    const detail = res.body && typeof res.body.error === "string" && res.body.error !== "" ? res.body.error : null;
    if (detail !== null) return detail;
    const fb = spec.passthrough.fallback;
    return typeof fb === "function" ? fb(s) : fb;
  }
  if (spec.refused != null && s === 400) return spec.refused;
  return spec.fail(s);
}

/** Current page, from the server-served <body data-page> (home|agent|chat|a-propos) —
 *  drives the init dispatcher: home carries map + calendar + tables, agent
 *  carries history, workflow and the update trigger, chat carries the
 *  discussion with the agent, a-propos carries no page-specific bindings
 *  (shared header/nav + the data-driven freshness span and sources list). */
const PAGE = document.body.dataset.page;

const state = {
  // Zone filter (calendar chips + max km): drives the timeline AND the unified
  // table; empty = no filter, all shown
  zones: new Set(),
  maxKm: DEFAULT_MAX_KM,
  data: { meta: {}, rennes: [], caen: [], nanterre: [] },
  sort: { key: null, dir: 1 }, // single table → one sort state
  depFilter: "",               // table-local department filter
  search: "",                  // table-local search input
  // « Ma prochaine partie » tracker payload (GET /api/nextgame — null until
  // the first same-origin success; the calendar marker + card render from it)
  nextGame: null,
};

/** Status-driven page state, all of it derived from /api/status answers and
 *  the section-reveal flows of the agent page:
 *  - statusUI.agentConfigured — known from the latest /api/status answer; drives the
 *    history-section visibility when the history list itself is empty (the
 *    section hosts the "Lancer la mise à jour" button, which must stay
 *    reachable).
 *  - statusUI.lastAgentStatus — last successfully fetched /api/status payload (null
 *    until the first success); re-evaluates the run button when a later
 *    /api/status fetch fails, so the button state always derives from known
 *    server truth instead of being stuck on « Exécution en cours… ».
 *  - statusUI.historyShown — true once real history entries are on screen.
 *  - statusUI.credentialsShown / statusUI.notesShown — true once the connexions editor
 *    (initCredentials) / the notes editor (initNotes) is revealed on the
 *    agent page; their GETs answer regardless of the agent state, so
 *    #historique must keep hosting them even with an empty history and an
 *    unconfigured agent.
 *  - statusUI.apiUnavailable — the load-time degradation flag of
 *    markApiUnavailable()/clearApiUnavailable(). */
const statusUI = {
  agentConfigured: false,
  lastAgentStatus: null,
  historyShown: false,
  credentialsShown: false,
  notesShown: false,
  apiUnavailable: false,
};

const today = (() => {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
})();

/* ------------------------------ Utilities ------------------------------ */

/**
 * Sets one inline status line's text — the shared primitive behind every
 * panel message (the DOM id carries the grep-ability the former per-panel
 * helpers had).
 */
function showMsg(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

/** Number → two-digit string ("05") — shared by the local time/date format helpers. */
const p2 = (n) => String(n).padStart(2, "0");

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** ISO date "YYYY-MM-DD" → local midnight Date (avoids the UTC-shift of the default parser). */
function parseIso(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d);
}

function daysFromToday(iso) {
  return Math.round((parseIso(iso) - today) / 86400000);
}

/** French locale string: "samedi 24 octobre" ("2026" appended if year ≠ current year). */
function formatDate(iso, { long = true } = {}) {
  const d = parseIso(iso);
  let s = d.toLocaleDateString("fr-FR", {
    weekday: long ? "long" : undefined,
    day: "numeric",
    month: "long",
    year: d.getFullYear() !== today.getFullYear() ? "numeric" : undefined,
  });
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Compact French date "sam. 24 oct." — same lowercase style as the fr-FR
 *  locale ("2026" appended if year ≠ current year, mirroring formatDate's
 *  rule); the game-detail dialog title's date stamp. */
function formatShortDate(iso) {
  const d = parseIso(iso);
  return d.toLocaleDateString("fr-FR", {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: d.getFullYear() !== today.getFullYear() ? "numeric" : undefined,
  });
}

/** Compact numeric date "dd/mm[/yyyy]" (year shown only when ≠ current year) —
 *  the short date the « Prochaines parties » cell and its detail modal share. */
function shortDate(iso) {
  return iso.slice(8, 10) + "/" + iso.slice(5, 7) +
    (iso.slice(0, 4) !== String(today.getFullYear()) ? "/" + iso.slice(0, 4) : "");
}

/** French relative labels: "aujourd'hui", "demain", "dans 4 jours", "hier", "il y a 3 jours" */
function relativeDate(iso) {
  const n = daysFromToday(iso);
  if (n === 0) return "aujourd'hui";
  if (n === 1) return "demain";
  if (n === -1) return "hier";
  if (n > 1) return `dans ${n} jours`;
  return `il y a ${-n} jours`;
}

/** French relative time, hour precision below 24 h then days: "il y a 5 h" /
 *  "dans 3 h" / "il y a 2 j" / "dans 1 j". sign > 0 → future, sign < 0 → past.
 *  Used by the agent status pill for lastRunAt / nextRunAt. */
function relativeTimestamp(deltaMs, sign) {
  const ms = Math.abs(deltaMs) * (sign < 0 ? -1 : 1);
  const absHours = Math.abs(ms) / 3600000;
  const future = ms > 0;
  if (absHours < 1) return "à l'instant";
  if (absHours < 24) {
    const h = Math.round(absHours);
    return future ? `dans ${h} h` : `il y a ${h} h`;
  }
  const j = Math.max(1, Math.round(absHours / 24));
  return future ? `dans ${j} j` : `il y a ${j} j`;
}

/** Safe timestamp → ms since epoch, or null when absent/invalid (pill guards). */
function timestampMs(iso) {
  const t = new Date(iso ?? "").getTime();
  return Number.isNaN(t) ? null : t;
}

/** "le 12/10/2026 à 14:05" for history entries — rendered in the monospace date column. */
function formatTimestamp(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const date = `${p2(d.getDate())}/${p2(d.getMonth() + 1)}/${d.getFullYear()}`;
  return `le ${date} à ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

/** Monday (local midnight) of the week containing the given date. */
function weekStart(date) {
  const d = new Date(date);
  const shift = (d.getDay() + 6) % 7; // Monday = 0
  d.setDate(d.getDate() - shift);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function isPast(iso) {
  return daysFromToday(iso) < 0;
}

/** Great-circle distance in km (Haversine, mean Earth radius). */
function distKm(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/* ------------------------- Terrain fields (multi-sites) ------------------------- */

/* An entry may carry an optional `terrains` list — one field per playable
 * site: { nom, coords?, milieu?, rating?, note? } (coords null = not
 * geolocated). Events may name one of them through their `terrain`
 * reference. The helpers below normalize that shape; the flat `coords` and
 * `terrain` fields keep their meaning for entries without the list. */

/** Strict {lat, lon} validation for rendering: both present, finite numbers,
 *  inside the geographic bounds. Server-side validation guarantees this —
 *  it is a rendering-time guard against malformed payloads. */
function validCoords(c) {
  if (!c || typeof c !== "object") return null;
  const { lat, lon } = c;
  if (
    typeof lat !== "number" || !Number.isFinite(lat) || lat < -90 || lat > 90 ||
    typeof lon !== "number" || !Number.isFinite(lon) || lon < -180 || lon > 180
  ) return null;
  return { lat, lon };
}

/** Normalized location points of an entry: one per `terrains` item when the
 *  list is present (items WITHOUT coords stay in the list, flagged by their
 *  null coords, so the map and the cells can skip them), otherwise a single
 *  synthetic point built from the flat `coords` (no field identity). */
function markerPointsOf(entry) {
  const list = Array.isArray(entry?.terrains) ? entry.terrains : null;
  if (list && list.length > 0) {
    return list.map((t) => ({
      nom: typeof t?.nom === "string" && t.nom.trim() !== "" ? t.nom.trim() : null,
      coords: validCoords(t?.coords),
      milieu: typeof t?.milieu === "string" ? t.milieu : null,
      rating: Number.isInteger(t?.rating) && t.rating >= 1 && t.rating <= 5 ? t.rating : null,
      note: typeof t?.note === "string" && t.note.trim() !== "" ? t.note.trim() : null,
    }));
  }
  return [{ nom: null, coords: validCoords(entry?.coords), milieu: null, rating: null, note: null }];
}

/** The entry's primary location: the first coords-bearing point, or the flat
 *  `coords` as last resort. The deep link and every zone/distance/weather
 *  computation resolve the entry through it. */
function primaryCoordsOf(entry) {
  return markerPointsOf(entry).find((p) => p.coords)?.coords ?? validCoords(entry?.coords);
}

/** Location point hosting an event: an event `terrain` reference matching a
 *  field name (trimmed, case-insensitive) wins, else the first
 *  coords-bearing point, else the synthetic flat point. null when nothing
 *  is geolocatable. */
function resolveField(entry, ev) {
  const points = markerPointsOf(entry);
  // The name match decides the FIELD on its own: a named field without
  // coords is not geolocatable → null (no silent neighbour fallback)
  const name = typeof ev?.terrain === "string" ? ev.terrain.trim().toLowerCase() : "";
  if (name) {
    const match = points.find((p) => p.nom !== null && p.nom.toLowerCase() === name);
    if (match) return match.coords ? match : null;
  }
  return points.find((p) => p.coords) || null;
}

/** Presentation map of the milieu tokens (emoji + French label; an unknown
 *  token renders no pill anywhere). */
const MILIEU_META = {
  cqb: { label: "CQB", emoji: "🏢" },
  foret: { label: "Forêt", emoji: "🌲" },
  mixte: { label: "Mixte", emoji: "🌲🏢" },
};

/** Milieu pill of one field — nothing for an unknown or absent token. */
function milieuPillHtml(milieu) {
  const meta = typeof milieu === "string" ? MILIEU_META[milieu] : null;
  if (!meta) return "";
  return `<span class="t-milieu">${meta.emoji} ${escapeHtml(meta.label)}</span>`;
}

/** Personal rating of one field — filled/hollow stars with the « Note
 *  personnelle » tooltip; nothing when unrated. */
function starsHtml(rating) {
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) return "";
  let spans = "";
  for (let i = 1; i <= 5; i++) {
    spans += `<span class="star${i <= rating ? " on" : ""}">${i <= rating ? "★" : "☆"}</span>`;
  }
  return `<span class="t-stars" title="Note personnelle">${spans}</span>`;
}

/** Personal note of one field as a muted block span; `clamp` adds the
 *  single-line ellipsis of the table cell (the full text then rides the
 *  title tooltip). Nothing when the note is absent. */
function terrainNoteHtml(note, clamp = false) {
  if (!note) return "";
  const title = clamp ? note : "Note personnelle";
  return `<span class="t-note${clamp ? " clamp" : ""}" title="${escapeHtml(title)}">${escapeHtml(note)}</span>`;
}

/** Inline pill + stars fragment of one field (field lines of map popups,
 *  facts Terrain value); "" when the field carries neither. */
function terrainStarsMeta(point) {
  const pill = milieuPillHtml(point?.milieu);
  const stars = starsHtml(point?.rating);
  return pill || stars ? `<span class="t-meta">${pill}${stars}</span>` : "";
}

/** True when an entry is inside the selected anchor zones (distance filter).
 *  No zone selected → keep everything. An entry without coords can't be
 *  measured → hide it as soon as any zone is active. */
function entryWithinZones(entry) {
  if (state.zones.size === 0) return true;
  const coords = primaryCoordsOf(entry);
  if (!coords) return false;
  for (const key of state.zones) {
    const a = ANCHORS[key];
    if (a && distKm(coords.lat, coords.lon, a.lat, a.lon) <= state.maxKm) {
      return true;
    }
  }
  return false;
}

/** "à X km de <label>" — distance to the nearest ACTIVE anchor; null when no
 *  zone is active (or no reachable anchor). Annotation shared by the timeline
 *  cards and the table's Distance cells; data values are untouched. */
function nearestZoneTag(coords) {
  if (state.zones.size === 0 || !coords) return null;
  let best = null;
  for (const key of state.zones) {
    const a = ANCHORS[key];
    if (!a) continue;
    const km = distKm(coords.lat, coords.lon, a.lat, a.lon);
    if (!best || km < best.km) best = { km, label: a.label };
  }
  return best ? `à ${Math.round(best.km)} km de ${best.label}` : null;
}

/** First non-past event of an entry (events are date-ascending; today counts as upcoming), or null. */
function nextUpcomingEvent(entry) {
  const events = entry.events || [];
  for (const ev of events) {
    if (daysFromToday(ev.date) >= 0) return ev;
  }
  return null;
}

/** The n.c./empty convention of ncSpan as a predicate (trimmed value, same rule). */
function isNcValue(text) {
  const t = String(text ?? "").trim();
  return t === "" || t === "—" || /^n\.c\./i.test(t);
}

/** Renders text greyed out when it equals / starts with "n.c." (FRENCH data convention — the string itself is data, keep as-is). */
function ncSpan(text) {
  const t = String(text ?? "").trim();
  if (isNcValue(text)) {
    return `<span class="nc">${escapeHtml(t === "" ? "—" : t)}</span>`;
  }
  return escapeHtml(t);
}

/** True for the URL schemes this site is allowed to turn into links — plain
 *  http(s), email and phone. Defense-in-depth: anything else coming from the
 *  data (e.g. a javascript: URL) renders as a grey non-clickable label. */
function isLinkable(url) {
  return typeof url === "string" && /^(https?:|mailto:|tel:)/i.test(url);
}

/**
 * One hardened <a> (or null): linkable schemes only, url + label escaped,
 * http(s) targets open in a new tab (target="_blank" rel="noopener") —
 * the single anchor spelling behind every site-link surface. `blank`
 * forces the new-tab treatment, `className` the anchor's class. null when
 * the url is not linkable — the caller renders its own grey fallback.
 */
function safeAnchorHtml(url, label, { blank = false, className = "" } = {}) {
  if (!isLinkable(url)) return null;
  const auto = /^https?:/i.test(url);
  return `<a${className ? ` class="${escapeHtml(className)}"` : ""} href="${escapeHtml(url)}"` +
    `${blank || auto ? ` target="_blank" rel="noopener"` : ""}>${escapeHtml(label)}</a>`;
}

/* ------------------------- Game detail helpers (parties) ------------------------- */

/* Shared presentation helpers for the game facts of the « détail des
 * parties » schema: typed prices (prix), HH:MM times, the per-game chip
 * rows, the facts grid and the players line. Everything renders from the
 * data values — the unit map and the emoji icons are presentation, never
 * business data — and every interpolated value is escaped (ncSpan /
 * escapeHtml). The tracked card, the calendar cards, the « Prochaines
 * parties » modal rows and (phase 4) the detail dialog all render through
 * these. */

/** French label of a prix unit; an unknown unit string shows as-is. */
const PRIX_UNIT_LABELS = { partie: "partie", journee: "journée", "week-end": "week-end", an: "an" };

/** Splits a typed prix into {head, detail}: head = « Gratuit » for a zero
 *  montant, else « 10 € / journée » (fr-FR figure); detail = the optional
 *  free-text extras (rental, insurance…). A prix without a figure → null
 *  head. */
function priceParts(prix) {
  if (!prix || typeof prix !== "object") return null;
  const montant = typeof prix.montant === "number" && Number.isFinite(prix.montant) ? prix.montant : null;
  const unite = PRIX_UNIT_LABELS[prix.unite] || prix.unite || null;
  let head = null;
  if (montant === 0) head = "Gratuit";
  else if (montant !== null) head = `${montant.toLocaleString("fr-FR")} €${unite ? ` / ${unite}` : ""}`;
  return { head, detail: typeof prix.detail === "string" && prix.detail.trim() !== "" ? prix.detail : null };
}

/** The « Coût » rendering: a bold prix badge + the optional detail line
 *  under it (block, grey). Empty string when nothing badge-able exists —
 *  an absent price is never invented, callers show n.c. instead. */
function priceBadgeHtml(prix) {
  const p = priceParts(prix);
  if (!p) return "";
  return (p.head ? `<span class="prix-badge">${escapeHtml(p.head)}</span>` : "") +
    (p.detail ? `<span class="prix-detail">${escapeHtml(p.detail)}</span>` : "");
}

/** "20:30" → "20h30" (strict HH:MM data convention; anything else passes
 *  through and lands under escapeHtml). */
function hhmmLabel(t) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(t ?? ""));
  if (!m) return String(t);
  return `${Number(m[1])}h${m[2]}`;
}

/** Typed times → "9h00 – 17h00" / "9h00 →" (fin absent) / "→ 17h00" (début
 *  absent — nocturne); null when neither side is typed. */
function timeRange(heureDebut, heureFin) {
  const start = heureDebut ? hhmmLabel(heureDebut) : null;
  const end = heureFin ? hhmmLabel(heureFin) : null;
  if (start && end) return `${start} – ${end}`;
  if (start) return `${start} →`;
  if (end) return `→ ${end}`;
  return null;
}

/** One chip pill (icon + pre-escaped inner HTML, optional extra class and
 *  raw attributes — attrs must carry its own quoting) — the building block
 *  of the game chip rows. */
function chipPill(icon, inner, extra, attrs) {
  return `<span class="ng-chip-pill${extra ? ` ${extra}` : ""}"${attrs ? ` ${attrs}` : ""}>` +
    `<span class="ic" aria-hidden="true">${icon}</span>${inner}</span>`;
}

/**
 * Event → entry precedence-resolved game facts (the shared resolution behind
 * the chip rows and the modal fields line): the typed time range ("9h00 –
 * 17h00", null when untyped — callers decide the entry-horaires fallback),
 * puissance, the typed prix and the répliques rule.
 */
function gameFacts(entry, event) {
  return {
    time: timeRange(event?.heureDebut, event?.heureFin),
    puissance: event?.puissance || entry?.puissance || null,
    prix: event?.prix || entry?.prix || null,
    repliques: event?.repliques || entry?.repliques || null,
  };
}

/**
 * The next-fetch situation of one `fetch` bookkeeping object — the shared
 * resolution behind the card's grey line, the players note and the editor
 * info line. kind is one of "disabled" | "at" (value = formatted instant) |
 * "daily" (value = "HH:MM") | "pending"; the agent-unconfigured case stays
 * the caller's decision (each renderer words it differently).
 * The server never reports a nextFetchAt while disabled, so the
 * disabled-before-at precedence never has to untie them.
 */
function nextFetchState(f) {
  const sched = f?.schedule;
  if (sched && sched.disabled === true) return { kind: "disabled" };
  if (f?.nextFetchAt) return { kind: "at", value: formatTimestamp(f.nextFetchAt) };
  if (sched && typeof sched.time === "string") return { kind: "daily", value: sched.time };
  return { kind: "pending" };
}

/** The tracked card's grey next-fetch line (<p class="ng-next">…</p>, or ""
 *  when nothing renders — pending with no schedule detail). */
function nextFetchLineHtml(f, configured) {
  if (!configured) {
    return `<p class="ng-next">Agent non configuré — aucune vérification automatique.</p>`;
  }
  const st = nextFetchState(f);
  switch (st.kind) {
    case "disabled": return `<p class="ng-next">Vérification quotidienne désactivée.</p>`;
    case "at": return `<p class="ng-next">Prochaine vérification&nbsp;: ${escapeHtml(st.value)}</p>`;
    case "daily": return `<p class="ng-next">Prochaine vérification&nbsp;: chaque jour à ${escapeHtml(st.value)}</p>`;
    default: return "";
  }
}

/** Chip row of the tracked card: horaire (typed event times first, the
 *  entry's habitual `horaires` text as fallback), puissance, price head and
 *  répliques (amber rule pill) — event → entry precedence everywhere.
 *  `opts.weather` appends the météo pill (loading placeholder filled by
 *  populateWeatherChips) at the end of the row. Empty string when no chip
 *  renders. */
function gameChipsHtml(entry, event, opts = {}) {
  const chips = [];
  const f = gameFacts(entry, event);
  const hours = f.time ? escapeHtml(f.time) : (entry?.horaires ? ncSpan(entry.horaires) : null);
  if (hours) chips.push(chipPill("🕘", hours, null, `title="Horaire"`));
  if (f.puissance) chips.push(chipPill("⚡", ncSpan(f.puissance), null, `title="Puissance"`));
  const prixHead = priceParts(f.prix)?.head || null;
  if (prixHead) chips.push(chipPill("💶", escapeHtml(prixHead), null, `title="Tarif joueur équipé"`));
  if (f.repliques) chips.push(chipPill("🛡", ncSpan(f.repliques), "rule", `title="Types de répliques"`));
  if (opts?.weather) {
    const weather = weatherChipHtml(entry, event?.date);
    if (weather) chips.push(weather);
  }
  return chips.length ? `<div class="ng-chips">${chips.join("")}</div>` : "";
}

/** Facts grid of the tracked card: Date (+ relative), Commune, Lieu (when
 *  the event carries one), Terrain, Distance (+ the live zone tag),
 *  Horaires (the entry's habitual text — suffixed « (habituels) » when the
 *  event carries typed times), Coût (typed prix only — an absent price
 *  renders no row), Fréquence, Infos. Labels are static French UI strings
 *  (trusted HTML); data values flow through ncSpan/escapeHtml. `opts`
 *  `{ includeDate: false }` skips the Date row — the game-detail dialog
 *  carries its own date line above the grid. Returns the label/value cells
 *  — the caller wraps them in .ng-facts. */
function gameFactsHtml(entry, event, { includeDate = true } = {}) {
  const rows = [];
  if (includeDate && event?.date) {
    rows.push(["Date", `${escapeHtml(formatDate(event.date))} <span class="ng-rel">(${escapeHtml(relativeDate(event.date))})</span>`]);
  }
  if (entry?.commune) rows.push(["Commune", ncSpan(entry.commune)]);
  if (event?.lieu) rows.push(["Lieu", ncSpan(event.lieu)]);
  // Terrain row: the resolved field (name + pill + stars + note) for an
  // entry carrying a `terrains` list; the legacy free text otherwise
  const fieldPt = resolveField(entry, event) ?? null;
  if (fieldPt?.nom) {
    const starsMeta = terrainStarsMeta(fieldPt);
    rows.push(["Terrain", `${escapeHtml(fieldPt.nom)}${starsMeta ? ` ${starsMeta}` : ""}${terrainNoteHtml(fieldPt.note, false)}`]);
  } else if (entry?.terrain) {
    rows.push(["Terrain", ncSpan(entry.terrain)]);
  }
  if (entry?.distance) {
    // Same live annotation as the table's Distance cells
    const zoneTag = nearestZoneTag(primaryCoordsOf(entry));
    rows.push(["Distance", `${ncSpan(entry.distance)}${zoneTag ? ` <span class="ev-zone">${escapeHtml(zoneTag)}</span>` : ""}`]);
  }
  if (entry?.horaires) {
    const label = (event?.heureDebut || event?.heureFin) ? "Horaires <small>(habituels)</small>" : "Horaires";
    rows.push([label, ncSpan(entry.horaires)]);
  }
  const cost = priceBadgeHtml(event?.prix || entry?.prix || null);
  if (cost) rows.push(["Coût", cost]);
  if (entry?.frequence) rows.push(["Fréquence", ncSpan(entry.frequence)]);
  if (entry?.infos) rows.push(["Infos", ncSpan(entry.infos)]);
  return rows
    .map(([label, value]) => `<div class="ng-label">${label}</div><div class="ng-value">${value}</div>`)
    .join("");
}

/** One gauge bar for the players line: registered + capacity → the scaled
 *  fill (red when full); registered alone → a full-width plain fill;
 *  capacity alone (a snapshot that observed no registered count) → an
 *  indeterminate faint fill; neither → "". */
function gaugeHtml(registered, capacity) {
  if (registered === null && capacity === null) return "";
  if (registered === null && capacity !== null) {
    return `<span class="gauge"><span class="fill unknown"></span></span>`;
  }
  const pct = capacity ? Math.min(100, Math.round((registered / capacity) * 100)) : 100;
  const full = capacity !== null && registered >= capacity;
  return `<span class="gauge${full ? " full" : ""}"><span class="fill" style="width:${pct}%"></span></span>`;
}

/** Compact figures of a snapshot — "22 / 40" (registered + capacity) or
 *  "22 inscrits" (« 1 inscrit » singular included — the registered-alone
 *  branch also feeds the verified line's previous-snapshot delta); null
 *  when the snapshot carries no registered count. The players line and the
 *  verified delta render from it. */
function playersFigureText(snap) {
  const hasReg = typeof snap?.registered === "number";
  const hasCap = typeof snap?.capacity === "number";
  if (hasReg && hasCap) return `${snap.registered} / ${snap.capacity}`;
  if (hasReg) return `${snap.registered} ${snap.registered === 1 ? "inscrit" : "inscrits"}`;
  return null;
}

/** The value of the « Joueurs : » line: the snapshot's typed numbers with
 *  their gauge (and the « complet » tag when registered >= capacity); or,
 *  for a capacity-only snapshot, n.c. / <capacity> with the indeterminate
 *  gauge — a fetch DID happen, so no « première vérification » note (the
 *  « Vérifié … » line stamps it); or the n.c. convention + a status note
 *  while the first fetch hasn't landed. */
function playersHtml(snap, { nextFetch }) {
  if (typeof snap?.registered === "number") {
    const fig = playersFigureText(snap);
    if (typeof snap.capacity === "number") {
      const full = snap.registered >= snap.capacity;
      return `<strong>${fig}</strong>${full ? ` <span class="ng-full">complet</span>` : ""}${gaugeHtml(snap.registered, snap.capacity)}`;
    }
    return `<strong>${fig}</strong>${gaugeHtml(snap.registered, null)}`;
  }
  // Capacity observed without a registered count: the registered side stays
  // unknown under the n.c. convention, the gauge stays indeterminate
  if (typeof snap?.capacity === "number") {
    return `<strong><span class="nc">n.c.</span> / ${snap.capacity}</strong>${gaugeHtml(null, snap.capacity)}`;
  }
  let note = "";
  if (!statusUI.agentConfigured) {
    note = "agent non configuré";
  } else {
    const st = nextFetchState(nextFetch || null);
    if (st.kind === "at") note = `première vérification : ${st.value}`;
    else if (st.kind === "daily") note = `première vérification : chaque jour à ${st.value}`;
    // disabled or pending: the first fetch has not happened yet either way
    else note = "première vérification en attente";
  }
  return `<span class="nc">n.c.</span> <span class="ng-players-note">${escapeHtml(note)}</span>`;
}

/* ------------------------------ Météo (Open-Meteo, client side) ------------------------------ */

/* Client-side weather for the game chips (phase 4): one honest Open-Meteo
 * daily call per chip (no key, CORS-open, third-party GET only — the browser
 * sends nothing but the rounded coords + date), a 1 h localStorage cache so
 * card re-renders stay instant, and a silent degrade on every failure path.
 * Presentation only: labels/emoji are UI, no value is ever invented — a chip
 * that cannot be computed is simply absent or muted. */

/** Forecast horizon: day-diff from today ∈ [0, WEATHER_HORIZON_DAYS - 1] is
 *  covered by the daily Open-Meteo call (16 days); beyond it no forecast is
 *  fetched. Past dates hide the chip entirely. */
const WEATHER_HORIZON_DAYS = 16;
/** Cache lifetime (1 h): the forecast barely moves inside an hour, and the
 *  cache is what makes every card/dialog re-render instant. */
const WEATHER_TTL_MS = 60 * 60 * 1000;

/** WMO weather-interpretation code → French label + emoji (presentation-only
 *  map, mirroring the approved prototype). */
const WMO_CODES = [
  [0, "☀️", "dégagé"], [1, "🌤", "peu nuageux"], [2, "⛅", "partiellement nuageux"], [3, "☁️", "couvert"],
  [45, "🌫", "brouillard"], [48, "🌫", "brouillard givrant"],
  [51, "🌦", "bruine légère"], [53, "🌦", "bruine"], [55, "🌧", "bruine forte"],
  [61, "🌦", "pluie légère"], [63, "🌧", "pluie"], [65, "🌧", "pluie forte"],
  [66, "🌧", "pluie verglaçante"], [67, "🌧", "pluie verglaçante forte"],
  [71, "🌨", "neige légère"], [73, "🌨", "neige"], [75, "❄️", "neige forte"], [77, "🌨", "grésil"],
  [80, "🌦", "averses"], [81, "🌧", "averses"], [82, "⛈", "averses violentes"],
  [85, "🌨", "averses de neige"], [86, "❄️", "fortes averses de neige"],
  [95, "⛈", "orage"], [96, "⛈", "orage · grêle"], [99, "⛈", "orage violent · grêle"],
];

/** French label + emoji of a WMO code; an unknown code keeps a muted
 *  generic label (never a wrong forecast). */
function wmoLabel(code) {
  const hit = WMO_CODES.find(([c]) => c === Number(code));
  return hit ? [hit[1], hit[2]] : ["🌡", "météo variable"];
}

/** ISO "YYYY-MM-DD" shifted by n days from the given date (a strict-parse
 *  guard is the caller's job — weatherChipHtml runs one first). */
function isoShift(iso, n) {
  const d = parseIso(iso);
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
}

/** Cache key: coords rounded to 3 decimals (~100 m — one key per venue, not
 *  per display round-trip) + the date. */
function weatherCacheKey(lat, lon, date) {
  return `airsoft-weather:v1:${Number(lat).toFixed(3)}:${Number(lon).toFixed(3)}:${date}`;
}

/** Cache read — a stale entry, an unreadable JSON or an unavailable
 *  localStorage (private mode) all degrade to a miss (refetch). */
function weatherCacheGet(key) {
  try {
    const raw = JSON.parse(localStorage.getItem(key) || "null");
    if (raw && typeof raw === "object" && typeof raw.at === "number"
      && Date.now() - raw.at < WEATHER_TTL_MS) {
      return raw.data ?? null;
    }
  } catch { /* storage unavailable / unparsable : refetch */ }
  return null;
}

/** Cache write — quota/private-mode failures are ignored on purpose: the
 *  next render refetches, the chip never blocks on the cache. The first
 *  successful write of a session also prunes stale keys once (bounded
 *  localStorage volume: one key per venue × observed date). */
let weatherCachePruned = false;

/** Drops `airsoft-weather:v1:` keys older than the TTL (an unparsable entry
 *  counts as stale garbage). Best-effort: a full/absent storage skips it. */
function weatherCachePrune() {
  try {
    const now = Date.now();
    const stale = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith("airsoft-weather:v1:")) continue;
      let at = 0;
      try { const raw = JSON.parse(localStorage.getItem(k) || "null"); at = raw && typeof raw.at === "number" ? raw.at : 0; }
      catch { /* entry unreadable: treat as stale */ }
      if (now - at >= WEATHER_TTL_MS) stale.push(k);
    }
    for (const k of stale) {
      try { localStorage.removeItem(k); } catch { /* best effort */ }
    }
  } catch { /* storage unavailable: nothing to bound */ }
}

function weatherCacheSet(key, data) {
  try {
    localStorage.setItem(key, JSON.stringify({ at: Date.now(), data }));
    if (!weatherCachePruned) {
      weatherCachePruned = true;
      weatherCachePrune();
    }
  }
  catch { /* quota / private mode : sans cache, refetch au prochain rendu */ }
}

/** One daily Open-Meteo forecast {code, tmax, tmin, rain} for one coords +
 *  date; throws on any failure (the caller renders the muted chip). */
async function loadWeather(lat, lon, date) {
  const key = weatherCacheKey(lat, lon, date);
  const cached = weatherCacheGet(key);
  if (cached) return cached;
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}`
    + `&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max`
    + `&timezone=Europe%2FParis&start_date=${date}&end_date=${date}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`open-meteo ${res.status}`);
  const body = await res.json();
  const d = body?.daily || {};
  const data = {
    code: Array.isArray(d.weather_code) ? d.weather_code[0] : undefined,
    tmax: Array.isArray(d.temperature_2m_max) ? d.temperature_2m_max[0] : undefined,
    tmin: Array.isArray(d.temperature_2m_min) ? d.temperature_2m_min[0] : undefined,
    rain: Array.isArray(d.precipitation_probability_max) ? d.precipitation_probability_max[0] : undefined,
  };
  weatherCacheSet(key, data);
  return data;
}

/** The météo pill — three states, mirroring the approved prototype:
 *  no coords (or an unreadable date) → no chip at all; a past date → hidden
 *  too (a forecast for a bygone game is noise); within the horizon → the
 *  loading placeholder (data-w-* attrs, filled by populateWeatherChips);
 *  beyond the horizon → a muted dashed pill naming the day THIS fixed date
 *  becomes coverable (eventDate − 15 j — the hint follows the game, not
 *  today). Attribute values are all data-derived: coords/date are validated
 *  numbers/ISO dates upstream, and still escaped for discipline. */
function weatherChipHtml(entry, date) {
  // Shape + month/day bounds: a rolled-over date (e.g. 2026-13-99) must not
  // pretend to be a forecast target — component bounds, zero-padded lexical
  // comparison. (Feb-30-style slips harmlessly: server validation rejects it.)
  const coords = primaryCoordsOf(entry);
  const m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(date ?? "");
  if (!coords || !m || m[2] < "01" || m[2] > "12" || m[3] < "01" || m[3] > "31") return "";
  const diff = daysFromToday(date);
  if (!Number.isFinite(diff)) return "";
  if (diff < 0) return "";
  if (diff >= WEATHER_HORIZON_DAYS) {
    const firstIso = isoShift(date, -(WEATHER_HORIZON_DAYS - 1));
    return chipPill("🌡",
      `prévisions à partir du ${escapeHtml(formatDate(firstIso, { long: false }))}`,
      "off",
      `title="Météo Open-Meteo — au-delà de ${WEATHER_HORIZON_DAYS} jours"`);
  }
  const attrs = `data-w-lat="${escapeHtml(String(coords.lat))}"` +
    ` data-w-lon="${escapeHtml(String(coords.lon))}"` +
    ` data-w-date="${escapeHtml(date)}"`;
  return `<span class="ng-chip-pill weather" ${attrs}>` +
    `<span class="ic" aria-hidden="true">🌐</span><span class="wx-txt">météo…</span></span>`;
}

/** Fills every weather placeholder `[data-w-lat]` on the page in parallel
 *  (Promise.allSettled — one failing venue must not block the others).
 *  Success: emoji + « 11° / 4° » (+ « pluie 20 % » when given), the French
 *  label riding the title with the date; failure: the muted dashed
 *  « météo indisponible » chip. Everything lands through textContent/title
 *  (injection-safe) and the 1 h cache absorbs the next fills. Cheap no-op
 *  when no chip exists (other pages, no coords). */
async function populateWeatherChips() {
  const chips = [...document.querySelectorAll("[data-w-lat]")];
  await Promise.allSettled(chips.map(async (chip) => {
    const txt = chip.querySelector(".wx-txt");
    const lat = Number(chip.getAttribute("data-w-lat"));
    const lon = Number(chip.getAttribute("data-w-lon"));
    const date = chip.getAttribute("data-w-date");
    if (!txt || Number.isNaN(lat) || Number.isNaN(lon) || !date) return;
    try {
      const w = await loadWeather(lat, lon, date);
      const [emoji, label] = wmoLabel(w?.code);
      const temps = (w?.tmax === undefined && w?.tmin === undefined)
        ? null
        : `${w?.tmax != null ? Math.round(w.tmax) : "?"}° / ${w?.tmin != null ? Math.round(w.tmin) : "?"}°`;
      const rain = (w?.rain == null) ? null : `pluie ${w.rain} %`;
      const bits = [temps, rain].filter(Boolean).join(" · ");
      const ic = chip.querySelector(".ic");
      if (ic) ic.textContent = emoji;
      chip.title = `Prévision Open-Meteo pour ${date} — ${label}`;
      txt.textContent = bits || label;
    } catch {
      chip.classList.add("wx-fail");
      const ic = chip.querySelector(".ic");
      if (ic) ic.textContent = "🌡";
      chip.title = "Prévision indisponible (Open-Meteo)";
      txt.textContent = "météo indisponible";
    }
  }));
}

/* ------------------------------ Markdown (agent page) ------------------------------ */

/** True when the CDN markdown stack finished loading (agent + chat pages). */
function markdownEnabled() {
  return (PAGE === "agent" || PAGE === "chat") && typeof marked !== "undefined" && typeof DOMPurify !== "undefined";
}

/** Link hardening on ALREADY-SANITIZED markdown: http(s) anchors open in a new
 *  tab. Parsing sanitized content in a <template> is inert (no script runs). */
function hardenLinks(sanitizedHtml) {
  const tpl = document.createElement("template");
  tpl.innerHTML = sanitizedHtml;
  for (const a of tpl.content.querySelectorAll("a[href]")) {
    if (/^https?:/i.test(a.getAttribute("href"))) {
      a.setAttribute("target", "_blank");
      a.setAttribute("rel", "noopener noreferrer");
    }
  }
  return tpl.innerHTML;
}

/** Wrap markdown <table> elements in a horizontal-scroll container: the
 *  home-page table sizing (.table-scroll/table min-width: 1100px) must not
 *  leak into chat bubbles / workflow replies / history summaries, and
 *  genuinely wide tables must scroll instead of spilling across their
 *  container border. Parsing sanitized content in a <template> is inert
 *  (no script runs). */
function wrapTables(sanitizedHtml) {
  const tpl = document.createElement("template");
  tpl.innerHTML = sanitizedHtml;
  for (const table of [...tpl.content.querySelectorAll("table")]) {
    const scroller = document.createElement("div");
    scroller.className = "md-table-scroll";
    table.replaceWith(scroller);
    scroller.appendChild(table);
  }
  return tpl.innerHTML;
}

/** Markdown → sanitized HTML (marked + DOMPurify); the no-CDN/other-page
 *  fallback is the escapeHtml discipline — raw HTML is never produced. */
function renderMarkdown(text) {
  if (!markdownEnabled()) {
    return escapeHtml(text);
  }
  // marked.parse is synchronous by default; sanitize before any DOM touch
  return hardenLinks(wrapTables(DOMPurify.sanitize(marked.parse(String(text ?? "")))));
}

/* ------------------------------ Hero / timeline ------------------------------ */

function allEvents() {
  const out = [];
  for (const region of REGIONS) {
    for (const entry of state.data[region] || []) {
      for (const ev of entry.events || []) {
        out.push({ ...ev, region, entry });
      }
    }
  }
  return out;
}

/** Groups events by week (Monday), sorted chronologically. */
function groupByWeek(events) {
  const groups = new Map();
  for (const ev of events) {
    const start = weekStart(parseIso(ev.date));
    const key = start.getTime();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(ev);
  }
  return [...groups.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([key, evs]) => ({
      monday: new Date(key),
      events: evs.sort((a, b) => a.date.localeCompare(b.date) || a.entry.nom.localeCompare(b.entry.nom, "fr")),
    }));
}

/** Game chips of a calendar card: the event's typed time ONLY (the habitual
 *  horaires never bleed onto a date that didn't type its own), the price
 *  (event → entry), the répliques rule (event → entry, amber pill) and the
 *  resolved terrain field's pill/stars when it carries a milieu or rating
 *  (plain data — never remote-degraded). Compact pill sizes (.ev-chips). */
function eventChipsHtml(entry, event) {
  const chips = [];
  const f = gameFacts(entry, event);
  if (f.time) chips.push(chipPill("🕘", escapeHtml(f.time), null, `title="Horaire"`));
  const prixHead = priceParts(f.prix)?.head || null;
  if (prixHead) chips.push(chipPill("💶", escapeHtml(prixHead), null, `title="Tarif joueur équipé"`));
  if (f.repliques) chips.push(chipPill("🛡", ncSpan(f.repliques), "rule", `title="Types de répliques"`));
  // Terrain chip: one compact pill for the event's resolved field, only
  // when it carries a known milieu (« 🌲 Forêt ») or a rating (« ⭐ 4 »)
  const field = Array.isArray(entry?.terrains) && entry.terrains.length > 0 ? resolveField(entry, event) : null;
  const milieuMeta = field && typeof field.milieu === "string" ? MILIEU_META[field.milieu] : null;
  if (field && (milieuMeta || field.rating)) {
    const inner = milieuMeta
      ? `${escapeHtml(milieuMeta.label)}${field.rating ? ` · ⭐ ${escapeHtml(String(field.rating))}` : ""}`
      : escapeHtml(String(field.rating));
    chips.push(chipPill(milieuMeta ? milieuMeta.emoji : "⭐", inner, null, `title="Terrain"`));
  }
  return chips.length ? `<div class="ev-chips">${chips.join("")}</div>` : "";
}

/** True for an unmodified primary click — the only gesture the calendar
 *  cards intercept (to open the detail dialog). Modified clicks keep the
 *  native anchor behavior toward the #entry-… deep link: ctrl/cmd opens a
 *  new tab, shift a new window, alt is download, middle click is auxclick. */
function isPlainLeftClick(e) {
  return e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey;
}

function eventCard(ev) {
  const rel = relativeDate(ev.date);
  const soon = daysFromToday(ev.date) >= 0 && daysFromToday(ev.date) <= SOON_DAYS;
  // With a zone filter active, show the distance to the nearest active anchor
  // instead of the static region tag (multi-field entries resolve through
  // their primary field)
  const zoneTag = nearestZoneTag(primaryCoordsOf(ev.entry));
  // « Ma prochaine partie » marker: the card the owner picked (same-origin
  // deploys only — the tracker GET/POST channels are not CORS-readable)
  const picked = nextGameMatches(ev);
  const card = document.createElement("a");
  card.className = "event-card";
  card.href = `#entry-${ev.region}-${ev.entry.id}`;
  card.innerHTML = `
    <span class="ev-date">${escapeHtml(formatDate(ev.date))}</span>
    <span class="ev-rel${soon ? " soon" : ""}">${escapeHtml(rel)}</span>
    <div class="ev-orga">${escapeHtml(ev.entry.nom)}</div>
    <div class="ev-lieu">${escapeHtml(ev.lieu)} · <span class="${zoneTag ? "ev-zone" : "ev-region"}">${zoneTag ? escapeHtml(zoneTag) : escapeHtml(REGION_LABELS[ev.region] || ev.region)}</span></div>
    ${ev.note ? `<div class="ev-note">${escapeHtml(ev.note)}</div>` : ""}
    ${eventChipsHtml(ev.entry, ev)}
    ${picked ? `<span class="ng-chip">Ma prochaine partie</span>` : ""}`;
  // Pick button (upcoming cards only — the past-events list never renders
  // through eventCard): selects the game for the daily tracker fetch. A
  // button inside the card <a> must NOT follow the deep link: the handler
  // stops propagation (a plain click on the card body opens the detail
  // dialog instead of following it).
  if (!isPast(ev.date) && !REMOTE_MODE) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "ng-pick-btn";
    btn.textContent = picked ? "Sélectionnée" : "Je jouerai ici";
    if (picked) btn.disabled = true;
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (picked) return; // belt: a re-render race must not re-select
      btn.disabled = true; // one POST per card render
      void selectNextGame(ev.region, ev.entry, ev.date, card, btn);
    });
    card.appendChild(btn);
  }
  // Plain left click: open the detail dialog (the href stays for the
  // modified-click shortcuts above and for no-JS/bookmark deep links)
  card.addEventListener("click", (e) => {
    if (!isPlainLeftClick(e)) return; // ctrl/cmd/shift/alt/middle → native deep link
    e.preventDefault();
    openGameModal(ev);
  });
  return card;
}

function renderHero() {
  const timeline = document.getElementById("timeline");
  const pastZone = document.getElementById("past-events");
  timeline.innerHTML = "";
  pastZone.innerHTML = "";

  const events = allEvents();
  // Zone filter applies to upcoming games only (the where-to-go list);
  // past events stay unfiltered — they are activity evidence
  const future = events.filter((ev) => !isPast(ev.date) && entryWithinZones(ev.entry));
  // Note: wrapped callback — filter() passes (element, index, array) while isPast expects an ISO string
  const past = events.filter((ev) => isPast(ev.date)).sort((a, b) => b.date.localeCompare(a.date));

  if (future.length === 0) {
    const msg = state.zones.size > 0
      ? `Aucune partie datée à moins de ${state.maxKm} km des zones choisies.`
      : `Aucune partie datée à venir pour ce filtre.`;
    timeline.innerHTML = `<p class="subtitle" style="margin:.2rem 0">${escapeHtml(msg)}</p>`;
  } else {
    for (const group of groupByWeek(future)) {
      const wk = document.createElement("div");
      wk.className = "week-group";
      const label = document.createElement("div");
      label.className = "week-label";
      const sat = new Date(group.monday);
      sat.setDate(sat.getDate() + 5);
      const sun = new Date(group.monday);
      sun.setDate(sun.getDate() + 6);
      const fmt = (d) => d.toLocaleDateString("fr-FR", { day: "numeric", month: "short" });
      label.textContent = sat.getMonth() === sun.getMonth()
        ? `Week-End du ${sat.getDate()} & ${fmt(sun)}`
        : `Week-End du ${fmt(sat)} & ${fmt(sun)}`;
      wk.appendChild(label);
      group.events.forEach((ev) => wk.appendChild(eventCard(ev)));
      timeline.appendChild(wk);
    }
  }

  if (past.length > 0) {
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = `Parties passées (${past.length}) — preuves d'activité`;
    details.appendChild(summary);
    const ul = document.createElement("ul");
    for (const ev of past) {
      const li = document.createElement("li");
      li.innerHTML =
        `${escapeHtml(formatDate(ev.date, { long: false }))} — ${escapeHtml(ev.entry.nom)}` +
        (ev.note ? ` <em>(${escapeHtml(ev.note)})</em>` : "");
      li.appendChild(Object.assign(document.createElement("a"), {
        textContent: " voir la fiche",
        href: `#entry-${ev.region}-${ev.entry.id}`,
      }));
      li.querySelector("a").addEventListener("click", (e) => {
        e.preventDefault();
        scrollToEntry(ev.region, ev.entry.id);
      });
      ul.appendChild(li);
    }
    details.appendChild(ul);
    pastZone.appendChild(details);
  }
}

/** Click from the hero/past games/no-geo list: make sure the filters don't
 *  hide the row — search + dep are cleared, and an active zone filter that
 *  would still hide the target is cleared too (a deep link must always
 *  surface its row) — then scroll+flash it. */
function scrollToEntry(region, id) {
  state.search = "";
  state.depFilter = "";
  const search = document.getElementById("search-all");
  const dep = document.getElementById("dep-all");
  if (search) search.value = "";
  if (dep) dep.value = "";
  // The zone filter (calendar chips) is not a table-local control: an entry
  // with no geolocatable point (primaryCoordsOf), or one beyond the max-km
  // range, stays hidden after the dep/search reset — clear the zones the same
  // way (chips reset) and let the same rendering path the chip bindings use
  // re-render the table. Hero included (a zone-clear changes the timeline).
  const entry = (state.data[region] || []).find((e) => e.id === id);
  if (state.zones.size > 0 && entry && !entryWithinZones(entry)) {
    state.zones.clear();
    document.querySelectorAll(".filter-controls .chip").forEach((chip) => {
      chip.setAttribute("aria-pressed", "false");
    });
    renderFilteredViews();
  } else {
    renderTable(); // search/dep reset alone: only the table changes
  }
  flashRow(document.getElementById(`entry-${region}-${id}`));
}

/** Shared tail of scrollToEntry/handleEntryHash: scroll the row to the
 *  vertical center and flash it once (2 s). Reduced motion scrolls directly
 *  (html's scroll-behavior is forced to auto in the media query too). */
function flashRow(row) {
  if (!row) return;
  row.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "center" });
  row.classList.add("flash");
  setTimeout(() => row.classList.remove("flash"), 2000);
}

/** Deep-link on load: /…#entry-<region>-<id> (bookmark or external link)
 *  scrolls to the matching row and flashes it once the table renders. */
function handleEntryHash() {
  if (!location.hash.startsWith("#entry-")) return;
  flashRow(document.getElementById(location.hash.slice(1)));
}

/* ------------------------------ Map ------------------------------ */

let map = null;
let markerLayer = null;
/** Decorative highlight ring (one at a time) on its own layer — never mixed
 *  with the data markers, so a highlight can't be confused with the data. */
let highlightLayer = null;
let highlightTimer = null; // pending removal of the highlight ring
/** Entry id → data marker: terrain-cell clicks look up the popup target. */
const markerById = new Map();

function initMap() {
  // Guard: renderData() must be able to call this repeatedly (refresh after an agent run)
  if (map) return true;
  const zone = document.getElementById("map");
  if (!zone) return false;
  if (typeof L === "undefined") {
    zone.innerHTML =
      '<p style="padding:1rem">Carte indisponible (Leaflet non chargé — vérifiez la connexion).</p>';
    return false;
  }
  map = L.map("map").setView([47.3, -1.5], 7);
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }).addTo(map);
  markerLayer = L.layerGroup().addTo(map);
  highlightLayer = L.layerGroup().addTo(map);
  return true;
}

/** Entry popup body (commune, distance/frequency, next game, links) — shared
 *  by the plain entry popup and the field popups. */
function popupBodyHtml(entry) {
  const next = nextUpcomingEvent(entry);
  return `${escapeHtml(entry.commune)} (${escapeHtml(entry.dep)})<br>
          ${ncSpan(entry.distance)} · ${ncSpan(entry.frequence)}<br>
          ${next ? `Prochaine partie&nbsp;: ${escapeHtml(formatDate(next.date))} (<span class="ev-rel${daysFromToday(next.date) <= SOON_DAYS ? " soon" : ""}">${escapeHtml(relativeDate(next.date))}</span>)<br>` : ""}
          Liens&nbsp;: ${liensInlineHtml(entry)}`;
}

/** Plain entry popup — the unchanged single-location shape (the junction
 *  after the name line keeps the legacy bytes). */
function popupHtml(entry) {
  return `<strong>${escapeHtml(entry.nom)}</strong><br>
          ${popupBodyHtml(entry)}`;
}

/** Pill + stars (inline) + note (block) of one field as compact lines; ""
 *  when the field carries nothing. */
function popupFieldMetaHtml(point) {
  const line = terrainStarsMeta(point);
  return (line ? `<div class="terrain-line">${line}</div>` : "") + terrainNoteHtml(point?.note, false);
}

/** Popup of a marker WITHOUT a `terrains` list / of an entry with a single
 *  field: the plain entry shape, enriched only when the resolved point
 *  carries pill/stars/note. */
function singlePopupHtml(entry, point) {
  const extra = popupFieldMetaHtml(point);
  return extra
    ? `<strong>${escapeHtml(entry.nom)}</strong><br>${extra}${popupBodyHtml(entry)}`
    : popupHtml(entry);
}

/** Field-scoped popup of a multi-field entry: the field line names the site
 *  the marker stands for (pill + stars inline, note underneath), the entry's
 *  usual popup body follows. */
function fieldPopupHtml(entry, point) {
  const starsMeta = terrainStarsMeta(point);
  return `<strong>${escapeHtml(entry.nom)}</strong><br>
          <span class="t-field">${escapeHtml(point.nom ?? "")}</span>${starsMeta ? ` ${starsMeta}` : ""}<br>
          ${terrainNoteHtml(point.note, false)}
          ${popupBodyHtml(entry)}`;
}

/** Tooltip of one map marker: the entry name for the primary location,
 *  « entry — field » for the other fields of a multi-field entry. */
function mapTooltipText(entry, point, primary) {
  if (primary || !point.nom) return entry.nom;
  return `${entry.nom} — ${point.nom}`;
}

/** All links of an entry joined by " · " (none → "n.c."). Inline version for popups. */
function liensInlineHtml(entry) {
  const liens = entry.liens || [];
  if (liens.length === 0) return `<span class="nc">n.c.</span>`;
  return liens
    // safeAnchorHtml: defense-in-depth — a javascript: URL must never become clickable
    .map((l) => safeAnchorHtml(l.url, l.texte) ?? `<span class="nc">${escapeHtml(l.texte)}</span>`)
    .join(" · ");
}

function renderMap() {
  if (!map) return;
  markerLayer.clearLayers();
  markerById.clear();
  const bounds = [];
  for (const region of REGIONS) {
    for (const entry of state.data[region] || []) {
      const points = markerPointsOf(entry).filter((p) => p.coords);
      if (points.length === 0) continue;
      const color = STATUS_COLOR[entry.statut];
      const multiField = points.length > 1;
      // Game imminent (≤ SOON_DAYS): expanding ring under the field hosting
      // the NEXT game — one ring per entry (SVG stroke-width animation)
      const next = nextUpcomingEvent(entry);
      if (next && daysFromToday(next.date) >= 0 && daysFromToday(next.date) <= SOON_DAYS) {
        const ringPoint = resolveField(entry, next);
        if (ringPoint?.coords) {
          markerLayer.addLayer(L.circleMarker([ringPoint.coords.lat, ringPoint.coords.lon], {
            radius: 8,
            color: color,
            weight: 3,
            fill: false,
            interactive: false,
            className: "map-pulse",
          }));
        }
      }
      // One data marker per geolocated field; the deep link targets the
      // PRIMARY (first coords-bearing) marker
      for (const [index, point] of points.entries()) {
        const marker = L.circleMarker([point.coords.lat, point.coords.lon], {
          radius: 8,
          color: "#000000",
          weight: 2,
          fillColor: color,
          fillOpacity: 0.92,
        });
        marker.bindPopup(multiField ? fieldPopupHtml(entry, point) : singlePopupHtml(entry, point));
        marker.bindTooltip(escapeHtml(mapTooltipText(entry, point, index === 0)), { direction: "top", offset: [0, -6] });
        markerLayer.addLayer(marker);
        if (index === 0) markerById.set(entry.id, marker);
        bounds.push([point.coords.lat, point.coords.lon]);
      }
    }
  }
  if (bounds.length > 1) {
    map.fitBounds(bounds, { padding: [40, 40], maxZoom: 10 });
  } else if (bounds.length === 1) {
    map.setView(bounds[0], 12);
  }
  setTimeout(() => map.invalidateSize(), 50);
}

/** Terrain-cell click → map: scroll to the map section, fly to the entry's
 *  primary location (no animation under prefers-reduced-motion), open its
 *  popup and pulse a temporary accent ring. One ring at a time: a re-click
 *  before expiry clears the previous ring + timer instead of stacking. */
function highlightOnMap(entry) {
  // Multi-field entries resolve through their primary field
  const coords = primaryCoordsOf(entry);
  if (!map || !coords) return;
  const section = document.getElementById("carte");
  if (section) {
    section.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "start" });
  }
  const zoom = Math.max(map.getZoom(), 11);
  if (prefersReducedMotion()) {
    map.setView([coords.lat, coords.lon], zoom);
  } else {
    map.flyTo([coords.lat, coords.lon], zoom);
  }
  // Popup on the DATA marker; no-op after a re-render dropped the marker
  const marker = markerById.get(entry.id);
  if (marker) marker.openPopup();
  // Temporary ring, #a3b955 = the accent-bright literal (map SVG colors are
  // code literals, like STATUS_COLOR)
  if (highlightTimer) {
    clearTimeout(highlightTimer);
    highlightTimer = null;
    highlightLayer.clearLayers();
  }
  highlightLayer.addLayer(L.circleMarker([coords.lat, coords.lon], {
    radius: 12,
    weight: 3,
    color: "#a3b955",
    fill: false,
    interactive: false,
    className: "map-pulse",
  }));
  highlightTimer = setTimeout(() => {
    highlightTimer = null;
    highlightLayer?.clearLayers();
  }, 4000);
}

/** Entries without coordinates, listed below the map. An entry carries a
 *  marker as soon as ONE of its locations is geolocatable — a `coords: null`
 *  entry with geolocated fields stays off this list. */
function renderNoGeo() {
  const zone = document.getElementById("no-geo");
  zone.innerHTML = "";
  const missing = REGIONS
    .flatMap((r) => (state.data[r] || []).filter((e) => !markerPointsOf(e).some((p) => p.coords)));
  if (missing.length === 0) return;
  const details = document.createElement("details");
  const summary = document.createElement("summary");
  summary.textContent = `Lieux non géolocalisés (${missing.length}) — lieux variables / commune inconnue`;
  details.appendChild(summary);
  const ul = document.createElement("ul");
  for (const entry of missing) {
    const li = document.createElement("li");
    li.innerHTML = `<strong>${escapeHtml(entry.nom)}</strong> — ${escapeHtml(entry.commune)} (${escapeHtml(entry.dep)})`;
    const a = Object.assign(document.createElement("a"), {
      textContent: " voir la fiche", href: `#entry-${entryRegion(entry)}-${entry.id}`,
    });
    li.appendChild(a);
    ul.appendChild(li);
  }
  details.appendChild(ul);
  zone.appendChild(details);
}

/** Bucket key whose array contains the entry id (canonical REGIONS order);
 *  defaults to "rennes" when absent, preserving the no-coords anchor-link
 *  behavior. */
function entryRegion(entry) {
  for (const region of REGIONS) {
    if ((state.data[region] || []).some((e) => e.id === entry.id)) return region;
  }
  return "rennes";
}

/* ------------------------------ Tables ------------------------------ */

function populateDepSelect() {
  const select = document.getElementById("dep-all");
  if (!select) return;
  // Re-population on refresh must not duplicate the "Tous départements" option
  const keep = select.querySelector("option[value='']");
  select.innerHTML = "";
  if (keep) select.appendChild(keep);
  const deps = [...new Set(REGIONS.flatMap((r) => (state.data[r] || []).map((e) => e.dep)))]
    .sort((a, b) => a.localeCompare(b, "fr"));
  for (const dep of deps) {
    const opt = document.createElement("option");
    opt.value = dep;
    opt.textContent = dep;
    select.appendChild(opt);
  }
  // Keep the visible selection in sync with the active filter: after a refresh
  // the previous filter may no longer exist as an option — then clear both the
  // select and the filter state (and re-render so the table agrees).
  const filter = state.depFilter;
  if (filter && deps.includes(filter)) {
    select.value = filter;
  } else if (filter) {
    state.depFilter = "";
    select.value = "";
    renderTable();
  }
}

function sortValue(entry, key) {
  switch (key) {
    case "statut":
      return STATUS_ORDER[entry.statut];
    case "events": {
      // Sort by next upcoming event date (past dates ignored,
      // undefined last) — ranking must reflect upcoming games.
      const dates = (entry.events || []).map((e) => e.date).filter((d) => !isPast(d));
      return dates[0] ?? "9999-99-99";
    }
    case "prix": {
      // Numeric sort on the typed price; entries without a prix sort last
      // (Number.POSITIVE_INFINITY — the numeric comparator handles it; in
      // descending order the no-price entries sort first, like any column)
      const montant = entry.prix?.montant;
      return typeof montant === "number" && Number.isFinite(montant) ? montant : Number.POSITIVE_INFINITY;
    }
    default: {
      const v = entry[key];
      return typeof v === "string" ? v : "";
    }
  }
}

function filteredEntries() {
  const search = state.search.trim().toLowerCase();
  const dep = state.depFilter;
  const { key, dir } = state.sort;
  // Regions in canonical order (REGIONS): visual order preserved while unsorted.
  // includes(): handles composite deps like "78 / 95" (AMA France matches filter 78 as well as 95)
  let entries = REGIONS
    .flatMap((r) => state.data[r] || [])
    .filter(
      (e) =>
        entryWithinZones(e) && // calendar filter drives the table too
        (!dep || String(e.dep).includes(dep)) &&
        (!search || `${e.nom} ${e.commune}`.toLowerCase().includes(search))
    );
  if (key) {
    entries = [...entries].sort((a, b) => {
      const va = sortValue(a, key);
      const vb = sortValue(b, key);
      const cmp =
        typeof va === "number" && typeof vb === "number"
          ? va - vb
          : String(va).localeCompare(String(vb), "fr", { sensitivity: "base" });
      return cmp * dir;
    });
  }
  return entries;
}

/* ---------------- Info modal (« détail » cells, home page) ---------------- */

/** Generic info modal (native <dialog>): sets the title and body of
 *  <dialog id="info-dialog"> and opens it modally (showModal → focus
 *  containment; Escape closes natively — intercepted by bindInfoDialog for
 *  the animated exit). htmlContent is caller-provided HTML — every data
 *  value interpolated into it must be escaped, same contract as the table
 *  cell builders. A pending animated exit is cancelled here (see
 *  cancelPendingDialogClose) so a re-open cannot be closed by a stale one. */
function openInfoModal(title, htmlContent) {
  const dialog = document.getElementById("info-dialog");
  const titleEl = dialog?.querySelector("#info-dialog-title");
  const bodyEl = dialog?.querySelector("#info-dialog-body");
  if (!dialog || !titleEl || !bodyEl) return;
  cancelPendingDialogClose(dialog);
  titleEl.textContent = title;
  bodyEl.innerHTML = htmlContent;
  dialog.showModal();
}

/* Animated exit of the shared info dialog (✕ / backdrop / Esc): the JS parks
 * its pending-close bookkeeping here so a re-open can cancel the exit
 * cleanly instead of leaking a stale animationend handler, a running safety
 * timer or a leftover .closing class. The dialog element is unique, so this
 * state holds at most ONE pending exit. */
const infoDialogState = {
  closing: false,   // an exit is in flight (re-open cancels it)
  timer: null,      // 260 ms safety timer of the in-flight exit
  done: null,       // animationend handler of the in-flight exit
};

/** Cancels a pending animated exit: clears the safety timer, detaches the
 *  pending animationend handler and drops the .closing class. Called before
 *  any re-open — without it, the handler parked by closeAnimated would still
 *  fire on the next animation and close the freshly re-opened panel. */
function cancelPendingDialogClose(dialog) {
  clearTimeout(infoDialogState.timer);
  if (dialog && infoDialogState.done) dialog.removeEventListener("animationend", infoDialogState.done);
  infoDialogState.done = null;
  infoDialogState.closing = false;
  if (dialog) dialog.classList.remove("closing");
}

/** Animated close of the info dialog: adds .closing (plays dialog-out +
 *  backdrop-out) and defers the real close() to the matching animationend,
 *  with a 260 ms safety timer so a skipped animation never blocks closing.
 *  Reduced-motion matches and already-closed dialogs close natively instead.
 *  Idempotent while an exit is pending (infoDialogState.closing guard): the
 *  in-flight animation finishes exactly once. */
function closeAnimated(dialog) {
  if (!dialog || infoDialogState.closing) return;
  if (!dialog.open || prefersReducedMotion()) {
    dialog.close();
    return;
  }
  infoDialogState.closing = true;
  dialog.classList.add("closing");
  const done = (e) => {
    // Only the panel's own exit animation settles the close: unrelated
    // animationend events (child animations) bubble to the dialog too
    if (e && e.animationName !== "info-dialog-out") return;
    clearTimeout(infoDialogState.timer);
    dialog.removeEventListener("animationend", done);
    infoDialogState.done = null;
    infoDialogState.closing = false;
    dialog.classList.remove("closing");
    dialog.close();
  };
  infoDialogState.done = done;
  dialog.addEventListener("animationend", done);
  // Safety net: an animation that never reaches its end must not jam the dialog
  infoDialogState.timer = setTimeout(() => {
    if (dialog.classList.contains("closing")) done();
  }, 260);
}

/** One-time wiring of the info dialog (home page): the close button, the
 *  backdrop click (a click landing on the dialog element itself — the
 *  content covers the whole panel, so only ::backdrop clicks ever get there)
 *  and Escape (the native cancel event, prevented and re-routed) all go
 *  through the animated exit — reduced motion bypasses inside closeAnimated. */
function bindInfoDialog() {
  const dialog = document.getElementById("info-dialog");
  if (!dialog) return;
  dialog.querySelector(".info-dialog-close")?.addEventListener("click", () => closeAnimated(dialog));
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) closeAnimated(dialog);
  });
  dialog.addEventListener("cancel", (e) => {
    e.preventDefault(); // the native close is instant — play the animated exit instead
    closeAnimated(dialog);
  });
  // The panel carries the game-detail body of nextgameUI.currentGameEvent while open;
  // any close (animated, native or programmatic) drops the marker so a later
  // pick can never re-render a dialog that is no longer on screen
  dialog.addEventListener("close", () => { nextgameUI.currentGameEvent = null; });
}

/** « Statut — <nom> » modal: the status pill + the full statutDetail value
 *  (raw French data value, escaped). */
function openStatusModal(entry) {
  openInfoModal(
    `Statut — ${entry.nom}`,
    `<p><span class="badge ${escapeHtml(entry.statut)}">${escapeHtml(STATUS_LABEL[entry.statut] || entry.statut)}</span></p>` +
    `<p class="info-dialog-text">${escapeHtml(entry.statutDetail)}</p>`
  );
}

/** « Prochaines parties — <nom> » modal: the full event list followed by the
 *  association's free-text prochaines pointer when present. */
function openEventsModal(entry) {
  openInfoModal(`Prochaines parties — ${entry.nom}`, eventsDetailHtml(entry));
}

/* ------------------------- Table cell (« détail ») ------------------------- */

/** Statut cell: the pill alone — the detail text moved to the info modal.
 *  With a statutDetail the pill becomes the button that opens it (same
 *  visuals, dotted-underline affordance); without one it stays a plain,
 *  inert span (nothing to show). */
function statutCellHtml(entry) {
  const label = escapeHtml(STATUS_LABEL[entry.statut] || entry.statut);
  if (!entry.statutDetail) {
    return `<span class="badge ${escapeHtml(entry.statut)}">${label}</span>`;
  }
  return `<button type="button" class="badge status-pill-btn"` +
    ` aria-label="Détail du statut — ${escapeHtml(entry.nom)}"` +
    ` title="Voir le détail du statut">${label}</button>`;
}

/** « Prochaines parties » cell: short preview — date + lieu only. The relative
 *  labels, notes and the association's prochaines text moved to the info
 *  modal. With anything to show (events or prochaines) the whole cell is one
 *  button opening it; a cell with literally nothing keeps the plain grey dash.
 *  Rows are block spans (phrasing content — a <button> must not wrap a list). */
function eventsCellHtml(entry) {
  const events = entry.events || [];
  if (events.length === 0 && !entry.prochaines) return `<span class="nc">—</span>`;
  const next = nextUpcomingEvent(entry);
  const rows = events
    .map((ev) => {
      const past = isPast(ev.date);
      // Only the first non-past event (nextUpcomingEvent: days >= 0) can be "soon"
      const soon = ev === next && daysFromToday(ev.date) <= SOON_DAYS;
      const cls = past ? " nc" : soon ? " soon" : "";
      return `<span class="ev-inline-row${cls}"><span class="d${soon ? " soon" : ""}">${escapeHtml(shortDate(ev.date))}</span>` +
        (ev.lieu && !/^n\.c\./i.test(ev.lieu) ? ` ${escapeHtml(ev.lieu)}` : "") + `</span>`;
    })
    .join("");
  return `<button type="button" class="ev-cell-btn"` +
    ` aria-label="Détail des parties — ${escapeHtml(entry.nom)}"` +
    ` title="Voir le détail des parties">` +
    (rows ||
      // No dated game: the prochaines text alone is the detail
      `<span class="ev-cell-more">ⓘ détails</span>`) +
    `</button>`;
}

/** Compact per-event fields line inside the « Prochaines parties » modal
 *  rows: 🕘 time (typed event times only) · ⚡ puissance · 💶 price ·
 *  🛡 répliques — puissance/price/répliques fall back to the entry values
 *  (event → entry, same precedence as the chips). */
function eventFieldsLineHtml(entry, event) {
  const bits = [];
  const f = gameFacts(entry, event);
  if (f.time) bits.push(`🕘 ${escapeHtml(f.time)}`);
  if (f.puissance) bits.push(`⚡ ${ncSpan(f.puissance)}`);
  const prixHead = priceParts(f.prix)?.head || null;
  if (prixHead) bits.push(`💶 ${escapeHtml(prixHead)}`);
  if (f.repliques) bits.push(`🛡 ${ncSpan(f.repliques)}`);
  return bits.length ? `<div class="ev-fields">${bits.join(" · ")}</div>` : "";
}

/** Full event detail for the modal: every event with date, relative label
 *  (next upcoming only), lieu, the compact per-event fields line (horaire /
 *  puissance / prix / répliques) and the note on its own row — past/soon
 *  styling preserved — then the association's prochaines block when present. */
function eventsDetailHtml(entry) {
  const events = entry.events || [];
  const next = nextUpcomingEvent(entry);
  let html = "";
  if (events.length > 0) {
    html += `<ul class="ev-detail">` + events
      .map((ev) => {
        const past = isPast(ev.date);
        // Only the first non-past event (nextUpcomingEvent: days >= 0) can be "soon"
        const soon = ev === next && daysFromToday(ev.date) <= SOON_DAYS;
        const cls = past ? ` class="nc"` : soon ? ` class="soon"` : "";
        return `<li${cls}>` +
          `<span class="d${soon ? " soon" : ""}">${escapeHtml(shortDate(ev.date))}</span>` +
          (ev === next
            ? ` — <span class="ev-rel${soon ? " soon" : ""}">${escapeHtml(relativeDate(ev.date))}</span>`
            : "") +
          (ev.lieu && !/^n\.c\./i.test(ev.lieu) ? ` ${escapeHtml(ev.lieu)}` : "") +
          eventFieldsLineHtml(entry, ev) +
          (ev.note ? `<div class="ev-note-row">${escapeHtml(ev.note)}</div>` : "") + `</li>`;
      })
      .join("") + `</ul>`;
  }
  if (entry.prochaines) {
    html += `<p class="ev-prochaines-info"><strong>Info de l'association&nbsp;:</strong> ${escapeHtml(entry.prochaines)}</p>`;
  }
  return html;
}

function liensCellHtml(entry) {
  const liens = entry.liens || [];
  if (liens.length === 0) return `<span class="nc">—</span>`;
  const items = liens.map((l) => {
    // safeAnchorHtml: same scheme guard as the popups (m3)
    const a = safeAnchorHtml(l.url, l.texte);
    return a ? `<li>${a}</li>` : `<li class="nc">${escapeHtml(l.texte)}</li>`;
  });
  return `<ul class="liens-list">${items.join("")}</ul>`;
}

/** Terrain cell (unified table): the legacy deep-link button (button →
 *  highlightOnMap; needs a geolocatable primary AND a label) with, beneath
 *  it, the row's field meta when the entry carries a `terrains` list —
 *  DISTINCT milieu pills over the fields (list order), the primary field's
 *  stars and its personal note (clamped second line, full text in the
 *  title tooltip). Entries with fields keep the button even when the flat
 *  `coords` is gone; the button label falls back to the primary field's
 *  name when the legacy free text was retired. */
function terrainCellHtml(entry) {
  const points = markerPointsOf(entry);
  const primary = points.find((p) => p.coords) || null;
  // Row meta: DISTINCT milieu pills over the fields (list order) + the
  // primary field's stars and its note (clamped below; tooltip carries the
  // full text)
  const seen = new Set();
  const pills = [];
  for (const pt of points) {
    const pill = milieuPillHtml(pt.milieu);
    if (!pill || seen.has(pt.milieu)) continue;
    seen.add(pt.milieu);
    pills.push(pill);
  }
  const line = `${pills.join("")}${starsHtml(primary?.rating)}`;
  const meta = (line ? `<span class="terrain-line">${line}</span>` : "") + terrainNoteHtml(primary?.note, true);
  // Legacy deep-link: needs a geolocatable primary AND a label — the entry's
  // own text when it is a real value, else the primary field's name (an
  // entry whose legacy free text was retired)
  const flat = entry?.terrain;
  const flatReal = !isNcValue(flat);
  const label = flatReal ? String(flat ?? "").trim() : primary?.nom || "";
  const button = primary && label
    ? `<button type="button" class="terrain-link" title="Voir sur la carte">${escapeHtml(label)}</button>`
    : "";
  // Without meta, the EXACT legacy DOM (bare button / plain ncSpan)
  if (!meta) return button || ncSpan(entry.terrain);
  return `<span class="terrain-cell">${button || ncSpan(entry.terrain)}${meta}</span>`;
}

function renderTable() {
  const tbody = document.querySelector("#table-all tbody");
  const head = document.querySelector("#table-all thead");
  if (!tbody || !head) return;
  // Sort markers
  head.querySelectorAll("th .arrow").forEach((a) => a.remove());
  const { key, dir } = state.sort;
  // aria-sort: "none" everywhere except the active column (th without data-key, like Liens, are inert)
  head.querySelectorAll("th").forEach((th) => {
    if (!th.dataset.key) return;
    th.setAttribute("aria-sort", th.dataset.key === key ? (dir === 1 ? "ascending" : "descending") : "none");
  });
  if (key) {
    const th = head.querySelector(`th[data-key="${key}"]`);
    if (th) {
      const arrow = Object.assign(document.createElement("span"), {
        className: "arrow", textContent: dir === 1 ? " ▲" : " ▼",
      });
      th.appendChild(arrow);
    }
  }
  tbody.innerHTML = "";
  for (const entry of filteredEntries()) {
    const region = entryRegion(entry);
    const tr = document.createElement("tr");
    tr.className = "entry-row";
    // EXTERNAL COMPAT: the timeline cards, past-games links, no-geo links and
    // handleEntryHash() deep-link to #entry-<region>-<id>
    tr.id = `entry-${region}-${entry.id}`;
    // Distance annotation: with a calendar zone filter active, a geolocated row
    // also shows the computed km to the nearest active anchor (presentation
    // only — the distance DATA VALUE is untouched). Multi-field entries
    // resolve through their primary field.
    const zoneTag = nearestZoneTag(primaryCoordsOf(entry));
    tr.innerHTML = `
      <td class="cell-nom">${escapeHtml(entry.nom)}</td>
      <td>${ncSpan(entry.commune)}</td>
      <td>${escapeHtml(entry.dep)}</td>
      <td>${ncSpan(entry.distance)}${zoneTag ? `<span class="ev-zone">${escapeHtml(zoneTag)}</span>` : ""}</td>
      <td>${ncSpan(entry.type)}</td>
      <td>${statutCellHtml(entry)}</td>
      <td>${ncSpan(entry.frequence)}</td>
      <td>${eventsCellHtml(entry)}</td>
      <td>${terrainCellHtml(entry)}</td>
      <td>${priceBadgeHtml(entry.prix) || `<span class="nc">n.c.</span>`}</td>
      <td>${liensCellHtml(entry)}</td>`;
    // Terrain → map fly-to: rows are rebuilt on every render, bind per row
    const terrainBtn = tr.querySelector(".terrain-link");
    if (terrainBtn) terrainBtn.addEventListener("click", () => highlightOnMap(entry));
    // Statut pill / parties cell → info modal: rows are rebuilt on every render, bind per row
    const statutBtn = tr.querySelector(".status-pill-btn");
    if (statutBtn) statutBtn.addEventListener("click", () => openStatusModal(entry));
    const eventsBtn = tr.querySelector(".ev-cell-btn");
    if (eventsBtn) eventsBtn.addEventListener("click", () => openEventsModal(entry));
    tbody.appendChild(tr);
  }
  if (tbody.children.length === 0) {
    const tr = document.createElement("tr");
    tr.innerHTML = `<td colspan="11"><em>Aucun résultat pour ces filtres.</em></td>`;
    tbody.appendChild(tr);
  }
}

function bindTableControls() {
  const search = document.getElementById("search-all");
  const dep = document.getElementById("dep-all");
  if (!search || !dep) return;
  // ~120 ms debounce: every keystroke re-renders the whole tbody, so rapid
  // typing waits for a pause — the final value is what gets filtered. An
  // input value the state already reflects (a programmatic reset like
  // scrollToEntry's clear between two keystrokes) skips the rebuild.
  let searchTimer = null;
  search.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      if (search.value === state.search) return;
      state.search = search.value;
      renderTable();
    }, 120);
  });
  dep.addEventListener("change", () => {
    state.depFilter = dep.value;
    renderTable();
  });
  document.querySelectorAll("#table-all thead th").forEach((th) => {
    th.addEventListener("click", () => {
      if (!th.dataset.key) return; // non-sortable columns (e.g. Liens)
      const k = th.dataset.key;
      const s = state.sort;
      s.dir = s.key === k ? -s.dir : 1;
      s.key = k;
      renderTable();
    });
    // Keyboard accessibility: Enter / Space trigger sorting like a click
    th.addEventListener("keydown", (e) => {
      if (!th.dataset.key) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        th.click();
      }
    });
  });
}

/* ------------------------------ Sources ------------------------------ */

function renderSources() {
  const zone = document.getElementById("sources-list");
  // The list lives on the a-propos page only now (the footers slimmed down):
  // every other page returns silently — renderData() stays unconditional.
  if (!zone) return;
  // Clear first: renderData() runs again after an agent-run refresh
  zone.innerHTML = "";
  const seen = new Set();
  for (const region of REGIONS) {
    for (const entry of state.data[region] || []) {
      for (const url of entry.sources || []) {
        if (seen.has(url)) continue;
        seen.add(url);
        const li = document.createElement("li");
        let host = url;
        try { host = new URL(url).hostname; } catch { /* relative URL unlikely */ }
        const a = safeAnchorHtml(url, host, { blank: true }); // linkable schemes only (m3)
        li.innerHTML = a ? `${a} — ${escapeHtml(url)}` : escapeHtml(url);
        zone.appendChild(li);
      }
    }
  }
  // Empty aggregate (the published data.json carries no entry `sources` —
  // missing key or [] alike): the « Sources » block degrades away — its h2
  // label and the empty list hide so the public page keeps no empty husk,
  // while the legend above keeps rendering. Data-driven on purpose (no
  // deploy gating): dynamic deploys still render whenever sources exist.
  const empty = zone.children.length === 0;
  const heading = zone.previousElementSibling;
  if (heading && heading.tagName === "H2") heading.hidden = empty;
  zone.hidden = empty;
}

/* ------------------------------ Historique des mises à jour ------------------------------ */

/** kind → French label (unknown kinds are displayed raw). */
function historyKindLabel(kind) {
  switch (kind) {
    case "commit": return "Mise à jour des données";
    case "run": return "Exécution de l'agent";
    case "credentials": return "Gestion des connexions";
    case "browser": return "Navigateur de l'agent";
    case "notes": return "Mémoire de l'agent";
    default: return kind || "—";
  }
}

/** One row per audited array kind: the chip (count badge) and the detail
 *  <li> (label + per-item rendering) share it, so a future audit field is
 *  one new row. chipHtml/liLabel/itemHtml are null when the kind renders on
 *  only one of the two surfaces (warnings chip-only, ignoredFields
 *  detail-only). */
const HISTORY_KINDS = [
  {
    key: "added",
    chipHtml: (n) => `<span class="hist-chip c-add">+${n} ajoutées</span>`,
    liLabel: "Ajoutées&nbsp;: ",
    itemHtml: (id) => `<code>${escapeHtml(id)}</code>`,
  },
  {
    key: "updated",
    chipHtml: (n) => `<span class="hist-chip c-upd">~${n} modifiées</span>`,
    liLabel: "Champs modifiés&nbsp;: ",
    itemHtml: (u) => `<code>${escapeHtml(u.id)}</code> . ${escapeHtml(u.field)}`,
  },
  {
    key: "moved",
    chipHtml: (n) => `<span class="hist-chip c-mov">⇄ ${n} déplacées</span>`,
    liLabel: "Déplacées&nbsp;: ",
    itemHtml: (m) => `<code>${escapeHtml(m.id)}</code> ${escapeHtml(m.from)} → ${escapeHtml(m.to)}`,
  },
  {
    key: "removedEvents",
    chipHtml: (n) => `<span class="hist-chip c-del">🗑 ${n} parties purgées</span>`,
    liLabel: "Parties purgées&nbsp;: ",
    itemHtml: (r) => `<code>${escapeHtml(r.id)}</code> (${escapeHtml(r.region)})&nbsp;: ${escapeHtml(r.date)}`,
  },
  {
    key: "manualKept",
    chipHtml: (n) => `<span class="hist-chip">⏸ ${n} valeurs conservées</span>`,
    liLabel: "Valeurs conservées (champs manuels)&nbsp;: ",
    itemHtml: (m) => `<code>${escapeHtml(m.id)}</code> . ${escapeHtml(m.field)}`,
  },
  {
    key: "warnings",
    chipHtml: (n) => `<span class="hist-chip">⚠ ${n} avertissements</span>`,
    liLabel: null,
    itemHtml: null,
  },
  {
    key: "ignoredFields",
    chipHtml: null,
    liLabel: "Champs ignorés (hors schéma)&nbsp;: ",
    // Contract leaves the item shape open ({id, field} pairs or plain strings) — render both
    itemHtml: (f) => (f && typeof f === "object"
      ? `<code>${escapeHtml(f.id)}</code> . ${escapeHtml(f.field)}`
      : escapeHtml(String(f))),
  },
];

/** Only non-zero chips are rendered (additions, modifications, moves, purges,
 *  manual keeps, warnings). */
function historyChipsHtml(h) {
  return HISTORY_KINDS
    .map((k) => {
      const n = (h[k.key] || []).length;
      return n > 0 && k.chipHtml ? k.chipHtml(n) : "";
    })
    .filter(Boolean)
    .join(" ");
}

/** Expandable details: added ids / updated id+field / moved regions / removed
 *  event dates / manual-kept fields / ignored fields. */
function historyDetailHtml(h) {
  return HISTORY_KINDS
    .map((k) => {
      if (!k.liLabel || (h[k.key] || []).length === 0) return "";
      return `<li>${k.liLabel}${h[k.key].map(k.itemHtml).join(", ")}</li>`;
    })
    .join("");
}

function historyErrorPart(h) {
  if (h.ok === false && h.error) {
    return `<li class="hist-detail-error">Erreur&nbsp;: ${escapeHtml(h.error)}</li>`;
  }
  return "";
}

/* -------- API-unreachable degradation (agent page, static deploys) -------- */

/** Exact notice shown when the API (status/history) is unreachable at load —
 *  UI string, never data: set as a text node, no HTML path involved. */
const API_UNAVAILABLE_MSG =
  "Partie mise à jour automatique indisponible — les données affichées sont celles du fichier statique.";

/** Marks the auto-update part as unreachable and surfaces the notice once in
 *  the dedicated #api-degraded slot (idempotent: one message per section area).
 *  The pill stays hidden and failing sections keep their hide-on-failure rule;
 *  only the slot's hosting section is unhidden to make the notice readable. */
function markApiUnavailable() {
  if (statusUI.apiUnavailable) return;
  statusUI.apiUnavailable = true;
  const slot = document.getElementById("api-degraded");
  if (!slot) return; // slot exists on the agent page only
  slot.textContent = API_UNAVAILABLE_MSG;
  slot.hidden = false;
}

/** A valid HTTP history answer proves the API is reachable again (e.g. a
 *  transient status blip marked the notice) → stop showing it. */
function clearApiUnavailable() {
  statusUI.apiUnavailable = false;
  const slot = document.getElementById("api-degraded");
  if (slot) slot.hidden = true;
}

/** Section visibility: shown with the history list, or with a placeholder when
 *  the list is empty but the agent is configured (the section hosts the run
 *  button), or with the degradation notice when the API is unreachable.
 *  Hidden when there is nothing at all to show (fetch failed, agent
 *  unconfigured, no notice). */
function updateHistorySection() {
  const section = document.getElementById("historique");
  const list = document.getElementById("history-list");
  if (!section || !list) return;
  if (!statusUI.historyShown && !statusUI.agentConfigured && !statusUI.apiUnavailable && !statusUI.credentialsShown && !statusUI.notesShown) {
    section.hidden = true;
    return;
  }
  // The notice replaces the placeholder when the API is unreachable; a
  // previously rendered placeholder must not linger next to it
  if (!statusUI.historyShown && !statusUI.apiUnavailable) {
    list.innerHTML = `<p class="hist-empty">Aucun historique pour le moment — les mises à jour automatiques apparaîtront ici.</p>`;
  } else if (!statusUI.historyShown) {
    list.innerHTML = "";
  }
  section.hidden = false;
}

/** Renders the history list (newest first). Empty/malformed input resets to the
 *  visibility rules instead of rendering anything. */
function renderHistory(entries) {
  const section = document.getElementById("historique");
  const list = document.getElementById("history-list");
  if (!section || !list) return;
  if (!Array.isArray(entries) || entries.length === 0) {
    statusUI.historyShown = false;
    updateHistorySection();
    return;
  }
  list.innerHTML = "";
  for (const h of entries) {
    const item = document.createElement("div");
    item.className = "hist-entry";
    const chips = historyChipsHtml(h);
    const detail = historyDetailHtml(h) + historyErrorPart(h);
    // Markdown form when the CDN stack is present; escapeHtml fallback otherwise
    const summary = h.summary ? `<span class="hist-summary">${renderMarkdown(h.summary)}</span>` : "";
    item.innerHTML = `
      <div class="hist-line">
        <span class="hist-date">${escapeHtml(formatTimestamp(h.ts))}</span>
        <span class="hist-kind${h.kind === "run" ? " run" : ""}">${escapeHtml(historyKindLabel(h.kind))}</span>
        ${summary}
        ${chips ? `<span class="hist-chips">${chips}</span>` : ""}
      </div>
      ${detail ? `<details><summary>Détails</summary><ul>${detail}</ul></details>` : ""}`;
    list.appendChild(item);
  }
  statusUI.historyShown = true;
  section.hidden = false;
}

/** Loads the history and renders it; on failure marks the degraded state (the
 *  visibility rules take it into account — section shown to host the notice). */
async function loadHistory() {
  try {
    const res = await fetch(apiUrl(`/api/history?limit=${HISTORY_LIMIT}`));
    if (!res.ok) {
      markApiUnavailable();
      statusUI.historyShown = false;
      updateHistorySection();
      return;
    }
    // Valid HTTP answer = the API answers: any earlier degradation notice was a blip
    clearApiUnavailable();
    const json = await res.json();
    renderHistory(json.entries || []);
  } catch {
    markApiUnavailable();
    statusUI.historyShown = false;
    updateHistorySection();
  }
}

/** Re-evaluates the history section after the status answer (the section may
 *  have rendered empty before /api/status revealed the agent is configured). */
function syncHistoryVisibility() {
  updateHistorySection();
}

/* ------------------------------ SSE + poll-fallback machinery ------------------------------ */

/* Three panels consume the same live-session shape (workflow activity,
 * browser screen, chat waiting): ONE SSE stream — a named "snapshot" frame
 * then unnamed frames — plus a bounded polling fallback after consecutive
 * stream errors. openSseStream()/runBoundedPoll() own the shared plumbing;
 * each panel keeps its tick body and its own state object (owner.es /
 * owner.errCount for the stream, owner.pollToken/pollTimer/pollStarted for
 * the fallback), so lifecycle semantics stay per-panel and identical. */

/**
 * Opens the SSE stream for one panel exactly once (owner.es guards: the
 * delivering stream is never restarted here). "snapshot" frames reach
 * onSnapshot, unnamed frames onFrame, both JSON-parsed (unparsable frames
 * are ignored). After `errLimit` consecutive errors the stream closes and
 * startPoll() takes over. Returns the stream's stopper (null when no
 * EventSource exists and the fallback was entered instead).
 */
function openSseStream(owner, path, { onSnapshot, onFrame, errLimit, startPoll }) {
  if (owner.es) return null; // already streaming
  if (typeof EventSource === "undefined") {
    startPoll(); // very old browser: poll instead
    return null;
  }
  owner.errCount = 0;
  const es = new EventSource(apiUrl(path)); // GET: open by design (no credentials)
  owner.es = es;
  es.onopen = () => {
    owner.errCount = 0; // successful (re)connection resets the failure streak
  };
  es.addEventListener("snapshot", (e) => {
    try {
      onSnapshot(JSON.parse(e.data));
    } catch {
      /* ignored frame */
    }
  });
  es.onmessage = (e) => {
    try {
      onFrame(JSON.parse(e.data));
    } catch {
      /* ignored frame */
    }
  };
  es.onerror = () => {
    if (!owner.es) return; // panel already moved on (e.g. waiting session ended)
    owner.errCount += 1;
    if (owner.errCount >= errLimit) {
      // Persistent failure: close the stream and fall back to polling
      stopSseStream(owner);
      startPoll();
    }
  };
  return () => stopSseStream(owner);
}

/** Closes a panel's SSE stream and clears its handle (idempotent). */
function stopSseStream(owner) {
  if (owner.es) {
    owner.es.close();
    owner.es = null;
  }
}

/** Clears a panel's fallback poller — in-flight tick results are discarded
 *  via the generation token (idempotent). */
function stopBoundedPoll(owner) {
  owner.pollToken = null;
  if (owner.pollTimer) {
    clearTimeout(owner.pollTimer);
    owner.pollTimer = null;
  }
}

/**
 * One bounded fallback poller per panel: tick(token) runs immediately and
 * every `ms`; true schedules the next round, false stops it (the tick body
 * stops the poll itself when it needs bookkeeping). The `maxMs` budget ends
 * the loop through the panel's own `onBound` deadline behavior. token seals
 * the in-flight results: stopBoundedPoll() invalidates them (a newer
 * fallback round supersedes the old one).
 */
function runBoundedPoll(owner, { ms, maxMs, onBound, tick }) {
  stopBoundedPoll(owner); // single fallback at a time
  owner.pollStarted = Date.now();
  const token = owner.pollStarted;
  owner.pollToken = token;
  const loop = async () => {
    if (owner.pollToken !== token) return;
    const again = await tick(token);
    // A tick that stopped the poll elsewhere meanwhile must not reschedule
    if (!again || owner.pollToken !== token) return;
    if (Date.now() - owner.pollStarted > maxMs) {
      stopBoundedPoll(owner);
      onBound?.();
      return;
    }
    owner.pollTimer = setTimeout(loop, ms);
  };
  loop();
}

/* ------------------------------ Activité de l'agent (workflow live) ------------------------------ */

/** Run-kind labels for the workflow run header. The public workflow log only
 *  ever carries "maintenance" and "chat" (the "nextgame" kind stays on the
 *  private /api/nextgame/workflow channel — no public label by design);
 *  anything else falls through kindLabel to the raw kind. */
const KIND_LABEL = { maintenance: "Mise à jour automatique", chat: "Discussion avec l'agent" };

/** Mutable live-workflow state; single owner of the EventSource, the fallback
 *  poller and the post-finish collapse timer (never duplicated — see
 *  startStream / startPollFallback / scheduleCollapse). */
const wf = {
  es: null,            // live SSE EventSource (null when closed)
  errCount: 0,         // consecutive SSE errors
  pollToken: null,     // fallback-polling generation token (null = stopped)
  pollTimer: null,
  pollStarted: 0,      // fallback start time (50 min bound)
  collapseTimer: null,
  live: false,         // live/finished view currently on screen
  run: null,           // last known run meta {runId, kind, startedAt, running}
  events: [],          // events of the current/last run
  lastTurn: null,      // turn of the last rendered toolCall (divider grouping)
};

function kindLabel(kind) {
  return KIND_LABEL[kind] ?? (kind == null ? "—" : String(kind));
}

/** "(0.8 s)" style duration, ms → human units; null when unknown. */
function fmtDuration(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)} s`;
  const mins = Math.floor(ms / 60000);
  return `${mins} min ${Math.round((ms % 60000) / 1000)} s`;
}

/** "14:05:32" (local, seconds precision) for run headers; null when the
 *  timestamp is absent/invalid. */
function formatTimeSeconds(iso) {
  const ms = timestampMs(iso);
  if (ms === null) return null;
  const d = new Date(ms);
  return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
}

/** One workflow event → one DOM node (or null for unknown types). Shared by
 *  live appends and full re-renders so both stay visually identical.
 *  turnCtx: {lastTurn} — caller-owned turn tracker (the wf state for appends,
 *  a local object for full renders); mutated when a toolCall is rendered. */
function buildEventNode(ev, turnCtx) {
  if (!ev || typeof ev !== "object") return null;
  switch (ev.type) {
    case "runStart": {
      const node = document.createElement("div");
      node.className = "wf-line wf-start";
      const time = formatTimeSeconds(ev.startedAt);
      node.innerHTML =
        `▶ Exécution <code>#${escapeHtml(String(ev.runId ?? ""))}</code>` +
        (time ? ` — démarrée à ${escapeHtml(time)}` : "");
      return node;
    }
    case "toolCall": {
      const frag = document.createDocumentFragment();
      const turn = typeof ev.turn === "number" ? ev.turn : null;
      // Group by turn: divider when the turn changes from the previous toolCall
      if (turn !== null && turnCtx.lastTurn !== null && turn !== turnCtx.lastTurn) {
        const divider = document.createElement("div");
        divider.className = "wf-line wf-divider";
        divider.textContent = `— tour ${turn} —`;
        frag.appendChild(divider);
      }
      const line = document.createElement("div");
      line.className = "wf-line wf-call";
      // tool name + args preview: monospace chip (both are API data — escaped)
      line.innerHTML =
        `<span class="wf-tool">${escapeHtml(String(ev.tool ?? ""))}(${escapeHtml(String(ev.argsPreview ?? ""))})</span>` +
        (turn !== null ? ` <span class="wf-turn">tour ${turn}</span>` : "");
      frag.appendChild(line);
      if (turn !== null) turnCtx.lastTurn = turn;
      return frag;
    }
    case "toolResult": {
      const ok = ev.ok === true;
      const mark = `<span class="${ok ? "wf-mark-ok" : "wf-mark-err"}">${ok ? "✓" : "✗"}</span>`;
      const name = `<span class="wf-toolname">${escapeHtml(String(ev.tool ?? ""))}</span>`;
      const dur = fmtDuration(ev.durationMs);
      const durHtml = dur ? ` <span class="wf-dur">(${escapeHtml(dur)})</span>` : "";
      const preview = typeof ev.preview === "string" ? ev.preview : "";
      if (preview.length > WORKFLOW_PREVIEW_MAX) {
        // Long outputs collapse: summary = first line (bounded), full content below
        const firstLine = preview.split("\n")[0];
        const summary = firstLine.length > 120 ? `${firstLine.slice(0, 120)} …` : firstLine;
        const node = document.createElement("details");
        node.className = "wf-line wf-result";
        node.innerHTML =
          `<summary>${mark} ${name}${durHtml} <span class="wf-preview">${escapeHtml(summary)}</span></summary>` +
          `<div class="wf-preview wf-preview-full">${escapeHtml(preview)}</div>`;
        return node;
      }
      const node = document.createElement("div");
      node.className = "wf-line wf-result";
      node.innerHTML = `${mark} ${name}${durHtml}${preview ? ` <span class="wf-preview">${escapeHtml(preview)}</span>` : ""}`;
      return node;
    }
    case "finalReply": {
      // Distinct block. Markdown form when the CDN stack is present (innerHTML
      // with sanitized+hardened HTML only); textContent keeps the no-raw-HTML
      // guarantee when it is not.
      const node = document.createElement("div");
      node.className = markdownEnabled() ? "wf-reply wf-reply-md" : "wf-reply";
      if (markdownEnabled()) {
        node.innerHTML = renderMarkdown(ev.text);
      } else {
        node.textContent = String(ev.text ?? "");
      }
      return node;
    }
    case "runFinished": {
      const node = document.createElement("div");
      node.className = "wf-line wf-finished";
      const dur = fmtDuration(ev.durationMs);
      if (ev.ok === true) {
        node.innerHTML = `<span class="wf-mark-ok">✔</span> Terminé${dur ? ` en ${escapeHtml(dur)}` : ""}`;
      } else if (ev.error === "timeout") {
        node.innerHTML = `<span class="wf-mark-warn">⏱</span> Interrompu (timeout)`;
      } else {
        node.innerHTML = `<span class="wf-mark-err">✖</span> Échec${ev.error != null ? ` : ${escapeHtml(String(ev.error))}` : ""}`;
      }
      return node;
    }
    case "eventsLagged": {
      const node = document.createElement("div");
      node.className = "wf-line wf-lagged";
      const dropped = Number(ev.dropped);
      node.textContent = `⚠ ${Number.isFinite(dropped) ? dropped : 0} événements manqués (flux ralenti)`;
      return node;
    }
    default:
      return null; // unknown event type: ignore defensively
  }
}

/** Live (or just-finished) view header: ▶/✔ + kind label + started time.
 *  A running header also carries the « Arrêter » stop button — POST
 *  /api/agent/stop for the run in flight (same-origin deploys only:
 *  REMOTE_MODE never renders it, the static site never POSTs). The button is
 *  re-rendered with every wholesale live view; the click is handled by event
 *  delegation on the activity zone (bound once, see setupStatic). */
function wfHeaderHtml(finished) {
  const run = wf.run || {};
  const kind = escapeHtml(kindLabel(run.kind));
  const started = formatTimeSeconds(run.startedAt);
  const stopBtn = !finished && !REMOTE_MODE
    ? ` <button type="button" id="agent-run-stop" class="agent-run-btn wf-stop-btn" title="Demande l'arrêt de l'exécution de l'agent en cours">Arrêter</button>`
    : "";
  return (
    `<div class="wf-header ${finished ? "finished" : "running"}">` +
    `<span class="wf-mark">${finished ? "✔" : "▶"}</span> ` +
    `<span class="wf-title">${escapeHtml(finished ? "Exécution terminée" : "Exécution en cours")}</span>` +
    ` <span class="wf-kind">— ${kind}</span>` +
    (started ? `<span class="wf-starttime">· démarrée à ${escapeHtml(started)}</span>` : "") +
    stopBtn +
    `</div>`
  );
}

/** Renders the live view (header + all known events); wholesale replace path
 *  used by snapshots and the fallback poller (dedupe-safe). */
function renderLiveView(finished = false) {
  const zone = document.getElementById("agent-activity");
  if (!zone) return;
  wf.live = true;
  zone.innerHTML = `${wfHeaderHtml(finished)}<div class="wf-events"></div>`;
  const list = zone.querySelector(".wf-events");
  const ctx = { lastTurn: null };
  for (const ev of wf.events) {
    const node = buildEventNode(ev, ctx);
    if (node) list.appendChild(node);
  }
  wf.lastTurn = ctx.lastTurn;
}

/** Swaps only the live header to its finished variant — the event list keeps
 *  its DOM (open <details> previews survive). */
function markLiveHeaderFinished() {
  const header = document.querySelector("#agent-activity .wf-header");
  if (header) header.outerHTML = wfHeaderHtml(true);
}

/** Appends one event to the live view; passes wf itself as the turn context so
 *  appends share the same divider state as full renders. */
function appendEvent(ev) {
  const list = document.querySelector("#agent-activity .wf-events");
  if (!list) return;
  const node = buildEventNode(ev, wf);
  if (node) list.appendChild(node);
}

/** Idle view: collapsed details of the last run (or the no-run-ever note).
 *  The summary derives from the most recent runStart in the buffer. */
function renderIdleView(events) {
  const zone = document.getElementById("agent-activity");
  if (!zone) return;
  wf.live = false;
  clearCollapse();
  const list = Array.isArray(events) ? events.filter((ev) => ev && typeof ev === "object") : [];
  if (list.length === 0) {
    zone.innerHTML = `<p class="wf-empty">Aucune exécution enregistrée depuis le démarrage du serveur.</p>`;
    return;
  }
  let runStart = null;
  for (const ev of list) {
    if (ev.type === "runStart") runStart = ev;
  }
  const runId = runStart?.runId ?? (wf.run?.runId ?? null);
  const startedAt = runStart?.startedAt ?? (wf.run?.startedAt ?? null);
  const parts = [];
  if (runId != null && String(runId) !== "") parts.push(`#${String(runId)}`);
  if (timestampMs(startedAt) !== null) parts.push(formatTimestamp(startedAt));
  const title = parts.length
    ? `Dernière exécution (${escapeHtml(parts.join(" · "))})`
    : "Dernière exécution";
  const details = document.createElement("details");
  details.className = "wf-idle";
  details.innerHTML = `<summary>${title}</summary><div class="wf-events"></div>`;
  const eventsEl = details.querySelector(".wf-events");
  const ctx = { lastTurn: null };
  for (const ev of list) {
    const node = buildEventNode(ev, ctx);
    if (node) eventsEl.appendChild(node);
  }
  wf.lastTurn = ctx.lastTurn;
  zone.innerHTML = "";
  zone.appendChild(details);
}

function clearCollapse() {
  if (wf.collapseTimer) {
    clearTimeout(wf.collapseTimer);
    wf.collapseTimer = null;
  }
}

/** runFinished → keep the finished live view for a grace period, then collapse
 *  into the idle details (a new run starting meanwhile cancels the collapse). */
function scheduleCollapse() {
  clearCollapse();
  wf.collapseTimer = setTimeout(() => {
    wf.collapseTimer = null;
    // A new run may have taken over during the grace window — never collapse then
    if (!wf.live || wf.run?.running) return;
    renderIdleView(wf.events);
  }, WORKFLOW_COLLAPSE_MS);
}

/** Enters the live view for a run (fresh buffer) and ensures the stream. */
function startLiveRun(runMeta, events) {
  clearCollapse();
  wf.live = true;
  wf.run = runMeta && typeof runMeta === "object" ? { ...runMeta } : null;
  wf.events = Array.isArray(events) ? events.slice() : [];
  renderLiveView(false);
  stopPollFallback();
  startStream();
}

/** Opens the SSE stream exactly once (guard covers repeated runs and snapshot
 *  reconnects — the delivering EventSource is never restarted here). */
function startStream() {
  if (wf.es) return;
  openSseStream(wf, WORKFLOW_STREAM_PATH, {
    onSnapshot,
    onFrame: handleLiveEvent,
    errLimit: WORKFLOW_ERR_LIMIT,
    startPoll: startPollFallback,
  });
}

function stopStream() {
  stopSseStream(wf);
}

/** Applies a workflow snapshot (from the SSE 'snapshot' frame or from a
 *  refreshWorkflow fetch): live view when a run is running, idle view otherwise. */
function onSnapshot(snap) {
  if (!snap || typeof snap !== "object") return;
  if (snap.run && snap.run.running) {
    wf.errCount = 0;
    startLiveRun(snap.run, snap.events); // wholesale replace — dedupe-safe
    return;
  }
  // No active run: idle view from the buffered events; stop all consumption
  stopStream();
  stopPollFallback();
  renderIdleView(Array.isArray(snap.events) ? snap.events : []);
}

/** Live frames: runStart switches to the live view; the rest append; runFinished
 *  ends the consumption (stream closed, collapse scheduled). */
function handleLiveEvent(ev) {
  if (!ev || typeof ev.type !== "string") return;
  switch (ev.type) {
    case "runStart":
      startLiveRun({ ...ev, running: true }, []);
      return;
    case "toolCall":
    case "toolResult":
    case "finalReply":
    case "eventsLagged":
      wf.events.push(ev);
      appendEvent(ev);
      return;
    case "runFinished":
      wf.events.push(ev);
      appendEvent(ev);
      wf.run = wf.run ? { ...wf.run, running: false } : null;
      markLiveHeaderFinished();
      stopStream(); // the run is over — stop consuming the stream
      stopPollFallback();
      scheduleCollapse();
      return;
    default:
      return; // unknown event type: ignore
  }
}

/** SSE fallback: poll the workflow snapshot every 2 s while a run is running
 *  (bounded at 50 min). Each tick replaces the view wholesale (dedupe-safe). */
function startPollFallback() {
  runBoundedPoll(wf, { ms: WORKFLOW_POLL_MS, maxMs: WORKFLOW_POLL_MAX_MS, tick: pollWorkflowTick });
}

async function pollWorkflowTick() {
  try {
    const res = await fetch(apiUrl(WORKFLOW_PATH));
    if (res.ok) {
      const snap = await res.json();
      if (snap && snap.run && snap.run.running) {
        wf.run = snap.run;
        wf.events = Array.isArray(snap.events) ? snap.events : [];
        renderLiveView(false);
      } else {
        // Run gone / finished while the stream was out
        wf.run = null;
        wf.events = Array.isArray(snap?.events) ? snap.events : [];
        stopPollFallback();
        renderIdleView(wf.events);
        return false;
      }
    }
  } catch {
    /* transient: keep polling until the bound */
  }
  return true;
}

function stopPollFallback() {
  stopBoundedPoll(wf);
}

/** Fetches the workflow snapshot and renders it. Used at bootstrap, right
 *  after a trigger (202), and when the status poller sees a run end. Gate:
 *  never fetches/shows for an unconfigured agent. */
async function refreshWorkflow() {
  if (!statusUI.agentConfigured) return false;
  try {
    const res = await fetch(apiUrl(WORKFLOW_PATH));
    if (!res.ok) return false;
    const snap = await res.json();
    const zone = document.getElementById("agent-activity");
    if (zone) zone.hidden = false;
    onSnapshot(snap);
    return true;
  } catch {
    return false;
  }
}

/** Bootstrap: fetch the snapshot once; failure (503 / network) keeps the block
 *  hidden — same silent rule as the agent pill. */
async function initAgentActivity() {
  const zone = document.getElementById("agent-activity");
  if (!zone) return;
  const ok = await refreshWorkflow();
  if (!ok) zone.hidden = true;
}

/* ------------------------------ Écran de l'agent (browser screenshot) ------------------------------ */

/** Mutable screen-panel state; single owner of the EventSource, the
 *  fallback poller, the lightbox overlay and its focus return (same
 *  single-owner pattern as wf). Named `screenPanel` rather than `screen` to
 *  avoid shadowing the platform's window.screen. */
const screenPanel = {
  es: null,          // live SSE EventSource (null when closed)
  errCount: 0,       // consecutive SSE errors → poll fallback
  pollToken: null,   // generation token of the fallback poller (null = stopped)
  pollTimer: null,
  pollStarted: 0,    // fallback start instant (bounded by WORKFLOW_POLL_MAX_MS)
  readopted: false,  // poll→stream hand-back: tried at most once per fallback round
  lastRenderedTs: null, // raw ts of the last successfully rendered frame (fresh-capture gate)
  lightbox: null,          // lazily created zoom overlay (null until first open)
  lightboxReturnFocus: null, // thumbnail to restore focus to on close
};

/** French "03/11/2026 15:05:32" for the frame caption (seconds matter —
 *  captures land seconds apart, while formatTimestamp carries minutes only);
 *  null when absent/invalid. */
const SCREEN_TS_FMT = new Intl.DateTimeFormat("fr-FR", { dateStyle: "short", timeStyle: "medium" });
function formatScreenTimestamp(iso) {
  const ms = timestampMs(iso);
  return ms === null ? null : SCREEN_TS_FMT.format(new Date(ms));
}

/** Read-only strip of the agent's open tabs, fed from the screen
 *  snapshot/stream `tabs` key: one chip per tab — « #N host » plus the
 *  truncated title — with the ACTIVE one highlighted. The capture and the
 *  screencast always come from the active tab, so the highlight moves as
 *  the agent switches: auto-follow is inherent, no click handlers by
 *  decision (switching stays the agent's privilege). Absent/empty key →
 *  the strip hides (older payload tolerance, no tabs open); per-chip
 *  malformed entries degrade silently (skipped, others still render). */
function renderScreenTabs(tabs) {
  const strip = document.getElementById("agent-screen-tabs");
  if (!strip) return;
  if (!Array.isArray(tabs) || tabs.length === 0) {
    strip.hidden = true;
    strip.innerHTML = "";
    return;
  }
  strip.hidden = false;
  strip.innerHTML = tabs.map((tab) => {
    if (!tab || typeof tab !== "object") return "";
    const id = typeof tab.id === "number" ? tab.id : null;
    const url = typeof tab.url === "string" ? tab.url : "";
    const title = typeof tab.title === "string" ? tab.title : "";
    // Chip label: #N + the URL host when parseable, else the plain url.
    let host = url;
    try {
      const parsed = new URL(url);
      if (parsed.hostname) host = parsed.hostname;
    } catch {
      /* opaque/empty url: keep the raw text */
    }
    const label = `#${id === null ? "?" : id} ${previewLine(host, 24)}`;
    const titleHtml = title
      ? ` <em>${escapeHtml(previewLine(title, 26))}</em>`
      : "";
    const tip = [title, url].filter(Boolean).join(" — ");
    const tipAttr = tip ? ` title="${escapeHtml(tip)}"` : "";
    const active = tab.active === true;
    return `<span role="listitem" class="screen-tab${active ? " active" : ""}"${tipAttr}>${escapeHtml(label)}${titleHtml}</span>`;
  }).filter(Boolean).join("");
}

/** Shows the status/placeholder line and hides image + caption — the degraded
 *  state (no capture yet, REMOTE_MODE or a persistent 503). */
function showScreenNote(text) {
  const note = document.getElementById("agent-screen-status");
  const img = document.getElementById("agent-screen-img");
  const caption = document.getElementById("agent-screen-caption");
  if (note) {
    note.textContent = text;
    note.hidden = false;
  }
  if (img) img.hidden = true;
  if (caption) caption.hidden = true;
}

/** One well-formed frame → view: image source + escaped caption (timestamp,
 *  title, url — empty parts omitted; url stays plain diagnostic text, no link)
 *  and the note line swaps to the capture. Unknown/invalid shapes are skipped
 *  defensively: the server retains the latest frame, so the last good view
 *  simply stays on screen. `opts.live` tells LIVE arrivals (unnamed SSE frame
 *  or poll-fallback tick) apart from the (re)connect snapshot — only live
 *  arrivals may auto-open the chat page's collapsed panel. */
function renderScreenFrame(frame, opts) {
  const img = document.getElementById("agent-screen-img");
  if (!img) return;
  if (!frame || typeof frame !== "object"
      || typeof frame.image !== "string" || !frame.image.startsWith("data:image/")) {
    return;
  }
  img.src = frame.image;
  img.hidden = false;
  // Click-to-zoom affordance: the lightbox opens from this thumbnail (mouse
  // click or Enter/Space once the img is a focusable pseudo-button).
  img.tabIndex = 0;
  img.setAttribute("role", "button");
  const title = typeof frame.title === "string" ? frame.title : "";
  const url = typeof frame.url === "string" ? frame.url : "";
  const ts = formatScreenTimestamp(frame.ts);
  // Caption: label line first, page title after it, url on its own line, the
  // zoom hint last — all dynamic values escaped (title/url are external page
  // data)
  let html = "";
  if (ts) html += `Capture : ${escapeHtml(ts)}`;
  if (title) html += `${html ? " — " : ""}${escapeHtml(title)}`;
  if (url) html += `<span class="agent-screen-url">${escapeHtml(url)}</span>`;
  html += `<span class="agent-screen-hint">Cliquer pour agrandir</span>`;
  const caption = document.getElementById("agent-screen-caption");
  if (caption) {
    caption.innerHTML = html;
    caption.hidden = !html;
  }
  const note = document.getElementById("agent-screen-status");
  if (note) note.hidden = true; // a displayed capture replaces the placeholder

  // Auto-open on genuinely NEW live captures (chat page's collapsible panel):
  // only a LIVE arrival (opts.live) whose ts differs from the last rendered
  // frame's re-opens a collapsed panel — the connect snapshot never auto-opens
  // (an old capture from a previous run is not "new") and an identical ts
  // (repeated poll ticks without a fresh capture) cannot re-open a manually
  // collapsed one. Only successful renders move the tracker: skipped and
  // invalid shapes returned above. The wrapper is absent on the /agent page —
  // null-guarded no-op there.
  const fresh = frame.ts !== screenPanel.lastRenderedTs;
  screenPanel.lastRenderedTs = frame.ts;
  if (opts && opts.live && fresh) {
    const wrap = document.getElementById("agent-screen-wrap");
    if (wrap && !wrap.open) wrap.open = true;
  }
  // Takeover: pin the pending drag-start marker back onto the same frame
  // coordinates after a fresh capture replaced the displayed image.
  repositionTakeoverMarker();
}

/** One unnamed stream frame: a combined {frame, tabs} payload per capture
 *  (or tabs-only refresh). The lagged marker and any unknown shape are
 *  skipped defensively (like the workflow renderer) — the next capture
 *  re-syncs the view. The frame may be `null` on tabs-only refreshes: the
 *  strip updates, the retained view stays. */
function onScreenFrameMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "eventsLagged") return;
  renderScreenFrame(msg.frame, { live: true }); // unnamed SSE frame = live capture
  renderScreenTabs(msg.tabs);
}

/** (Re)connect snapshot, never a live arrival → never auto-opens (only the
 *  frame/tabs render; identical-ts repeats stay silent via the tracker). */
function onScreenSnapshot(snap) {
  if (snap && typeof snap === "object") {
    renderScreenFrame(snap.frame, { live: false });
    renderScreenTabs(snap.tabs);
  }
}

/** Opens the SSE stream exactly once (single-owner guard, mirrored from
 *  startStream): named snapshot event → frame-or-null render; unnamed events →
 *  one frame per capture; persistent errors → poll fallback. */
function startScreenStream() {
  if (screenPanel.es) return;
  openSseStream(screenPanel, SCREEN_STREAM_PATH, {
    onSnapshot: onScreenSnapshot,
    onFrame: onScreenFrameMessage,
    errLimit: WORKFLOW_ERR_LIMIT,
    startPoll: startScreenPollFallback,
  });
}

function stopScreenStream() {
  stopSseStream(screenPanel);
}

function stopScreenPollFallback() {
  stopBoundedPoll(screenPanel);
}

/** SSE fallback: poll the snapshot endpoint at the workflow fallback cadence
 *  (same 2 s tick, same 50 min bound). Screenshot frames can arrive at any
 *  later time (unlike a workflow run), so one hand-back to the stream is
 *  attempted on the first healthy reply — a still-broken stream re-enters the
 *  fallback after WORKFLOW_ERR_LIMIT errors and then keeps polling (no
 *  reconnect spam). Without any EventSource support the hand-back never
 *  happens: the poll simply runs its full bound. A 503 means the agent got
 *  unconfigured mid-session: a stable server state → degraded note, polling
 *  stops. */
function startScreenPollFallback() {
  screenPanel.readopted = false;
  runBoundedPoll(screenPanel, { ms: WORKFLOW_POLL_MS, maxMs: WORKFLOW_POLL_MAX_MS, tick: pollScreenTick });
}

async function pollScreenTick() {
  try {
    const res = await fetch(apiUrl(SCREEN_PATH));
    if (res.ok) {
      const snap = await res.json();
      // Poll tick = live arrival (may auto-open); identical-ts repeats of
      // the same capture stay silent via the tracker inside renderScreenFrame
      if (snap && typeof snap === "object") {
        renderScreenFrame(snap.frame, { live: true });
        renderScreenTabs(snap.tabs);
      }
      if (!screenPanel.readopted && typeof EventSource !== "undefined") {
        // First healthy reply: hand consumption back to the stream. Only
        // when EventSource exists at all — without it the stream can never
        // start and the hand-back would re-enter this fallback instantly
        // (runaway fetch loop); the poll keeps its cadence and bound.
        screenPanel.readopted = true;
        stopScreenPollFallback();
        startScreenStream();
        return false;
      }
    } else if (res.status === 503) {
      stopScreenPollFallback();
      showScreenNote("Écran de l'agent indisponible — agent non configuré.");
      return false;
    }
  } catch {
    /* transient: keep polling until the bound */
  }
  return true;
}

/** Bootstrap (same gate as #agent-activity — see init): unhide the panel, show
 *  the placeholder, then open the stream (its snapshot frame carries the last
 *  capture). REMOTE_MODE short-circuits FIRST: the screenshot endpoints are
 *  same-origin only by design (no CORS header, no auth token client-side), so
 *  a static deploy degrades to a note and never connects. */
function initAgentScreen() {
  const block = document.getElementById("agent-screen");
  if (!block) return;
  // Static deploy of a live, configured API: explain why no stream is possible
  // here. Every other unconfigured case keeps the panel hidden (same rule as
  // the workflow block).
  if (REMOTE_MODE) {
    if (statusUI.agentConfigured) {
      block.hidden = false;
      showScreenNote("Écran de l'agent : disponible uniquement sur le serveur dynamique (VPS).");
    }
    return;
  }
  if (!statusUI.agentConfigured) return;
  block.hidden = false;
  showScreenNote("Aucune capture pour le moment — l'agent n'a pas encore navigué.");
  bindScreenLightbox();
  startScreenStream();
  initAgentTakeover(); // « Prendre la main » over the viewer (same-origin only)
}

/* -------- Screen lightbox (click-to-zoom of the agent screen viewer) -------- */

/** Shared by the /agent panel and the /chat <details> panel (the same
 *  #agent-screen-img): clicking a DISPLAYED frame opens a full-screen overlay
 *  with the current frame at native size (object-fit: contain), the panel
 *  caption reused in the footer and a × close. Closes on Escape, a backdrop
 *  click and the × button. Purely presentational: the overlay DOM is created
 *  lazily once (no chat/agent.html change needed), its payload is reset on
 *  close. */

/** Builds the overlay once and keeps it hidden; returns the root. */
function ensureScreenLightbox() {
  if (screenPanel.lightbox) return screenPanel.lightbox;
  const overlay = document.createElement("div");
  overlay.className = "screen-lightbox";
  overlay.hidden = true;
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-label", "Capture d'écran agrandie");
  overlay.innerHTML =
    '<div class="screen-lightbox-backdrop"></div>' +
    '<figure class="screen-lightbox-figure">' +
    '<img class="screen-lightbox-img" alt="Capture d\'écran du navigateur de l\'agent en taille réelle">' +
    '<figcaption class="screen-lightbox-caption"></figcaption>' +
    '</figure>' +
    '<button type="button" class="screen-lightbox-close" aria-label="Fermer">✕</button>';
  document.body.appendChild(overlay);
  overlay.querySelector(".screen-lightbox-backdrop").addEventListener("click", closeScreenLightbox);
  overlay.querySelector(".screen-lightbox-close").addEventListener("click", closeScreenLightbox);
  screenPanel.lightbox = overlay;
  return overlay;
}

/** Escape closes the overlay; the listener lives only while it is open. */
function onScreenLightboxKeydown(e) {
  if (e.key === "Escape") {
    e.preventDefault();
    closeScreenLightbox();
  }
}

/** Opens the overlay with the CURRENT panel frame — a no-op when the panel
 *  shows no frame (thumbnail hidden / no payload) or when the takeover is
 *  ACTIVE (frame clicks drive the agent's browser instead of zooming; the
 *  Enter/Space pseudo-button path is covered by the same guard). The panel
 *  caption is reused in the footer (minus the zoom hint). Focus moves to the
 *  close button and returns to the opening thumbnail on close. */
function openScreenLightbox() {
  const img = document.getElementById("agent-screen-img");
  if (takeover.active) return;
  if (!img || img.hidden || !img.src || !img.src.startsWith("data:image/")) return;
  const overlay = ensureScreenLightbox();
  const view = overlay.querySelector(".screen-lightbox-img");
  view.src = img.src;
  // Caption copy: strip the « Cliquer pour agrandir » hint (nonsensical in
  // the zoom view); the html was built escaped by this same code path.
  const caption = document.getElementById("agent-screen-caption");
  let captionHtml = "";
  if (caption && !caption.hidden) {
    const clone = caption.cloneNode(true);
    clone.querySelectorAll(".agent-screen-hint").forEach((el) => el.remove());
    captionHtml = clone.innerHTML;
  }
  overlay.querySelector(".screen-lightbox-caption").innerHTML = captionHtml;
  screenPanel.lightboxReturnFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : img;
  overlay.hidden = false;
  // Scroll lock while the overlay is up (same pattern as html.nav-open)
  document.documentElement.classList.add("screen-lightbox-open");
  document.addEventListener("keydown", onScreenLightboxKeydown);
  overlay.querySelector(".screen-lightbox-close").focus();
}

/** Closes the overlay and clears its payload (a stale frame must not flash
 *  on a later open), then restores the focus. */
function closeScreenLightbox() {
  const lightbox = screenPanel.lightbox;
  if (!lightbox || lightbox.hidden) return;
  lightbox.hidden = true;
  document.documentElement.classList.remove("screen-lightbox-open");
  const view = lightbox.querySelector(".screen-lightbox-img");
  if (view) view.removeAttribute("src");
  const caption = lightbox.querySelector(".screen-lightbox-caption");
  if (caption) caption.innerHTML = "";
  document.removeEventListener("keydown", onScreenLightboxKeydown);
  const back = screenPanel.lightboxReturnFocus;
  if (back && document.contains(back)) back.focus();
  screenPanel.lightboxReturnFocus = null;
}

/** One-time bindings on the shared thumbnail: click opens, Enter/Space on the
 *  focused pseudo-button too (mirroring a native button). */
function bindScreenLightbox() {
  const img = document.getElementById("agent-screen-img");
  if (!img || img.dataset.lightboxBound) return;
  img.dataset.lightboxBound = "1";
  img.addEventListener("click", openScreenLightbox);
  img.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openScreenLightbox();
    }
  });
}

/* -------- Prise en main (operator takeover over the shared viewer) -------- */

/** One input at a time to the agent's browser through
 *  POST /api/agent/browser/input (goto / click / drag / type / key /
 *  reload). The viewer frame is the mapping surface: its NATURAL size is
 *  the page content area, so a displayed pixel IS a viewport CSS pixel — the server
 *  guarantees that 1:1 (see AGENTS.md, browser screen capture). Active only
 *  same-origin (initAgentTakeover runs from initAgentScreen, which never
 *  connects on a static deploy); a run-active server refuses every input
 *  with 409, surfaced as a status line. */
const takeover = {
  active: false,    // « Prendre la main » engaged (frame clicks are inputs)
  dragStart: null,  // pending drag start, in frame-space pixels {x, y}
};

function takeoverToggle() {
  return document.getElementById("agent-takeover-toggle");
}

function setTakeoverStatus(text) {
  const el = document.getElementById("agent-takeover-status");
  if (el) el.textContent = text;
}

/** One-time bindings + toggle reveal; runs ONLY on same-origin, configured
 *  deploys (initAgentScreen short-circuits in REMOTE_MODE / unconfigured
 *  before calling this). Both pages share the exact ids. */
function initAgentTakeover() {
  const block = document.getElementById("agent-screen");
  const toggle = takeoverToggle();
  if (!block || !toggle || block.dataset.takeoverBound) return;
  block.dataset.takeoverBound = "1";
  const wrap = document.getElementById("agent-takeover");
  if (wrap) wrap.hidden = false;
  toggle.hidden = false;
  toggle.addEventListener("click", () => {
    if (takeover.active) exitAgentTakeover();
    else enterAgentTakeover();
  });
  const img = document.getElementById("agent-screen-img");
  if (img) img.addEventListener("click", onTakeoverFrameClick);
  const go = document.getElementById("agent-takeover-go");
  if (go) go.addEventListener("click", sendTakeoverGoto);
  const typeBtn = document.getElementById("agent-takeover-type");
  if (typeBtn) typeBtn.addEventListener("click", sendTakeoverType);
  const refreshBtn = document.getElementById("agent-takeover-refresh");
  if (refreshBtn) {
    refreshBtn.addEventListener("click", () =>
      sendTakeoverInput({ kind: "reload" }),
    );
  }
  document
    .querySelectorAll("#agent-screen [data-takeover-key]")
    .forEach((btn) => {
      btn.addEventListener("click", () =>
        sendTakeoverInput({ kind: "key", key: btn.dataset.takeoverKey }),
      );
    });
}

function enterAgentTakeover() {
  const controls = document.getElementById("agent-takeover-controls");
  const img = document.getElementById("agent-screen-img");
  const toggle = takeoverToggle();
  takeover.active = true;
  if (toggle) {
    toggle.textContent = "Rendre la main";
    toggle.setAttribute("aria-pressed", "true");
  }
  if (controls) controls.hidden = false;
  if (img) img.classList.add("agent-screen-takeover");
  setTakeoverStatus(
    "Clic : cliquer à cet endroit. Maj+clic : premier point d'un glisser, puis clic à l'arrivée.",
  );
  const first = document.getElementById("agent-takeover-url");
  if (first) first.focus();
}

/** Disengage everything: controls, pending drag marker, cursor, wording. */
function exitAgentTakeover() {
  const controls = document.getElementById("agent-takeover-controls");
  const img = document.getElementById("agent-screen-img");
  const toggle = takeoverToggle();
  takeover.active = false;
  takeover.dragStart = null;
  hideTakeoverMarker();
  if (toggle) {
    toggle.textContent = "Prendre la main";
    toggle.setAttribute("aria-pressed", "false");
  }
  if (controls) controls.hidden = true;
  if (img) img.classList.remove("agent-screen-takeover");
  setTakeoverStatus("");
}

/** displayed click → frame-space pixel: read the frame's NATURAL size (not
 *  the CSS size) so the mapping stays exact at any displayed scale; tiny
 *  misses clamp to the frame bounds instead of a confusing dead zone. */
function framePixel(img, event) {
  const naturalW = img.naturalWidth;
  const naturalH = img.naturalHeight;
  if (!naturalW || !naturalH) return null;
  const rect = img.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  const x = Math.round(((event.clientX - rect.left) * naturalW) / rect.width);
  const y = Math.round(((event.clientY - rect.top) * naturalH) / rect.height);
  return {
    x: Math.min(naturalW - 1, Math.max(0, x)),
    y: Math.min(naturalH - 1, Math.max(0, y)),
  };
}

/** Frame click routing (one listener, gated on the active flag — inactive
 *  clicks keep opening the lightbox). Plain click = immediate click; a
 *  pending drag start turns the next plain click into the drag end;
 *  Shift+click (re)moves the start point. */
function onTakeoverFrameClick(event) {
  if (!takeover.active) return; // inactive: the lightbox handler takes it
  event.preventDefault();
  const img = event.currentTarget;
  const at = framePixel(img, event);
  if (!at) return;
  if (event.shiftKey) {
    takeover.dragStart = at;
    showTakeoverMarker(at);
    setTakeoverStatus(
      `Départ du glisser : (${at.x}, ${at.y}) — cliquez à l'arrivée.`,
    );
  } else if (takeover.dragStart) {
    const start = takeover.dragStart;
    takeover.dragStart = null;
    hideTakeoverMarker();
    sendTakeoverInput({
      kind: "drag",
      x1: start.x,
      y1: start.y,
      x2: at.x,
      y2: at.y,
    });
  } else {
    sendTakeoverInput({ kind: "click", x: at.x, y: at.y });
  }
}

/* Pending drag-start marker: an absolutely positioned dot inside
   #agent-screen (position:relative via CSS), placed relative to the img's
   box so it follows the displayed size, not the frame size. */

function ensureTakeoverMarker() {
  let marker = document.getElementById("agent-takeover-marker");
  if (!marker) {
    marker = document.createElement("div");
    marker.id = "agent-takeover-marker";
    marker.hidden = true;
    const block = document.getElementById("agent-screen");
    if (block) block.appendChild(marker);
  }
  return marker;
}

function showTakeoverMarker(at) {
  const marker = ensureTakeoverMarker();
  const img = document.getElementById("agent-screen-img");
  if (!img || !img.naturalWidth || !img.naturalHeight) return marker;
  const scaleX = img.offsetWidth / img.naturalWidth;
  const scaleY = img.offsetHeight / img.naturalHeight;
  // offsetLeft/offsetTop are relative to the .agent-screen block (its
  // position:relative makes it the offsetParent).
  marker.style.left = `${img.offsetLeft + at.x * scaleX}px`;
  marker.style.top = `${img.offsetTop + at.y * scaleY}px`;
  marker.hidden = false;
  return marker;
}

function hideTakeoverMarker() {
  const marker = document.getElementById("agent-takeover-marker");
  if (marker) marker.hidden = true;
}

/** Fresh captures replace the displayed image: keep the pending drag start
 *  pinned to the SAME frame coordinates (called from renderScreenFrame). */
function repositionTakeoverMarker() {
  if (!takeover.active || !takeover.dragStart) return;
  showTakeoverMarker(takeover.dragStart);
}

/* Takeover controls + POST plumbing. */

function sendTakeoverGoto() {
  const field = document.getElementById("agent-takeover-url");
  if (!field) return;
  const url = field.value.trim();
  if (!url) {
    setTakeoverStatus("Entrez une URL d'abord.");
    field.focus();
    return;
  }
  sendTakeoverInput({ kind: "goto", url });
}

function sendTakeoverType() {
  const field = document.getElementById("agent-takeover-text");
  if (!field) return;
  // Raw value on purpose: leading/trailing spaces are meaningful input.
  const text = field.value;
  if (!text) {
    setTakeoverStatus("Entrez un texte d'abord.");
    field.focus();
    return;
  }
  sendTakeoverInput({ kind: "type", text });
}

/** One POST /api/agent/browser/input + its French status lines (409 /
 *  400 / 401 / 503 / network), then nothing more: a succeeding frame
 *  refresh and capture arrive through the screen SSE stream naturally. The
 *  takeover keeps its own operator-facing status vocabulary (its statuses
 *  read differently from the agent-page POSTs): the 409/503/401 lines flow
 *  through describeStatus() with takeover-local strings, while the generic
 *  400+ line stays hand-written — the takeover prefixes the server's error
 *  detail where describeStatus's passthrough would surface it bare. The
 *  request shape and the network-failure prefix remain shared. */
async function sendTakeoverInput(payload) {
  setTakeoverStatus("Envoi…");
  const res = await postJson(SCREEN_INPUT_PATH, payload);
  if (res.networkError) {
    setTakeoverStatus(serverUnreachableMsg("(prise en main refusée)", { sep: " " }));
    return;
  }
  if (res.ok) {
    const data = res.body;
    switch (payload.kind) {
      case "goto": {
        const url = data && typeof data.url === "string" ? data.url : "";
        setTakeoverStatus(url ? `Page ouverte : ${url}` : "Navigation envoyée.");
        break;
      }
      case "reload": {
        const url = data && typeof data.url === "string" ? data.url : "";
        setTakeoverStatus(url ? `Page rechargée : ${url}` : "Rechargement envoyé.");
        break;
      }
      case "click":
        setTakeoverStatus(`Clic envoyé (${payload.x}, ${payload.y}).`);
        break;
      case "drag":
        setTakeoverStatus(
          `Glisser envoyé : (${payload.x1}, ${payload.y1}) → (${payload.x2}, ${payload.y2}).`,
        );
        break;
      case "type":
        setTakeoverStatus("Texte saisi.");
        break;
      case "key":
        setTakeoverStatus("Touche envoyée.");
        break;
      default:
        setTakeoverStatus("Saisie envoyée.");
    }
    return;
  }
  if (res.status === 409 || res.status === 503 || res.status === 401) {
    setTakeoverStatus(describeStatus(res, {
      unauthorized: "Autorisation refusée (jeton requis).",
      busy: "Run actif — reprends après la fin du run.",
      unavailable: "Navigateur indisponible — agent non configuré.",
      // Required by describeStatus but unreachable here: the guard above
      // leaves only the three statuses, each with its own spec line.
      fail: (s) => `Échec de la saisie (${s}) : HTTP ${s}`,
    }));
  } else {
    // Hand-written on purpose: this line composes the takeover's own prefix
    // with the server's error detail, while describeStatus's passthrough
    // would surface the detail bare (and fail() cannot read the body).
    const data = res.body;
    const detail =
      data && typeof data.error === "string" ? data.error : `HTTP ${res.status}`;
    setTakeoverStatus(`Échec de la saisie (${res.status}) : ${detail}`);
  }
}

/* ------------------------------ Agent status pill ------------------------------ */

/** Small header pill: last/next automatic update, orange on error, grey when
 *  unconfigured, pulsing while running. Never renders on status failure. */
function renderAgentPill(status) {
  const pill = document.getElementById("agent-pill");
  if (!pill) return false;
  if (!status || !status.agent) {
    pill.hidden = true;
    return false;
  }
  statusUI.agentConfigured = Boolean(status.agent.configured);
  const agent = status.agent;
  pill.hidden = false;
  pill.className = "agent-pill";
  pill.removeAttribute("title");

  if (!agent.configured) {
    pill.classList.add("idle");
    pill.innerHTML = `<span class="pill-dot"></span>Agent : non configuré`;
  } else {
    const lastMs = agent.lastRunAt ? timestampMs(agent.lastRunAt) : null;
    const nextMs = agent.nextRunAt ? timestampMs(agent.nextRunAt) : null;
    // lastRunAt is in the past (sign −1), nextRunAt in the future (sign +1)
    const parts = [];
    if (lastMs !== null) parts.push(`dernière ${relativeTimestamp(Date.now() - lastMs, -1)}`);
    if (nextMs !== null) parts.push(`prochaine ${relativeTimestamp(nextMs - Date.now(), +1)}`);

    if (agent.running) {
      pill.classList.add("run");
      pill.innerHTML = `<span class="pill-dot"></span>Exécution en cours…`;
    } else {
      const errored =
        agent.lastRunOutcome === "error" ||
        agent.lastRunOutcome === "timeout" ||
        agent.lastRunOutcome === "stopped";
      if (errored) pill.classList.add("err");
      if (errored && agent.lastRunSummary) {
        pill.setAttribute("title", agent.lastRunSummary);
        pill.setAttribute("aria-label", "Statut de la mise à jour automatique : " + agent.lastRunSummary);
      }
      pill.innerHTML = `<span class="pill-dot"></span>${escapeHtml(`Mise à jour auto : ${parts.length > 0 ? parts.join(" · ") : "en attente"}`)}`;
      if (!errored) pill.classList.add("ok");
    }
    if (agent.chromiumFound === false) {
      pill.appendChild(Object.assign(document.createElement("span"), {
        className: "pill-warn",
        textContent: "⚠",
        title: "Navigateur Chromium introuvable — outils de navigation désactivés",
      }));
    }
  }
  return true;
}

/**
 * One shared render fan-out behind every /api/status answer: the pill and
 * every dependent block (run button, schedule editor, nextgame editor, browser
 * reset block, tracker card, history visibility). `status` is the fresh
 * payload on success; null after a failed fetch — the pill hides and the
 * blocks re-render from the last known payload (statusUI.lastAgentStatus), the same
 * values the failure paths always passed on.
 */
function renderStatusDerived(status) {
  const known = status ?? statusUI.lastAgentStatus;
  if (status) statusUI.lastAgentStatus = status;
  renderAgentPill(status);
  updateRunButtonVisibility(known);
  renderScheduleEditor(known);
  renderNextGameScheduleEditor();
  renderBrowserClearBlock(known);
  renderNextGame();
  syncHistoryVisibility();
}

/** Fetch /api/status once; on failure the pill simply stays hidden (no error
 *  box). The run button is re-evaluated from the last known status so a failed
 *  fetch never leaves it stuck disabled mid-run outside the poller. */
async function loadAgentStatus() {
  let status = null;
  try {
    const res = await fetch(apiUrl("/api/status"));
    if (res.ok) status = await res.json();
  } catch {
    /* network error: status stays null */
  }
  if (status) {
    renderStatusDerived(status);
    return status;
  }
  markApiUnavailable(); // network error or non-OK: treat the API as unreachable
  renderStatusDerived(null);
  return null;
}

/** "Lancer la mise à jour": visible only when the agent is configured. On a
 *  static deploy (REMOTE_MODE) the trigger is never shown at all — the site
 *  carries no auth token, updates are launched VPS-side (scheduler / curl). */
function updateRunButtonVisibility(status) {
  const btn = document.getElementById("agent-update-btn");
  if (!btn) return;
  if (REMOTE_MODE) {
    btn.hidden = true;
    return;
  }
  if (status && status.agent && status.agent.configured) {
    btn.hidden = false;
    btn.disabled = Boolean(status.agent.running);
    btn.textContent = status.agent.running ? "Exécution en cours…" : "Lancer la mise à jour";
  } else {
    btn.hidden = true;
  }
}

function showAgentMessage(msg) {
  const el = document.getElementById("agent-msg");
  if (el) el.textContent = msg;
}

/** POST /api/agent/update → 202 {runId} (then poll), 409/503 → inline French message. */
async function triggerAgentUpdate() {
  const btn = document.getElementById("agent-update-btn");
  if (btn) btn.disabled = true;
  showAgentMessage("");
  const res = await postJson(AGENT_UPDATE_PATH);
  if (res.status === 202) {
    if (btn) btn.textContent = "Exécution en cours…";
    renderPollingPill();
    showAgentMessage("Mise à jour lancée.");
    pollAgentStatus();
    void refreshWorkflow(); // open the live activity view for the new run
    return;
  }
  showAgentMessage(describeStatus(res, {
    network: serverUnreachableMsg("mise à jour non lancée"),
    busy: "Une mise à jour est déjà en cours.",
    unavailable: AGENT_UNAVAILABLE_MSG,
    fail: (s) => `Échec du lancement (code HTTP ${s}).`,
  }));
  if (btn) btn.disabled = false; // only reached on failure: 202 keeps it disabled while polling
}

/** « Arrêter » (workflow panel of the /agent page): POST /api/agent/stop for
 *  the run shown in the live header — same POST and status lines as the
 *  chat-page stop, surfaced in the section header's inline message. Only
 *  reachable on same-origin deploys (the button is not rendered under
 *  REMOTE_MODE; the delegation binding is agent-page-only too). */
async function stopAgentRun() {
  showAgentMessage("");
  const res = await postJson(AGENT_STOP_PATH);
  if (res.ok) {
    showAgentMessage(
      res.body && res.body.stopped
        ? "Arrêt demandé — l'exécution va s'interrompre."
        : "L'exécution s'est déjà terminée.",
    );
    return;
  }
  showAgentMessage(describeStatus(res, {
    network: serverUnreachableMsg("arrêt non envoyé"),
    auth: "l'arrêt",
    fail: (s) => `Échec de l'arrêt (code HTTP ${s}).`,
  }));
}

/** Optimistic pill state between the 202 and the first poll. */
function renderPollingPill() {
  const pill = document.getElementById("agent-pill");
  if (!pill) return;
  pill.hidden = false;
  pill.className = "agent-pill run";
  pill.removeAttribute("title");
  pill.innerHTML = `<span class="pill-dot"></span>Exécution en cours…`;
}

/** Generation token of the run poller (the same {token} shape the SSE
 *  fallback pollers use): a newer poll supersedes the previous one. */
const statusPoll = { token: null };

/** Poll /api/status while the agent runs (≤ AGENT_POLL_MAX_MS); afterwards
 *  reload /api/data + /api/history and refresh the pill.
 *
 *  Control flow rules:
 *  - Only an explicit `running === false` from a well-formed status ends the
 *    loop (run finished). A non-OK reply, a network error or a malformed
 *    payload keeps the loop going: the run may still be going server-side.
 *  - On such failures the pill and button keep their last known state (run
 *    state) instead of flickering to hidden. */
function pollAgentStatus() {
  const started = Date.now();
  statusPoll.token = started;
  const tick = async () => {
    if (statusPoll.token !== started) return;
    try {
      const res = await fetch(apiUrl("/api/status"));
      if (res.ok) {
        const status = await res.json();
        // A well-formed payload only: anything else is transient — the pill,
        // button and running state keep their last known values.
        if (status && status.agent) {
          renderStatusDerived(status);
          if (status.agent.running === false) {
            // Run confirmed finished by the server: refresh what it can change
            await refreshData();
            await loadHistory();
            await refreshWorkflow(); // sync the activity block once with the end state
            return;
          }
        }
      }
    } catch {
      // network error or non-JSON body: keep polling until the deadline
    }
    if (Date.now() - started > AGENT_POLL_MAX_MS) {
      // Sane state at the deadline: one last status fetch (freshest pill and
      // history), then re-enable the button so the user can retry — a retry
      // POST is safe because the server answers 409 while a run is still live.
      await loadAgentStatus();
      if (statusUI.lastAgentStatus?.agent && statusUI.lastAgentStatus.agent.running === false) {
        // Confirmed finished after all: plain confirmation, data refresh below
        showAgentMessage("Mise à jour terminée.");
        await refreshData();
        await loadHistory();
        await refreshWorkflow(); // sync the activity block once with the end state
      } else {
        showAgentMessage("L'exécution prend plus de temps que prévu — rechargez la page pour voir le résultat.");
      }
      const btn = document.getElementById("agent-update-btn");
      if (btn) {
        btn.disabled = false;
        btn.textContent = "Lancer la mise à jour";
      }
      return;
    }
    setTimeout(tick, AGENT_POLL_MS);
  };
  setTimeout(tick, AGENT_POLL_MS);
}

/* ------------------------------ Planification (weekday schedule editor) ------------------------------ */

/** Schedule-editor UI state: scheduleRendered is the last server-side
 *  schedule rendered into the editor (normalized shape — see
 *  normalizeSchedule): the baseline of the unsaved-edit pin. A status poll
 *  re-rendering the SAME values must not wipe edits mid-selection (the
 *  poller re-evaluates this every 5 s while a run is going); a genuinely
 *  CHANGED server schedule (a save landing, an operator CLI flag, another
 *  tab) releases the pin. null = nothing rendered yet / baseline reset. */
const scheduleUI = { rendered: null };

/** Normalizes a raw agent.schedule to the editor's selection shape
 *  ({disabled: bool, days: [chip codes], time: "HH:MM"}) — days intersected
 *  with the real chips (an unknown tag could never be represented in the DOM
 *  and would stick the pin forever) — or null when the payload is not
 *  renderable (absent object, bad time format): the block then stays hidden,
 *  no schedule value is ever invented client-side. */
function normalizeSchedule(block, schedule) {
  if (!schedule || typeof schedule !== "object" || !Array.isArray(schedule.days)) return null;
  if (typeof schedule.time !== "string" || !/^\d{2}:\d{2}$/.test(schedule.time)) return null;
  const wanted = new Set(schedule.days.filter((d) => typeof d === "string"));
  const days = [...block.querySelectorAll(".schedule-chip[data-day]")]
    .filter((chip) => wanted.has(chip.dataset.day))
    .map((chip) => chip.dataset.day);
  return { disabled: schedule.disabled === true, days, time: schedule.time };
}

/** Value equality of two normalized schedules (days compared as a set — the
 *  DOM order is fixed, but the comparison must not depend on it). */
function schedulesEqual(a, b) {
  if (!a || !b) return false;
  if (a.disabled !== b.disabled || a.time !== b.time) return false;
  if (a.days.length !== b.days.length) return false;
  const set = new Set(b.days);
  return a.days.every((d) => set.has(d));
}

/** Renders the schedule editor from a /api/status payload — same call sites
 *  and REMOTE_MODE rule as updateRunButtonVisibility. Visible only same-origin,
 *  for a configured agent AND with well-formed agent.schedule data (an older
 *  server keeps the block hidden; the current values always come from
 *  /api/status, never invented client-side). Overwrite rules: server truth is
 *  written whenever it differs from the last-rendered baseline, or when the
 *  editor already matches it; an identical re-render (poll noise) is skipped
 *  while the editor holds UNSAVED EDITS. A completed save releases everything
 *  by value: success → the fresh /api/status differs from the baseline (or the
 *  selection already equals it) → the saved state re-renders; failure → no pin
 *  state is created, the refused selection stays until the user or the server
 *  changes it. */
function renderScheduleEditor(status) {
  const block = document.getElementById("schedule-block");
  if (!block) return;
  if (REMOTE_MODE) {
    // Static deploy: the site never POSTs (no auth token) — never shows
    block.hidden = true;
    scheduleUI.rendered = null;
    return;
  }
  const server = status?.agent?.configured ? normalizeSchedule(block, status.agent.schedule) : null;
  // Malformed/absent schedule = feature not available server-side → stay hidden
  if (!server) {
    block.hidden = true;
    scheduleUI.rendered = null;
    return;
  }
  // A save in flight pins the editor: a status poll tick must not clobber the
  // selection the POST is about to carry (the save re-enables on every path)
  const save = document.getElementById("schedule-save");
  if (save && save.disabled) return;
  // Unsaved-edit pin: identical server values must not wipe in-progress edits;
  // a server-side change releases it (stale-pin guard)
  const unchanged = schedulesEqual(scheduleUI.rendered, server);
  if (unchanged && !schedulesEqual(scheduleSelection(), server)) return;
  block.hidden = false;
  if (save) save.hidden = false; // revealed with the block (ships hidden)
  const wanted = new Set(server.days);
  for (const chip of block.querySelectorAll(".schedule-chip[data-day]")) {
    chip.setAttribute("aria-pressed", wanted.has(chip.dataset.day) ? "true" : "false");
  }
  const time = document.getElementById("schedule-time");
  if (time) time.value = server.time;
  const disable = document.getElementById("schedule-disable");
  if (disable) {
    disable.checked = server.disabled;
    applyScheduleDisabledState();
  }
  scheduleUI.rendered = server;
}

/** Presentation-only rule of the « Désactiver la planification » checkbox: the
 *  days chips + time input lose interactivity and dim. The underlying selection
 *  is kept — the save POSTs it unambiguously alongside disabled:true. */
function applyScheduleDisabledState() {
  const block = document.getElementById("schedule-block");
  const disable = document.getElementById("schedule-disable");
  if (!block || !disable) return;
  for (const chip of block.querySelectorAll(".schedule-chip[data-day]")) {
    chip.disabled = disable.checked;
  }
  const time = document.getElementById("schedule-time");
  if (time) time.disabled = disable.checked;
}

/** Current editor selection as the POST payload: {disabled, days, time} — the
 *  FULL set, not a partial one, so the saved intent is unambiguous. */
function scheduleSelection() {
  const block = document.getElementById("schedule-block");
  const disable = document.getElementById("schedule-disable");
  const time = document.getElementById("schedule-time");
  return {
    disabled: Boolean(disable?.checked),
    days: block
      ? [...block.querySelectorAll('.schedule-chip[data-day][aria-pressed="true"]')].map((c) => c.dataset.day)
      : [],
    time: typeof time?.value === "string" ? time.value : "",
  };
}

/** « Enregistrer »: client-side mirror of the server's 400 rules first (one
 *  day minimum while enabled, always a well-formed HH:MM time — no POST for a
 *  selection the server would refuse), then the full selection through the
 *  same fetch pattern as the « Lancer la mise à jour » trigger (apiUrl + plain
 *  POST, no Authorization header; same-origin deploys only). On success the
 *  agent status re-refreshes so the pill nextRunAt + editor re-render from the
 *  saved state; on failure an inline French message keeps the selection. */
async function saveSchedule() {
  const sel = scheduleSelection();
  if (!sel.disabled && sel.days.length === 0) {
    showMsg("schedule-msg", "Choisissez au moins un jour — ou désactivez la planification.");
    return;
  }
  if (!/^\d{2}:\d{2}$/.test(sel.time)) {
    showMsg("schedule-msg", "Choisissez une heure d'exécution.");
    return;
  }
  const btn = document.getElementById("schedule-save");
  if (btn) btn.disabled = true;
  showMsg("schedule-msg", "");
  const res = await postJson(SCHEDULE_PATH, { disabled: sel.disabled, days: sel.days, time: sel.time });
  if (res.ok) {
    showMsg("schedule-msg", "Planification enregistrée.");
  } else {
    showMsg("schedule-msg", describeStatus(res, {
      network: serverUnreachableMsg("planification non enregistrée"),
      refused: "Planification refusée par le serveur — vérifiez les jours sélectionnés et l'heure.",
      auth: "l'enregistrement",
      unavailable: AGENT_UNAVAILABLE_MSG,
      fail: (s) => `Échec de l'enregistrement (code HTTP ${s}).`,
    }));
  }
  // Every path (also after a save): releases the editor's busy pin
  if (btn) btn.disabled = false;
  if (res.ok) await loadAgentStatus();
}

/** One-time editor bindings (agent page, same-origin deploys only): chip
 *  toggling flips aria-pressed (the CSS renders the selection), the disable
 *  checkbox applies the dim rule, any interaction clears the inline message,
 *  and the save button triggers saveSchedule. */
function bindScheduleEditor() {
  const block = document.getElementById("schedule-block");
  if (!block) return;
  for (const chip of block.querySelectorAll(".schedule-chip[data-day]")) {
    chip.addEventListener("click", () => {
      const on = chip.getAttribute("aria-pressed") === "true";
      chip.setAttribute("aria-pressed", on ? "false" : "true");
      showMsg("schedule-msg", "");
    });
  }
  const disable = document.getElementById("schedule-disable");
  if (disable) disable.addEventListener("change", applyScheduleDisabledState);
  const time = document.getElementById("schedule-time");
  if (time) time.addEventListener("input", () => showMsg("schedule-msg", ""));
  const save = document.getElementById("schedule-save");
  if (save) save.addEventListener("click", saveSchedule);
}

/* ------------------------------ « Ma prochaine partie » (nextgame tracker) ------------------------------ */

/** True when the current selection tracks THIS calendar card (region +
 *  entry + exact date — two cards of the same entry must not light up
 *  together). REMOTE_MODE deploys never carry a cache (the endpoint is
 *  not CORS-readable), so the marker can't show there. */
function nextGameMatches(ev) {
  if (REMOTE_MODE) return false;
  const sel = state.nextGame?.selection;
  return Boolean(sel
    && sel.region === ev.region
    && sel.entryId === ev.entry.id
    && sel.eventDate === ev.date);
}

/** The entry's first http(s) lien url — the tracker's seed sourceUrl (the
 *  daily fetch opens that page; mailto/tel liens can't be fetched) and the
 *  card's « site ↗ » chip share the same lookup. Null when the entry
 *  exposes none. */
function firstHttpLienUrl(entry) {
  for (const lien of entry?.liens || []) {
    const url = lien?.url;
    if (typeof url === "string" && /^https?:/i.test(url)) return url;
  }
  return null;
}

/** Client-side mirror of the backend's sourceUrl rule (`validate_source_url`
 *  in src/agent/next_game.rs): http(s):// plus a non-empty remainder. */
function isHttpSourceUrl(url) {
  return /^https?:\/\/.+/i.test(String(url ?? ""));
}

/** GET /api/nextgame (same-origin, works regardless of the agent state) —
 *  throws on any failure; the caller decides the degrade path. */
async function fetchNextGamePayload() {
  const res = await fetch(apiUrl(NEXTGAME_PATH), { cache: "no-cache" });
  if (!res.ok) throw new Error(`GET ${NEXTGAME_PATH} → HTTP ${res.status}`);
  return res.json();
}

/** Re-syncs the cache from the server (authoritative — the POST response
 *  carries only the selection). False on failure (cache untouched). */
async function reloadNextGame() {
  try {
    state.nextGame = await fetchNextGamePayload();
    return true;
  } catch {
    return false;
  }
}

/** Optimistic post-select merge when the re-GET fails: the selection takes
 *  the cache; a DIFFERENT game wipes the snapshot history AND lastRun
 *  client-side the way the server wiped it (a fresh game = fresh
 *  bookkeeping — the OLD game's lastRun must not follow, its failed-fetch/
 *  verified lines would render against the new selection), while the
 *  schedule half stays valid across games. */
function mergeSelectionIntoCache(selection) {
  if (!selection) {
    state.nextGame = null;
    return;
  }
  const prev = state.nextGame;
  const sameGame = Boolean(prev?.selection
    && prev.selection.region === selection.region
    && prev.selection.entryId === selection.entryId
    && prev.selection.eventDate === selection.eventDate);
  if (prev && sameGame) {
    state.nextGame = { ...prev, selection };
  } else {
    state.nextGame = {
      selection,
      snapshot: null,
      snapshots: [],
      fetch: prev ? { ...prev.fetch, lastRun: null } : null,
    };
  }
}

/** Boot-time loader — runs on the home page (the card + calendar marker)
 *  AND the agent page (the « Vérification quotidienne » editor seeds from
 *  the same payload). REMOTE_MODE returns; a GET failure stays silent
 *  (the card remains hidden, the editor unseeded — no invented state). */
async function initNextGame() {
  if (REMOTE_MODE) return;
  await reloadNextGame();
  renderNextGame();
  nextgameUI.scheduleSeed = normalizeNextGameSchedule(state.nextGame?.fetch?.schedule);
  renderNextGameInfo(state.nextGame);
  renderNextGameScheduleEditor();
}

/** The « site » chip of the title row: the entry's first http(s) link —
 *  safeAnchorHtml hardening, always a new tab (the same treatment the
 *  markdown stack applies). */
function nextGameSiteChipHtml(entry) {
  const url = firstHttpLienUrl(entry);
  if (!url) return "";
  return safeAnchorHtml(url, "site ↗", { blank: true, className: "ng-site-chip" }) ?? "";
}

/** The tracked game's state lines — shared by the card (renderNextGame) and
 *  the detail dialog: cancellation banner, snapshot note, « Vérifié … » age
 *  (+ the previous snapshot's figures as a compact delta reminder), the
 *  failed-run warn and the next-fetch line (unconfigured / disabled / next
 *  instant / daily HH:MM — exactly one renders). Everything comes from the
 *  cached GET payload; no value is ever invented. */
function trackedStateLinesHtml(ng) {
  const snap = ng?.snapshot || null;
  const cancelled = snap && typeof snap.cancelled === "string" && snap.cancelled.trim() !== ""
    ? `<p class="ng-cancelled">⚠️ Partie annulée — ${escapeHtml(snap.cancelled)}</p>` : "";
  const note = snap && typeof snap.note === "string" && snap.note.trim() !== ""
    ? `<p class="ng-note">Note&nbsp;: ${escapeHtml(snap.note)}</p>` : "";
  let verified = "";
  const fetchedMs = snap ? timestampMs(snap.fetchedAt) : null;
  if (snap && fetchedMs !== null) {
    const rel = escapeHtml(relativeTimestamp(Date.now() - fetchedMs, -1));
    const prev = Array.isArray(ng?.snapshots) ? ng.snapshots[1] : null;
    const prevFig = prev ? playersFigureText(prev) : null;
    const delta = prevFig ? ` (avant : ${prevFig})` : "";
    verified = `<p class="ng-verified">Vérifié ${rel}${delta}</p>`;
  }
  // Failed fetch: the last run's non-ok outcome is surfaced honestly (the
  // bookkeeping lives in the private store — the line names it in French)
  let failed = "";
  const lr = ng?.fetch?.lastRun;
  if (lr && typeof lr.outcome === "string" && lr.outcome !== "ok") {
    const atMs = typeof lr.at === "string" ? timestampMs(lr.at) : null;
    const rel = atMs !== null ? ` ${escapeHtml(relativeTimestamp(Date.now() - atMs, -1))}` : "";
    failed = `<p class="ng-warn">Dernière vérification en échec (${escapeHtml(lr.outcome)})${rel}</p>`;
  }
  // Next fetch line: unconfigured / disabled / next instant / daily HH:MM —
  // exactly one renders (pending with no schedule detail renders nothing)
  const next = nextFetchLineHtml(ng?.fetch || null, statusUI.agentConfigured);
  return cancelled + note + verified + failed + next;
}

/**
 * Fingerprint of everything renderNextGame() renders from: the selection
 * (id + values + denormalized card), the newest snapshot, the fetch
 * bookkeeping, the entry + selected-event facts, the agent state and the
 * day bucket (relative labels and the aged-past transition move with the
 * calendar day, not with the payload). null = the card is in its hidden
 * state.
 */
function nextGameRenderKey(ng) {
  if (REMOTE_MODE || !ng?.selection) return null;
  const sel = ng.selection;
  const entry = (state.data[sel.region] || []).find((e) => e.id === sel.entryId) || null;
  const event = (entry?.events || []).find((e) => e.date === sel.eventDate) || null;
  return JSON.stringify({
    sel: { region: sel.region, entryId: sel.entryId, eventDate: sel.eventDate, sourceUrl: sel.sourceUrl ?? null, nom: sel.nom, commune: sel.commune },
    snapshot: ng.snapshot ?? null,
    fetch: ng.fetch ?? null,
    entry: entry ?? null,
    event: event ?? null,
    day: daysFromToday(sel.eventDate),
    agentConfigured: statusUI.agentConfigured,
  });
}

/** The render fingerprint of the LAST renderNextGame() pass — the tracker
 *  card's unsaved-edit pin (mirrors the schedule editor's): an identical
 *  tracked payload skips the wholesale rebuild so a status refresh must not
 *  collapse the open inline source editor (#ng-source-edit). Genuine payload
 *  changes, boot (null) and user actions all re-render. Lives in
 *  nextgameUI.renderedKey. */

/** The nextgame card (#next-game, home page) — three render states:
 *  1. hidden (REMOTE_MODE / no payload / no selection): the calendar's
 *     « Je jouerai ici » buttons are the entry point;
 *  2. slim aged-past card (the selected date went by since selection);
 *  3. full card: title row + facts grid + chips + players + fetch
 *     bookkeeping + source + the retire / edit-source actions.
 *  Everything renders from the cached GET payload + the shared data —
 *  display only, every value escaped, n.c.-values greyed (ncSpan). */
function renderNextGame() {
  const section = document.getElementById("next-game");
  if (!section) return; // home page only — idempotent no-op elsewhere
  const ng = state.nextGame;
  const sel = ng?.selection || null;
  // Unsaved-edit pin: an identical tracked payload skips the rebuild (the
  // hidden state renders an empty section, so "non-empty DOM + same key"
  // means the exact card is already on screen)
  const key = nextGameRenderKey(ng);
  if (key === nextgameUI.renderedKey && section.innerHTML !== "") return;
  nextgameUI.renderedKey = key;
  if (REMOTE_MODE || !ng || !sel) {
    section.hidden = true;
    section.innerHTML = "";
    return;
  }
  section.hidden = false;

  // Live lookup (display only): the entry wins for the mutable values; the
  // denormalized nom/commune cover an entry missing from the cache (entries
  // are never deleted, but the payload must survive it)
  const entry = (state.data[sel.region] || []).find((e) => e.id === sel.entryId) || null;
  const nom = entry?.nom || sel.nom || sel.entryId;
  const headHtml = (siteChip) => `
    <div class="ng-head">
      <h2>Ma prochaine partie</h2>
      <span class="ng-nom">${escapeHtml(nom)}</span>
      ${siteChip ? nextGameSiteChipHtml(entry) : ""}
    </div>`;

  // State 2 — the selected game aged past since selection:
  // a slim card, no players / schedule blocks
  if (isPast(sel.eventDate)) {
    section.innerHTML = `
      <div class="ng-card">
        ${headHtml(false)}
        <p class="ng-date">${escapeHtml(formatDate(sel.eventDate))} <span class="ng-rel">(${escapeHtml(relativeDate(sel.eventDate))})</span></p>
        <p class="ng-passed">Cette partie est passée.</p>
        <div class="ng-actions">
          <button type="button" id="ng-clear-btn" class="agent-run-btn ng-danger">Retirer la sélection</button>
          <span id="ng-msg" class="ng-msg" role="status" aria-live="polite"></span>
        </div>
      </div>`;
    bindNextGameCardActions();
    return;
  }

  // State 3 — active selection. The card's game is the entry's event
  // matching the selection date when the data still carries it; facts and
  // chips render with the event → entry precedence. When the cache lost the
  // entry, a minimal view built from the selection keeps the Date + Commune
  // lines (and when the data lost the date, the selection's date stands
  // alone — lieu/times/prix simply have nothing to render from).
  const event = (entry?.events || []).find((e) => e.date === sel.eventDate) || { date: sel.eventDate };
  const viewEntry = entry || { commune: sel.commune };
  const factsHtml = gameFactsHtml(viewEntry, event);
  const chipsHtml = gameChipsHtml(viewEntry, event, { weather: true });

  // Players line: the snapshot's typed numbers with their gauge, or the
  // n.c. convention + the status note while the first fetch hasn't landed
  const snap = ng.snapshot || null;
  const playersValue = playersHtml(snap, { nextFetch: ng.fetch || null });

  // Source link (https only client-side — the backend validates the rest)
  const sourceUrlRaw = snap?.sourceUrl || sel.sourceUrl || null;
  const sourceHtml = sourceUrlRaw && /^https:/i.test(sourceUrlRaw)
    ? `<p class="ng-source"><a href="${escapeHtml(sourceUrlRaw)}" target="_blank" rel="noopener">Voir la source ↗</a></p>`
    : "";

  section.innerHTML = `
    <div class="ng-card">
      ${headHtml(true)}
      <div class="ng-facts">${factsHtml}</div>
      ${chipsHtml}
      <p class="ng-players">Joueurs&nbsp;: ${playersValue}</p>
      ${trackedStateLinesHtml(ng)}
      ${sourceHtml}
      <div class="ng-actions">
        <button type="button" id="ng-clear-btn" class="agent-run-btn ng-danger">Retirer la sélection</button>
        <button type="button" id="ng-source-toggle" class="agent-run-btn">Modifier la source</button>
        <span id="ng-msg" class="ng-msg" role="status" aria-live="polite"></span>
      </div>
      <div id="ng-source-edit" class="ng-source-edit" hidden>
        <input type="url" id="ng-source-input" placeholder="https://…" spellcheck="false"
               autocomplete="off" aria-label="Page source de la partie (http(s))">
        <button type="button" id="ng-source-save" class="agent-run-btn">Enregistrer</button>
      </div>
    </div>`;
  bindNextGameCardActions();
  // The chips row may carry a météo placeholder: fill it (cheap no-op when
  // the venue has no coords — the scan finds no [data-w-lat] node)
  void populateWeatherChips();
}

/** One-time-per-render bindings of the card's actions. */
function bindNextGameCardActions() {
  const clearBtn = document.getElementById("ng-clear-btn");
  if (clearBtn) clearBtn.addEventListener("click", clearNextGameSelection);
  const toggleBtn = document.getElementById("ng-source-toggle");
  if (toggleBtn) toggleBtn.addEventListener("click", toggleNextGameSourceEditor);
  const saveBtn = document.getElementById("ng-source-save");
  if (saveBtn) saveBtn.addEventListener("click", saveNextGameSource);
}

/** Reveals/hides the inline source editor; first reveal pre-fills the
 *  stored URL (the selection's own value wins — snapshot refinements land
 *  on the selection server-side). */
function toggleNextGameSourceEditor() {
  const zone = document.getElementById("ng-source-edit");
  if (!zone) return;
  const show = zone.hidden;
  zone.hidden = !show;
  if (show) {
    const sel = state.nextGame?.selection || null;
    const input = document.getElementById("ng-source-input");
    if (input) {
      if (!input.value) {
        input.value = sel?.sourceUrl || state.nextGame?.snapshot?.sourceUrl || "";
      }
      input.focus();
    }
    showMsg("ng-msg", "");
  }
}

/** « Enregistrer » of the source editor: POST /api/nextgame with the SAME
 *  selection keys plus sourceUrl — a filled field updates it, an EMPTY
 *  field sends an explicit null (clears the stored URL; only an absent key
 *  would keep it). The input is http(s)-validated client-side (mirrors the
 *  backend rule). Errors surface on the card's inline line, 401 mirrors
 *  saveSchedule's phrasing. */
async function saveNextGameSource() {
  const sel = state.nextGame?.selection;
  const input = document.getElementById("ng-source-input");
  const btn = document.getElementById("ng-source-save");
  if (!sel || !input || !btn) return;
  const raw = input.value.trim();
  if (raw !== "" && !isHttpSourceUrl(raw)) {
    showMsg("ng-msg", "La source doit être une URL commençant par https:// (ou http://).");
    return;
  }
  btn.disabled = true;
  showMsg("ng-msg", "");
  const res = await postJson(NEXTGAME_PATH, {
    region: sel.region,
    entryId: sel.entryId,
    eventDate: sel.eventDate,
    sourceUrl: raw === "" ? null : raw,
  });
  btn.disabled = false;
  if (!res.ok) {
    // Every other status reads the server's error as-is, generic line otherwise
    showMsg("ng-msg", describeStatus(res, {
      network: serverUnreachableMsg("source non enregistrée"),
      auth: "l'enregistrement",
      passthrough: { statuses: "any", fallback: (s) => `Échec de l'enregistrement (code HTTP ${s}).` },
      fail: (s) => `Échec de l'enregistrement (code HTTP ${s}).`,
    }));
    return;
  }
  const selection = res.body?.selection || null;
  if (!selection) return;
  // The response carries the canonical selection (a same-game re-select
  // refreshes the denormalized card and the URL — including the clear
  // the null just sent; snapshots are untouched server-side)
  mergeSelectionIntoCache(selection);
  renderNextGame();
  // The re-render collapsed the editor AND reset the input node: reopen
  // it with the saved value so the success line shows next to it
  const zone = document.getElementById("ng-source-edit");
  if (zone) {
    zone.hidden = false;
    const inputEl = document.getElementById("ng-source-input");
    if (inputEl) inputEl.value = selection.sourceUrl || "";
  }
  showMsg("ng-msg", "Source enregistrée.");
}

/** « Retirer la sélection »: confirm → POST /api/nextgame/clear (wipes the
 *  tracker whole, idempotent) → the card hides and the calendar unmarks. */
async function clearNextGameSelection() {
  const sel = state.nextGame?.selection;
  if (!sel) return;
  if (!window.confirm("Retirer la sélection « ma prochaine partie » ? Les instantanés de vérification enregistrés seront effacés.")) return;
  const btn = document.getElementById("ng-clear-btn");
  if (btn) btn.disabled = true;
  showMsg("ng-msg", "");
  const res = await postJson(NEXTGAME_CLEAR_PATH);
  const cleared = res.ok;
  if (!cleared) {
    showMsg("ng-msg", describeStatus(res, {
      network: serverUnreachableMsg("sélection non retirée"),
      auth: "le retrait",
      fail: (s) => `Le retrait a échoué (code HTTP ${s}).`,
    }));
  }
  if (!cleared) {
    if (btn && btn.isConnected) btn.disabled = false;
    return;
  }
  // The clear wiped the store: a re-GET re-reads the empty state, but a
  // failure must NOT resurrect the old card — drop the cache outright
  if (!(await reloadNextGame())) state.nextGame = null;
  renderNextGame();
  renderHero();
}

/** Transient French status line inside a picked calendar card (selection
 *  errors). One message at a time; the line clears itself after 6 s (a
 *  re-render of the card destroys it anyway). The timer lives in
 *  nextgameUI.pickMsgTimer. */
function showPickMsg(cardEl, msg) {
  if (!cardEl) return;
  const btn = cardEl.querySelector(".ng-pick-btn");
  let line = cardEl.querySelector(".ng-pick-msg");
  if (!line) {
    line = document.createElement("span");
    line.className = "ng-pick-msg";
    if (btn) btn.after(line);
    else cardEl.appendChild(line);
  }
  line.textContent = msg;
  clearTimeout(nextgameUI.pickMsgTimer);
  nextgameUI.pickMsgTimer = setTimeout(() => { line.textContent = ""; }, 6000);
}

/** « Je jouerai ici » pick handler: POST /api/nextgame with the card's
 *  region/entry/date; the entry's first http(s) lien ships as the seed
 *  sourceUrl (when one exists — omitted otherwise, the absent key keeps
 *  whatever the server stored). Selection errors surface inside the
 *  picked card, 401 mirrors saveSchedule's phrasing; the server's French
 *  400/404 messages (validation, past-date) flow through unchanged.
 *  Returns true once the selection took (the open detail dialog uses it to
 *  refresh; other callers may ignore). */
async function selectNextGame(region, entry, eventDate, cardEl, btn) {
  const payload = { region, entryId: entry.id, eventDate };
  const sourceUrl = firstHttpLienUrl(entry);
  if (sourceUrl) payload.sourceUrl = sourceUrl;
  const res = await postJson(NEXTGAME_PATH, payload);
  const picked = res.ok;
  if (!picked) {
    showPickMsg(cardEl, describeStatus(res, {
      network: serverUnreachableMsg("sélection non enregistrée"),
      auth: "la sélection",
      passthrough: { statuses: [400, 404], fallback: (s) => `La sélection a été refusée par le serveur (code HTTP ${s}).` },
      fail: (s) => `La sélection a échoué (code HTTP ${s}).`,
    }));
  }
  // The card node may have been replaced meanwhile (a filter change re-renders
  // the whole timeline): re-enable only a still-connected button
  if (!picked && btn && btn.isConnected) btn.disabled = false;
  if (!picked) return picked;
  // Authoritative re-sync (fetch bookkeeping incl. the snapshot reset the
  // server performed when the game changed); fall back to the POST's
  // selection when the re-GET fails
  if (!(await reloadNextGame()) && res.body?.selection) mergeSelectionIntoCache(res.body.selection);
  renderHero();   // the picked card re-renders: chip + « Sélectionnée »
  renderNextGame();
  // Detail dialog open on THIS game: refresh its body in place (« Ma prochaine
  // partie » chip, « Sélectionnée » disabled CTA, the players block now backed
  // by the fetch bookkeeping). The failure paths above never touch the dialog
  // — an injected pick-error message survives until the operator closes it.
  const ev = nextgameUI.currentGameEvent;
  if (document.getElementById("info-dialog")?.open && ev
    && ev.region === region && ev.entry?.id === entry.id && ev.date === eventDate) {
    openGameModal(ev); // showModal is a no-op while open: the body re-renders in place
  }
  return picked;
}

/* ------------------------------ « Détail d'une partie » dialog ------------------------------ */

/* The calendar cards open the shared #info-dialog on ONE event — the body is
 * rebuilt fresh on every open/re-render (openInfoModal wipes the innerHTML
 * wholesale, so old listeners die with their nodes). REMOTE_MODE works too:
 * the dialog shows weather + the entry link, while the pick CTA (a POST
 * channel) and the tracked players block stay absent. */

/** The event the game-detail dialog currently shows ({...event, region,
 *  entry}), or null once the dialog closed — lets selectNextGame refresh
 *  the open dialog after a successful pick without re-rendering a panel
 *  that is no longer on screen. Lives in nextgameUI.currentGameEvent. */

/** Dialog title: the association's name + the compact French date
 *  (« sam. 24 oct. », "2026"-style year appended when ≠ current year) — the
 *  openInfoModal contract sets it through textContent (no escaping path). */
function gameDialogTitle(ev) {
  return `${ev.entry.nom} — ${formatShortDate(ev.date)}`;
}

/** Compact « Liens » line of the dialog: the association's channels with the
 *  same hardening as every site link surface — isLinkable guards the scheme
 *  (a javascript: URL from the data would never become clickable), only
 *  http(s) opens in a new tab, and a null-url lien renders grey and
 *  non-clickable (« aucun canal public » title), its French label kept. */
function gameDialogLiensHtml(entry) {
  const liens = entry?.liens || [];
  if (liens.length === 0) return "";
  const bits = liens.map((l) =>
    safeAnchorHtml(l?.url, l?.texte)
      ?? `<span class="nc lien-null" title="aucun canal public">${escapeHtml(l?.texte)}</span>`
  );
  return `<p class="ng-liens">Liens&nbsp;: ${bits.join(" · ")}</p>`;
}

/** The « Joueurs » line of the dialog: the tracked players value for the
 *  SELECTED game (the state lines follow separately), or a muted italic
 *  note — the daily fetch follows the selected game only, so an untracked
 *  game must not suggest one exists. */
function gameDialogPlayersHtml(picked) {
  if (!picked) {
    return `<p class="ng-players ng-muted">Joueurs&nbsp;: <span class="nc">n.c.</span> <span class="ng-players-note">Suivi quotidien de la partie sélectionnée uniquement.</span></p>`;
  }
  const ng = state.nextGame;
  const playersValue = playersHtml(ng?.snapshot || null, { nextFetch: ng?.fetch || null });
  return `<p class="ng-players">Joueurs&nbsp;: ${playersValue}</p>`;
}

/** Body of the game-detail dialog: the date line (with the « Ma prochaine
 *  partie » chip when the tracker selects THIS game — the title already
 *  carries the entry name, so the body never repeats it), the game chips
 *  (météo pill included), the facts grid, the players line (+ the tracked
 *  state lines when tracked), the event note, the Liens line and the action
 *  row: the pick CTA (same-origin deploys, upcoming games only — already
 *  selected games show the disabled « Sélectionnée » marker), the entry
 *  link (closes + scrolls to the table row) and the source link (https
 *  only, tracked games only, snapshot refinement winning over the seed).
 *  Every data value escapes; every attribute interpolates a static string
 *  or a validated, still-escaped data value. */
function gameDialogBodyHtml(ev) {
  const entry = ev.entry;
  const picked = nextGameMatches(ev);

  const ng = picked ? state.nextGame : null;
  const sourceUrlRaw = ng ? (ng.snapshot?.sourceUrl || ng.selection?.sourceUrl || null) : null;
  const sourceHtml = sourceUrlRaw && /^https:/i.test(sourceUrlRaw)
    ? `<a class="agent-run-btn" href="${escapeHtml(sourceUrlRaw)}" target="_blank" rel="noopener">Voir la source ↗</a>`
    : "";

  const actions = [];
  if (!REMOTE_MODE && !isPast(ev.date)) {
    actions.push(picked
      ? `<button type="button" class="agent-run-btn ng-pick-btn pick-cta" disabled title="Sélection en cours de suivi">Sélectionnée</button>`
      : `<button type="button" class="agent-run-btn ng-pick-btn pick-cta">Je jouerai ici</button>`);
  }
  actions.push(`<button type="button" class="agent-run-btn game-fiche-btn">Voir la fiche de l'association</button>`);
  if (sourceHtml) actions.push(sourceHtml);

  return `<div class="game-detail">
    <p class="ng-date">${escapeHtml(formatDate(ev.date))} <span class="ng-rel">(${escapeHtml(relativeDate(ev.date))})</span>${picked ? ` <span class="ng-chip">Ma prochaine partie</span>` : ""}</p>
    ${gameChipsHtml(entry, ev, { weather: true })}
    <div class="ng-facts">${gameFactsHtml(entry, ev, { includeDate: false })}</div>
    ${gameDialogPlayersHtml(picked)}
    ${ev.note ? `<p class="ng-note">${escapeHtml(ev.note)}</p>` : ""}
    ${picked ? trackedStateLinesHtml(ng) : ""}
    ${gameDialogLiensHtml(entry)}
    <div class="ng-actions">${actions.join("")}</div>
  </div>`;
}

/** Fresh listener bindings of the freshly-rendered dialog body — re-created
 *  on EVERY render (a render wipes the body nodes, so nothing accumulates).
 *  The pick CTA routes through selectNextGame with the .game-detail wrapper
 *  as cardEl: showPickMsg injects its status line inside the dialog, right
 *  after the button. */
function bindGameDialogBody(ev) {
  const wrapper = document.querySelector("#info-dialog .game-detail");
  if (!wrapper) return;
  const pick = wrapper.querySelector(".ng-pick-btn.pick-cta");
  if (pick && !pick.disabled) {
    pick.addEventListener("click", () => {
      pick.disabled = true; // one POST per body render (re-enabled on failure)
      void selectNextGame(ev.region, ev.entry, ev.date, wrapper, pick);
    });
  }
  wrapper.querySelector(".game-fiche-btn")?.addEventListener("click", () => {
    // Animated exit, like ✕/backdrop/Esc; the row scroll starts immediately
    // (running under the fading backdrop is accepted)
    closeAnimated(document.getElementById("info-dialog"));
    scrollToEntry(ev.region, ev.entry.id);
  });
}

/** Opens the game-detail dialog for one event {...event, region, entry}
 *  (the shape eventCard builds). Reused by selectNextGame's success path to
 *  re-render the open body in place — showModal is a no-op while the dialog
 *  is already open, and openInfoModal cancels any pending animated exit. */
function openGameModal(ev) {
  nextgameUI.currentGameEvent = ev;
  openInfoModal(gameDialogTitle(ev), gameDialogBodyHtml(ev));
  bindGameDialogBody(ev);
  void populateWeatherChips();
}

/* « Vérification quotidienne de ma prochaine partie » editor (agent page) —
 * mirrors the maintenance schedule editor's structure in miniature: the
 * daily HH:MM slot + a disable switch, seeded ONLY from GET /api/nextgame
 * (no value invented client-side), saved through POST
 * /api/agent/nextgame/schedule (partial update on the server, but the UI
 * always sends both keys so the saved intent is unambiguous). Reveal rule:
 * same-origin + configured agent (the POST answers 503 otherwise) + a
 * well-formed seed; same-origin-only like every UI POST (REMOTE_MODE hides). */

/** Nextgame tracker UI state: the schedule editor's unsaved-edit baseline
 *  (scheduleRendered) and seed (scheduleSeed), the fetch bookkeeping's
 *  lastRun kept across saves (infoLastRun), the picked card's message timer,
 *  the game the detail dialog shows and the tracker card's render fingerprint
 *  (renderedKey — the unsaved-edit pin of the card, see renderNextGame). */
const nextgameUI = {
  scheduleRendered: null,
  scheduleSeed: null,
  infoLastRun: null,
  pickMsgTimer: null,
  currentGameEvent: null,
  renderedKey: null,
};

/** Normalizes the raw fetch.schedule to the editor shape {disabled, time}
 *  — or null when the payload is not renderable: the block then stays
 *  hidden, no schedule value is ever invented client-side. */
function normalizeNextGameSchedule(schedule) {
  if (!schedule || typeof schedule !== "object") return null;
  if (typeof schedule.time !== "string" || !/^\d{2}:\d{2}$/.test(schedule.time)) return null;
  if (typeof schedule.disabled !== "boolean") return null;
  return { disabled: schedule.disabled, time: schedule.time };
}

/** Value equality of two normalized nextgame schedules. */
function nextgameSameSchedule(a, b) {
  return Boolean(a && b) && a.disabled === b.disabled && a.time === b.time;
}

/** Current editor selection as the POST payload shape: {disabled, time}. */
function nextgameScheduleSelection() {
  const time = document.getElementById("nextgame-schedule-time");
  const disable = document.getElementById("nextgame-schedule-disable");
  return {
    disabled: Boolean(disable?.checked),
    time: typeof time?.value === "string" ? time.value : "",
  };
}

/** Visibility + fill — same call sites as the maintenance editor's
 *  re-render (every /api/status refresh) plus initNextGame's seed arrival.
 *  Unsaved-edit pin: the seed is written when the editor already matches
 *  the last-rendered baseline or the seed itself; an identical re-render
 *  while UNSAVED EDITS are held is skipped. */
function renderNextGameScheduleEditor() {
  const block = document.getElementById("nextgame-schedule-block");
  if (!block) return;
  if (REMOTE_MODE || !statusUI.agentConfigured || !nextgameUI.scheduleSeed) {
    block.hidden = true;
    return;
  }
  block.hidden = false;
  const save = document.getElementById("nextgame-schedule-save");
  if (save) save.hidden = false; // revealed with the block (ships hidden)
  const sel = nextgameScheduleSelection();
  const pristine = !nextgameUI.scheduleRendered
    || nextgameSameSchedule(sel, nextgameUI.scheduleRendered)
    || nextgameSameSchedule(sel, nextgameUI.scheduleSeed);
  if (pristine) {
    const time = document.getElementById("nextgame-schedule-time");
    if (time) time.value = nextgameUI.scheduleSeed.time;
    const disable = document.getElementById("nextgame-schedule-disable");
    if (disable) disable.checked = nextgameUI.scheduleSeed.disabled;
    nextgameUI.scheduleRendered = { disabled: nextgameUI.scheduleSeed.disabled, time: nextgameUI.scheduleSeed.time };
  }
}

/** Grey info line under the editor: the fetch bookkeeping mirrored from
 *  GET /api/nextgame — the next instant (when scheduled) or the disabled
 *  notice, plus the last fetch outcome when one exists (ok stays honest:
 *  « Dernière vérification : ok … »). A synthesized partial payload (the
 *  save response) merges over the last known lastRun. */
function renderNextGameInfo(payload) {
  const el = document.getElementById("nextgame-schedule-info");
  if (!el) return;
  const f = payload?.fetch || null;
  if (f && Object.prototype.hasOwnProperty.call(f, "lastRun")) {
    nextgameUI.infoLastRun = f.lastRun || null;
  }
  const schedule = f?.schedule || null;
  const parts = [];
  const st = nextFetchState(f);
  if (schedule) {
    if (st.kind === "disabled") {
      parts.push("Vérification quotidienne désactivée.");
    } else if (st.kind === "at") {
      parts.push(`Prochaine vérification : ${st.value}`);
    } else if (st.kind === "daily") {
      parts.push(`Prochaine vérification : chaque jour à ${st.value}`);
    }
  }
  const lastRun = f?.lastRun || nextgameUI.infoLastRun;
  if (lastRun && typeof lastRun.outcome === "string") {
    const atMs = typeof lastRun.at === "string" ? timestampMs(lastRun.at) : null;
    const rel = atMs !== null ? ` ${relativeTimestamp(Date.now() - atMs, -1)}` : "";
    parts.push(lastRun.outcome === "ok"
      ? `Dernière vérification : ok${rel}`
      : `Dernière vérification en échec (${lastRun.outcome})${rel}`);
  }
  if (parts.length === 0) {
    el.hidden = true;
    el.textContent = "";
    return;
  }
  el.hidden = false;
  el.textContent = parts.join(" · ");
}

/** « Enregistrer » of the nextgame editor: both keys, full-replace intent;
 *  a well-formed HH:MM is required client-side (an unparseable time would
 *  be a 400). Success re-renders from the response (instant nextFetchAt
 *  refresh in the info line); errors keep the selection, 401/503 mirror
 *  saveSchedule's phrasing. */
async function saveNextGameSchedule() {
  const sel = nextgameScheduleSelection();
  if (!/^\d{2}:\d{2}$/.test(sel.time)) {
    showMsg("nextgame-schedule-msg", "Choisissez une heure de vérification.");
    return;
  }
  const btn = document.getElementById("nextgame-schedule-save");
  if (btn) btn.disabled = true;
  showMsg("nextgame-schedule-msg", "");
  const res = await postJson(NEXTGAME_SCHEDULE_PATH, { disabled: sel.disabled, time: sel.time });
  if (res.ok) {
    showMsg("nextgame-schedule-msg", "Vérification quotidienne enregistrée.");
    const body = res.body;
    if (body && body.schedule) {
      nextgameUI.scheduleSeed = normalizeNextGameSchedule(body.schedule) || nextgameUI.scheduleSeed;
      renderNextGameInfo({
        fetch: { schedule: body.schedule, nextFetchAt: body.nextFetchAt ?? null, lastRun: nextgameUI.infoLastRun },
      });
    }
  } else {
    showMsg("nextgame-schedule-msg", describeStatus(res, {
      network: serverUnreachableMsg("vérification non enregistrée"),
      refused: "Vérification refusée par le serveur — vérifiez l'heure choisie.",
      auth: "l'enregistrement",
      unavailable: AGENT_UNAVAILABLE_MSG,
      fail: (s) => `Échec de l'enregistrement (code HTTP ${s}).`,
    }));
  }
  // Every path (also after a save): releases the editor's busy pin
  if (btn) btn.disabled = false;
  if (res.ok) renderNextGameScheduleEditor(); // the baseline re-syncs (values already match)
}

/** One-time editor bindings (agent page, same-origin deploys only): any
 *  interaction clears the inline message, the save button triggers
 *  saveNextGameSchedule. */
function bindNextGameScheduleEditor() {
  const block = document.getElementById("nextgame-schedule-block");
  if (!block) return;
  const time = document.getElementById("nextgame-schedule-time");
  if (time) time.addEventListener("input", () => showMsg("nextgame-schedule-msg", ""));
  const disable = document.getElementById("nextgame-schedule-disable");
  if (disable) disable.addEventListener("change", () => showMsg("nextgame-schedule-msg", ""));
  const save = document.getElementById("nextgame-schedule-save");
  if (save) save.addEventListener("click", saveNextGameSchedule);
}

/* ------------------------------ Connexions (agent credentials, agent page) ------------------------------ */

/** One French badge per SET field of a credentials row — names + field
 *  presence only, the credentials endpoint never carries values. */
function credentialBadgesHtml(cred) {
  const badges = [];
  if (cred.hasLogin) badges.push(`<span class="hist-chip">login</span>`);
  if (cred.hasPassword) badges.push(`<span class="hist-chip">mot de passe</span>`);
  if (cred.hasTotp) badges.push(`<span class="hist-chip">TOTP</span>`);
  return badges.join(" ");
}

/** Renders the stored credentials (rows: name + badges + per-row « Retirer »).
 *  Names are data values: escaped like every interpolation. */
function renderCredentials(credentials) {
  const zone = document.getElementById("credentials-list");
  if (!zone) return;
  zone.innerHTML = "";
  const rows = Array.isArray(credentials)
    ? credentials.filter((c) => c && typeof c === "object" && typeof c.name === "string" && c.name !== "")
    : [];
  if (rows.length === 0) {
    zone.innerHTML = `<p class="credentials-empty">Aucune connexion enregistrée pour le moment.</p>`;
    return;
  }
  for (const cred of rows) {
    const row = document.createElement("div");
    row.className = "cred-row";
    row.innerHTML =
      `<code class="cred-name">${escapeHtml(cred.name)}</code>` +
      `<span class="cred-badges">${credentialBadgesHtml(cred)}</span>` +
      `<button type="button" class="chat-clear-btn cred-delete">Retirer</button>`;
    // Rows are rebuilt wholesale (like the table rows): bind per row
    const del = row.querySelector(".cred-delete");
    if (del) del.addEventListener("click", () => deleteCredential(cred.name));
    zone.appendChild(row);
  }
}

/** GET /api/agent/credentials → render the rows. A failure renders an inline
 *  note — the GET is open even for an unconfigured agent, so every failure is
 *  a genuine server problem worth naming. */
async function loadCredentials() {
  const zone = document.getElementById("credentials-list");
  if (!zone) return;
  try {
    const res = await fetch(apiUrl(CREDENTIALS_PATH));
    if (!res.ok) throw new Error(`GET /api/agent/credentials → HTTP ${res.status}`);
    const body = await res.json();
    renderCredentials(body && Array.isArray(body.credentials) ? body.credentials : []);
  } catch {
    zone.innerHTML = `<p class="credentials-empty">Connexions indisponibles — le serveur ne répond pas.</p>`;
  }
}

/** « Enregistrer la connexion»: client-side mirror of the upsert semantics.
 *  A BLANK field is deliberately omitted from the body (absent key = the
 *  server keeps the stored value): the UI never sends "" — clearing a single
 *  field is not offered, a saved connexion is replaced with new values or
 *  removed wholesale via « Retirer ». Sent values are the typed ones (name
 *  trimmed; TOTP secret only outer-trimmed — interior spaces stay meaningful,
 *  "JBSWY3DP EHPK3PXP"); passwords are sent untouched (a space is a legal
 *  password character). */
async function saveCredential() {
  const nameInput = document.getElementById("cred-name");
  const loginInput = document.getElementById("cred-login");
  const passwordInput = document.getElementById("cred-password");
  const totpInput = document.getElementById("cred-totp-secret");
  const name = (nameInput?.value ?? "").trim();
  if (!name) {
    showMsg("credentials-msg", "Donnez un nom à la connexion (par exemple facebook-main).");
    return;
  }
  const login = (loginInput?.value ?? "").trim();
  const password = passwordInput?.value ?? "";
  const totpSecret = (totpInput?.value ?? "").trim();
  if (login === "" && password === "" && totpSecret === "") {
    showMsg("credentials-msg", "Rien à enregistrer — remplissez au moins un champ (login, mot de passe ou secret TOTP).");
    return;
  }
  // Blank = keep the stored value: build the body from the fields actually typed
  const payload = { name };
  if (login !== "") payload.login = login;
  if (password !== "") payload.password = password;
  if (totpSecret !== "") payload.totpSecret = totpSecret;
  const btn = document.getElementById("credentials-save");
  if (btn) btn.disabled = true;
  showMsg("credentials-msg", "");
  const res = await postJson(CREDENTIALS_PATH, payload);
  if (res.ok) {
    showMsg("credentials-msg", `Connexion « ${name} » enregistrée.`);
    // The typed values never stay in the form; the name does (a follow-up
    // edit of the same connexion starts from its name)
    for (const input of [loginInput, passwordInput, totpInput]) {
      if (input) input.value = "";
    }
  } else {
    // The server's validation error is operator-facing: surface it as-is
    showMsg("credentials-msg", describeStatus(res, {
      network: serverUnreachableMsg("connexion non enregistrée"),
      passthrough: { fallback: "Connexion refusée par le serveur — vérifiez les valeurs saisies." },
      auth: "l'enregistrement",
      fail: (s) => `Échec de l'enregistrement (code HTTP ${s}).`,
    }));
  }
  // Every path (also after a save): releases the button's busy state
  if (btn) btn.disabled = false;
  if (res.ok) {
    await loadCredentials();
    await loadAgentStatus(); // refresh the status fetch (agent.credentialsFound)
  }
}

/** « Retirer»: French confirm, then POST /delete and refresh the list + the
 *  status fetch. Idempotent server-side (an unknown name still answers ok). */
async function deleteCredential(name) {
  if (!window.confirm(`Retirer la connexion « ${name} » ? Les valeurs seront supprimées du serveur.`)) {
    return;
  }
  showMsg("credentials-msg", "");
  const res = await postJson(CREDENTIALS_DELETE_PATH, { name });
  if (res.ok) {
    showMsg("credentials-msg", `Connexion « ${name} » retirée.`);
    await loadCredentials();
    await loadAgentStatus();
  } else {
    showMsg("credentials-msg", describeStatus(res, {
      network: serverUnreachableMsg("connexion non retirée"),
      auth: "le retrait",
      fail: (s) => `Échec du retrait (code HTTP ${s}).`,
    }));
  }
}

/** One-time bindings of the connexions editor (agent page, same-origin deploys
 *  only): typed input clears the inline message, save triggers saveCredential. */
function bindCredentialsEditor() {
  const block = document.getElementById("credentials-block");
  if (!block) return;
  const save = document.getElementById("credentials-save");
  if (save) save.addEventListener("click", saveCredential);
  for (const id of ["cred-name", "cred-login", "cred-password", "cred-totp-secret"]) {
    const input = document.getElementById(id);
    if (input) input.addEventListener("input", () => showMsg("credentials-msg", ""));
  }
}

/** Reveals the connexions editor and loads the stored list once. Visibility
 *  mirrors the schedule editor's own rule (same-origin agent page only — on a
 *  static deploy the POSTs are unusable, so the block never shows) WITHOUT the
 *  agent-configured gate: the credentials GET answers regardless, which is why
 *  #historique must stay hostable for it (statusUI.credentialsShown). */
async function initCredentials() {
  const block = document.getElementById("credentials-block");
  if (!block) return;
  statusUI.credentialsShown = true;
  block.hidden = false;
  const save = document.getElementById("credentials-save");
  if (save) save.hidden = false; // revealed with the block (ships hidden)
  await loadCredentials();
}

/* ------------------------------ Mémoire de l'agent (notes, agent page) ------------------------------ */

/** French badge label of one scope tag (data values are escaped like every
 *  interpolation; an unknown tag is displayed raw). */
function noteScopeLabel(scope) {
  switch (scope) {
    case "field": return "champ";
    case "entry": return "fiche";
    case "global": return "générale";
    default: return scope || "—";
  }
}

/** Renders the stored notes (wholesale rebuild, like the connexions rows):
 *  id + scope badge + « mise à jour » timestamp + the text exactly as stored
 *  (escaped, pre-wrap) + per-row « Modifier » / « Oublier ». The wire carries
 *  historyCount but the list shows the note as it lives — the history chain
 *  stays a server-side fact named in the help text. */
function renderNotes(notes) {
  const zone = document.getElementById("notes-list");
  if (!zone) return;
  zone.innerHTML = "";
  const rows = Array.isArray(notes)
    ? notes.filter((n) => n && typeof n === "object" && typeof n.id === "string" && n.id !== "")
    : [];
  if (rows.length === 0) {
    zone.innerHTML = `<p class="credentials-empty">Aucune note enregistrée pour le moment — l'agent en apprendra au fil des mises à jour.</p>`;
    return;
  }
  for (const note of rows) {
    const row = document.createElement("div");
    row.className = "cred-row note-row";
    row.innerHTML =
      `<code class="cred-name">${escapeHtml(note.id)}</code>` +
      `<span class="cred-badges"><span class="hist-chip">${escapeHtml(noteScopeLabel(note.scope))}</span></span>` +
      `<span class="note-updated">mise à jour ${escapeHtml(formatTimestamp(note.updatedAt))}</span>` +
      `<p class="note-text">${escapeHtml(note.text)}</p>` +
      `<button type="button" class="chat-clear-btn note-edit">Modifier</button>` +
      `<button type="button" class="chat-clear-btn cred-delete note-delete">Oublier</button>`;
    // Rows are rebuilt wholesale (like the table rows): bind per row
    const edit = row.querySelector(".note-edit");
    if (edit) edit.addEventListener("click", () => startNoteEdit(row, note));
    const del = row.querySelector(".note-delete");
    if (del) del.addEventListener("click", () => deleteNote(note.id));
    zone.appendChild(row);
  }
}

/** GET /api/agent/notes → render the rows. A failure renders an inline note
 *  — the GET is open even for an unconfigured agent, so every failure is a
 *  genuine server problem worth naming. */
async function loadNotes() {
  const zone = document.getElementById("notes-list");
  if (!zone) return;
  try {
    const res = await fetch(apiUrl(NOTES_PATH));
    if (!res.ok) throw new Error(`GET /api/agent/notes → HTTP ${res.status}`);
    const body = await res.json();
    renderNotes(body && Array.isArray(body.notes) ? body.notes : []);
  } catch {
    zone.innerHTML = `<p class="credentials-empty">Mémoire de l'agent indisponible — le serveur ne répond pas.</p>`;
  }
}

/** « Enregistrer la note » — the shared sender of the form and the inline
 *  editor: one body `{scope, key?, text}`, per-action French messages, error
 *  handling mirroring the connexions editor. `cleanup` restores the caller's
 *  inputs on success (the ADD form clears them; the editor's loadNotes()
 *  rebuild suffices). The action names come from the server (created /
 *  updated / unchanged — unchanged was already stored, nothing changed). */
async function saveNote(payload, cleanup) {
  showMsg("notes-msg", "");
  const res = await postJson(NOTES_PATH, payload);
  if (res.ok) {
    const body = res.body;
    const action = body && typeof body.action === "string" ? body.action : "";
    const id = body && typeof body.id === "string" ? body.id : "";
    if (action === "created") {
      showMsg("notes-msg", `Note « ${id} » créée.`);
    } else if (action === "updated") {
      showMsg("notes-msg", `Note « ${id} » mise à jour — la version précédente est conservée dans l'historique de la note.`);
    } else {
      showMsg("notes-msg", `Note « ${id} » inchangée — elle avait déjà ce texte.`);
    }
    if (cleanup) await cleanup();
    await loadNotes();
  } else {
    // The server's validation error is operator-facing: surface it as-is
    showMsg("notes-msg", describeStatus(res, {
      network: serverUnreachableMsg("note non enregistrée"),
      passthrough: { fallback: "Note refusée par le serveur — vérifiez les valeurs saisies." },
      auth: "l'enregistrement",
      fail: (s) => `Échec de l'enregistrement (code HTTP ${s}).`,
    }));
  }
}

/** « Enregistrer la note » from the ADD form: client-side mirror of the
 *  remember semantics. global OMITS the key from the body (a global note
 *  carries none); field/entry REQUIRE a non-empty key. The text is sent
 *  as typed (the server trims; a whitespace-only text is refused there). */
async function saveNoteFromForm() {
  const scopeEl = document.getElementById("note-scope");
  const keyInput = document.getElementById("note-key");
  const textEl = document.getElementById("note-text");
  const scope = scopeEl?.value || "global";
  const key = (keyInput?.value ?? "").trim();
  const text = textEl?.value ?? "";
  if (text.trim() === "") {
    showMsg("notes-msg", "Écrivez le texte de la note.");
    return;
  }
  const payload = { scope };
  if (scope === "field" || scope === "entry") {
    if (key === "") {
      showMsg("notes-msg", "Une note de portée champ ou fiche doit porter une clé (nom du champ ou id de la fiche).");
      return;
    }
    payload.key = key;
  }
  const btn = document.getElementById("notes-save");
  if (btn) btn.disabled = true;
  try {
    await saveNote(payload, () => {
      // The typed values never stay in the form (the next note starts clean)
      if (keyInput) keyInput.value = "";
      if (textEl) textEl.value = "";
    });
  } finally {
    if (btn) btn.disabled = false;
  }
}

/** « Modifier » (inline edit): swaps the row's text for a textarea — the
 *  scope/key are NOT editable here (renaming = create a new note + forget
 *  the old one, per the help text); POSTs the SAME note's scope/key with
 *  the edited text through the shared sender. Cancel restores the view. */
function startNoteEdit(row, note) {
  const textEl = row.querySelector(".note-text");
  if (!textEl || row.querySelector(".note-edit-zone")) return; // edit already open
  showMsg("notes-msg", "");
  const editor = document.createElement("div");
  editor.className = "note-edit-zone";
  editor.innerHTML =
    `<textarea class="note-edit-text" maxlength="500" rows="4" spellcheck="false" aria-label="Texte modifié de la note"></textarea>` +
    `<div class="note-edit-actions">` +
    `<button type="button" class="agent-run-btn note-edit-save">Enregistrer</button>` +
    `<button type="button" class="chat-clear-btn note-edit-cancel">Annuler</button>` +
    `</div>`;
  const area = editor.querySelector(".note-edit-text");
  area.value = note.text ?? "";
  textEl.hidden = true;
  for (const btn of row.querySelectorAll(".note-edit, .note-delete")) btn.hidden = true;
  row.insertBefore(editor, textEl.nextSibling);
  const restore = () => {
    editor.remove();
    textEl.hidden = false;
    for (const btn of row.querySelectorAll(".note-edit, .note-delete")) btn.hidden = false;
  };
  const saveBtn = editor.querySelector(".note-edit-save");
  saveBtn.addEventListener("click", async () => {
    saveBtn.disabled = true;
    try {
      await saveNote({ scope: note.scope, key: note.key ?? null, text: area.value }, restore);
    } finally {
      saveBtn.disabled = false;
    }
    // A 200 rebuilt the whole list (the editor row is gone); on a refusal
    // the editor stays open with the re-enabled button.
  });
  const cancelBtn = editor.querySelector(".note-edit-cancel");
  cancelBtn.addEventListener("click", restore);
}

/** « Oublier »: French confirm, then POST /delete and refresh the list.
 *  Idempotent server-side (an unknown id still answers ok); the note is
 *  archived in the store's retired list, not destroyed. */
async function deleteNote(id) {
  if (!window.confirm(`Oublier la note « ${id} » ? Elle disparaît de la mémoire de l'agent mais reste archivée dans le fichier de l'agent.`)) {
    return;
  }
  showMsg("notes-msg", "");
  const res = await postJson(NOTES_DELETE_PATH, { id });
  if (res.ok) {
    showMsg("notes-msg", `Note « ${id} » oubliée — elle reste archivée dans le fichier de l'agent.`);
    await loadNotes();
  } else {
    showMsg("notes-msg", describeStatus(res, {
      network: serverUnreachableMsg("note non oubliée"),
      auth: "l'oubli",
      fail: (s) => `Échec de l'oubli (code HTTP ${s}).`,
    }));
  }
}

/** One-time bindings of the notes editor (agent page, same-origin deploys
 *  only): the scope select toggles the key input client-side (a global note
 *  carries none), typed input clears the inline message, save triggers
 *  saveNoteFromForm. */
function bindNotesEditor() {
  const block = document.getElementById("notes-block");
  if (!block) return;
  const scope = document.getElementById("note-scope");
  const keyField = document.getElementById("note-key-field");
  const syncKey = () => {
    if (scope && keyField) keyField.hidden = scope.value !== "field" && scope.value !== "entry";
  };
  if (scope) {
    scope.addEventListener("change", syncKey);
    syncKey(); // the default global scope starts with the key input hidden
  }
  for (const id of ["note-key", "note-text"]) {
    const input = document.getElementById(id);
    if (input) input.addEventListener("input", () => showMsg("notes-msg", ""));
  }
  const save = document.getElementById("notes-save");
  if (save) save.addEventListener("click", saveNoteFromForm);
}

/** Reveals the notes editor and loads the stored list once. Visibility
 *  mirrors the connexions editor's own rule (same-origin agent page only —
 *  on a static deploy the POSTs are unusable, so the block never shows)
 *  WITHOUT the agent-configured gate: the notes GET answers regardless,
 *  which is why #historique must stay hostable for it (statusUI.notesShown). */
async function initNotes() {
  const block = document.getElementById("notes-block");
  if (!block) return;
  statusUI.notesShown = true;
  block.hidden = false;
  const save = document.getElementById("notes-save");
  if (save) save.hidden = false; // revealed with the block (ships hidden)
  await loadNotes();
}

/* ------------------------------ Navigateur de l'agent (browser profile reset, agent page) ------------------------------ */

/** Renders the browser reset block from a /api/status payload — same call
 *  sites and REMOTE_MODE rule as renderScheduleEditor. Visible same-origin
 *  once ANY status payload is known (the profile path is a serve-level
 *  setting, surfaced with or without a configured agent — like the
 *  connexions block, without the agent-configured gate). null profile =
 *  transient mode: the « profil transitoire » line + a disabled button
 *  (nothing is persisted, nothing to reset). A failed status fetch hides
 *  the block again (hide-on-failure rule of the dynamic blocks). */
function renderBrowserClearBlock(status) {
  const block = document.getElementById("browser-clear-block");
  if (!block) return;
  if (REMOTE_MODE) {
    // Static deploy: the site never POSTs (no auth token) — never shows
    block.hidden = true;
    return;
  }
  const profile = status?.agent ? status.agent.browserProfile : undefined;
  if (profile === undefined) {
    // No usable status payload yet (or a failed fetch): stay hidden
    block.hidden = true;
    return;
  }
  block.hidden = false;
  const line = document.getElementById("browser-profile-line");
  if (line) line.textContent = profile === null
    ? "profil transitoire — rien à réinitialiser"
    : `Profil : ${profile}`;
  const btn = document.getElementById("browser-clear-btn");
  if (btn) {
    btn.hidden = false; // revealed with the block (ships hidden)
    btn.disabled = profile === null;
  }
}

/** « Réinitialiser »: French confirm (what is lost, what is kept), then
 *  POST /api/agent/browser/clear → render the outcome in the status line.
 *  200: ok/cleared; 409: a run is active — retry after it ends; other
 *  errors: the server's error text when readable. The button stays
 *  disabled while the request is in flight. */
async function clearBrowserProfile() {
  const profile = statusUI.lastAgentStatus?.agent?.browserProfile;
  if (!profile) return; // transient mode: the disabled button guards this too
  if (!window.confirm("Réinitialise le navigateur de l'agent : ferme le navigateur et efface son profil — toutes les sessions enregistrées (connexions aux sites) sont déconnectées. Les identifiants stockés (connexions & TOTP) sont conservés.")) {
    return;
  }
  const btn = document.getElementById("browser-clear-btn");
  if (btn) btn.disabled = true;
  showMsg("browser-clear-status", "");
  const res = await postJson(BROWSER_CLEAR_PATH);
  if (res.ok) {
    if (res.body && res.body.cleared === true) {
      // The profile is recreated on the agent's next browser use
      showMsg("browser-clear-status", "Profil réinitialisé ; les sites se reconnecteront à la prochaine navigation.");
    } else {
      showMsg("browser-clear-status", "Profil transitoire — rien à réinitialiser.");
    }
  } else {
    // 409: a run is active; other errors (400/500): the server's error text
    showMsg("browser-clear-status", describeStatus(res, {
      network: serverUnreachableMsg("profil non réinitialisé"),
      busy: "Une mise à jour est en cours — réessaie après la fin de l'exécution.",
      auth: "la réinitialisation",
      passthrough: { statuses: "any", fallback: (s) => `Échec de la réinitialisation (code HTTP ${s}).` },
      fail: (s) => `Échec de la réinitialisation (code HTTP ${s}).`,
    }));
  }
  // Restore the button: enabled only when a persistent profile exists
  if (btn) btn.disabled = statusUI.lastAgentStatus?.agent?.browserProfile == null;
}

/* ------------------------------ Discussion avec l'agent (chat page) ------------------------------ */

/** Mutable chat-waiting state; single owner of the EventSource, the fallback
 *  poller and the pending assistant bubble (same single-owner pattern as wf). */
const chat = {
  running: false,       // waiting for the agent's reply (a run is active)
  expectedRunId: null,  // runId from our own accepted POST (null = boot-waiting)
  adoptedRunId: null,   // runId of the run currently watched on the stream
  es: null,             // live SSE EventSource (null when closed)
  errCount: 0,          // consecutive SSE errors → poll fallback
  pollToken: null,      // generation token of the fallback poller (null = stopped)
  pollTimer: null,
  pollStarted: 0,       // fallback start instant (bounded by WORKFLOW_POLL_MAX_MS)
  rewatchCount: 0,      // consecutive finish→rewatch cycles (hot-loop safety)
  finishing: false,     // finishChat guard (runFinished frame and a no-run snapshot can race)
  pendingBubble: null,  // pending assistant bubble currently on screen
};

/** True when stream events may be attributed to the watched run: either we
 *  started it ourselves (expectedRunId matches) or we boot-wait without any
 *  expectation and adopt whatever run is live (single-run guard — no second
 *  run can take the slot while we wait). */
function chatRunAdopted() {
  return chat.expectedRunId == null || chat.adoptedRunId == null || chat.adoptedRunId === chat.expectedRunId;
}

/** Sticky-bottom window (px): a transcript scrolled within this distance of
 *  its bottom counts as « pinned » — the reader is following the live flow. */
const CHAT_PIN_THRESHOLD_PX = 48;

/** True when the transcript is (still) near its bottom, i.e. live appends may
 *  keep it anchored there. Never yanks: callers gate their scrolls on this. */
function chatScrollPinned(zone) {
  return zone.scrollHeight - zone.scrollTop - zone.clientHeight < CHAT_PIN_THRESHOLD_PX;
}

/** Sticky-follow across one transcript mutation: the pinned state is measured
 *  BEFORE `mutate()` grows the transcript, then the landing happens after it.
 *  Measuring after the growth would read the append's own push — a tall final
 *  reply or a wholesale rebuild can carry an at-bottom reader more than the
 *  48 px pin window away, so the gate would wrongly read « unpinned » and the
 *  reply would stay below the fold (once broken, small later appends can
 *  never re-pin). `mutate` runs synchronously; without a transcript zone it
 *  just runs. */
function chatFollow(mutate) {
  const zone = document.getElementById("chat-transcript");
  if (!zone) { mutate(); return; }
  const pinned = chatScrollPinned(zone); // measured BEFORE the growth
  mutate();
  if (pinned) zone.scrollTop = zone.scrollHeight;
}

/** Forced sticky-bottom scroll of the transcript — the reader's own actions
 *  only (send, boot render, post-clear render). Live-append paths must go
 *  through chatFollow instead: this one measures the current state, which is
 *  the wrong moment for a mutation that grows the transcript first. */
function scrollChatToBottom(force = false) {
  const zone = document.getElementById("chat-transcript");
  if (!zone) return;
  if (force || chatScrollPinned(zone)) zone.scrollTop = zone.scrollHeight;
}

function showChatMsg(msg) {
  const el = document.getElementById("chat-msg");
  if (el) el.textContent = msg;
}

/** Send + clear stay disabled while a run is active. The stop button follows
 *  the waiting state: hidden+disabled when idle, visible+enabled while
 *  watching a run (enterWaiting flips it on through this same call). A
 *  stopped/timed-out run re-enables it only via the waiting end —
 *  setChatControls(false) hides it again for the idle state. */
function setChatControls(running) {
  const send = document.getElementById("chat-send");
  const clear = document.getElementById("chat-clear");
  const stop = document.getElementById("chat-stop");
  if (send) send.disabled = running;
  if (clear) clear.disabled = running;
  if (stop) {
    stop.hidden = !running;
    stop.disabled = !running;
  }
}

/** Local time "14:05:32" under a bubble; empty when the record carries no
 *  usable timestamp. */
function chatTimestampHtml(ts) {
  const time = formatTimeSeconds(ts);
  return time ? `<span class="chat-ts">${escapeHtml(time)}</span>` : "";
}

/** French token count: full grouping below 10 000 ("1 432"), then the "k"/
 *  "M" short forms ("24,5 k"). null when the value is not a usable number. */
function fmtTokenCount(n) {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return null;
  if (n < 10000) return n.toLocaleString("fr-FR");
  if (n < 1000000) return `${(n / 1000).toLocaleString("fr-FR", { maximumFractionDigits: 1 })} k`;
  return `${(n / 1000000).toLocaleString("fr-FR", { maximumFractionDigits: 1 })} M`;
}

/** "≈ 0,0122 $" style USD figure (fr-FR decimal comma, 4 significant digits);
 *  the « ≈ » marks every displayed cost as possibly an estimate (catalog
 *  list price or operator rates, per the server's costSource). null when
 *  the value is not a usable number. */
function fmtCostUsd(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return `≈ ${value.toLocaleString("fr-FR", { maximumSignificantDigits: 4 })} $`;
}

/** Tooltip naming where a usage cost figure comes from (matches the
 *  server's costSource values; anything unknown degrades to the
 *  tokens-only wording). */
function usageCostTitle(source) {
  if (typeof source === "string" && source) {
    return USAGE_SOURCE_TITLES[source] ?? USAGE_SOURCE_TITLE_NONE;
  }
  return USAGE_SOURCE_TITLE_NONE;
}

/** Grey micro-line under a successful assistant bubble, naming the run's
 *  token usage (+ the resolved cost line when the cost source could be
 *  established): "1 432 tok. in · 210 tok. out · ≈ 0,0122 $". Empty when the
 *  record carries no usage (user/error records, older servers, provider
 *  reporting nothing) — rows render exactly as before. */
function chatUsageLineHtml(usage) {
  if (!usage || typeof usage !== "object") return "";
  const parts = [];
  const input = fmtTokenCount(usage.inputTokens);
  const output = fmtTokenCount(usage.outputTokens);
  if (input) parts.push(`${input} tok. in`);
  if (output) parts.push(`${output} tok. out`);
  const cost = fmtCostUsd(usage.costUsd);
  if (cost) parts.push(cost);
  if (!parts.length) return "";
  const text = parts.join(" · ");
  return `<span class="chat-usage-line" title="${escapeHtml(usageCostTitle(usage.costSource))}">${escapeHtml(text)}</span>`;
}

/** Session usage chip (#chat-usage, sits right above the transcript), fed
 *  from the GET usage totals on every wholesale render:
 *  "Session : 12 échanges · ≈ 0,094 $" — tokens-only variant "Session :
 *  12 échanges · 24,5 k tokens". Hidden while the session counts no usage
 *  (fresh page, or right after a chat clear) and on data-less renders
 *  (busy-clear re-sync, failures). Same tooltip treatment as the bubble
 *  micro-line. */
function renderChatUsage(usage) {
  const el = document.getElementById("chat-usage");
  if (!el) return;
  if (!usage || typeof usage !== "object" || !(usage.turns > 0)) {
    el.hidden = true;
    el.removeAttribute("title");
    el.textContent = "";
    return;
  }
  const turns = Number(usage.turns).toLocaleString("fr-FR");
  const parts = [
    `Session : ${turns} ${usage.turns === 1 ? "échange" : "échanges"}`,
  ];
  // The chip shows the cost when known (the plan's session shape), else the
  // session token total (totalTokens, or input+output when the provider
  // never reported their sum).
  const cost = fmtCostUsd(usage.costUsd);
  const totalTokens = typeof usage.totalTokens === "number"
    ? usage.totalTokens
    : (typeof usage.inputTokens === "number" && typeof usage.outputTokens === "number"
      ? usage.inputTokens + usage.outputTokens
      : null);
  if (cost) {
    parts.push(cost);
  } else {
    const tokens = fmtTokenCount(totalTokens);
    if (tokens) parts.push(`${tokens} tokens`);
  }
  el.textContent = parts.join(" · ");
  el.title = usageCostTitle(usage.costSource);
  el.hidden = false;
}

/** One transcript row per message — shared by wholesale renders and live
 *  appends. User content stays plain text (textContent: user input must never
 *  become HTML); assistant content goes through renderMarkdown (sanitized,
 *  escapeHtml fallback without the CDN stack). An assistant record may also
 *  carry a non-empty `activity` array (persisted tool calls): it renders as a
 *  collapsed <details> block inside the bubble, above the reply text
 *  (makeChatActivityDetails); records without it render exactly as before. */
function makeUserRow(text, ts) {
  const row = document.createElement("div");
  row.className = "chat-row chat-row-user";
  const bubble = document.createElement("div");
  bubble.className = "chat-bubble chat-bubble-user";
  bubble.textContent = String(text ?? "");
  row.appendChild(bubble);
  row.insertAdjacentHTML("beforeend", chatTimestampHtml(ts));
  return row;
}

function makeAssistantRow(text, ts, activity, usage) {
  const row = document.createElement("div");
  row.className = "chat-row chat-row-assistant";
  const bubble = document.createElement("div");
  bubble.className = "chat-bubble chat-bubble-assistant";
  const details = makeChatActivityDetails(activity);
  if (details) bubble.appendChild(details);
  // The markdown output must keep its nodes as direct bubble children (the
  // :first-child/:last-child spacing rules rely on it): append after the
  // activity block instead of assigning bubble.innerHTML wholesale.
  bubble.insertAdjacentHTML("beforeend", renderMarkdown(String(text ?? "")));
  row.appendChild(bubble);
  // Usage micro-line under the timestamp (absent when the record carries
  // none — renders exactly as before).
  row.insertAdjacentHTML("beforeend", chatTimestampHtml(ts) + chatUsageLineHtml(usage));
  return row;
}

/** Assistant error record: optional reply text above the error line itself;
 *  a persisted tool-activity block (see makeChatActivityDetails) sits above
 *  both when the record carries one. */
function makeErrorRow(rec) {
  const row = document.createElement("div");
  row.className = "chat-row chat-row-assistant";
  const bubble = document.createElement("div");
  bubble.className = "chat-bubble chat-bubble-assistant chat-bubble-error";
  const details = makeChatActivityDetails(rec.activity);
  if (details) bubble.appendChild(details);
  const text = String(rec.text ?? "");
  bubble.insertAdjacentHTML("beforeend",
    (text ? renderMarkdown(text) : "") +
    `<div class="chat-err-line">⚠ ${escapeHtml(String(rec.error ?? "Erreur inconnue."))}</div>`);
  row.appendChild(bubble);
  row.insertAdjacentHTML("beforeend", chatTimestampHtml(rec.ts));
  return row;
}

/** Wholesale transcript render from the authoritative server state — the
 *  dedupe path for boot, runFinished and poll fallback. Never merge with a
 *  locally-built view: the GET answer is the single truth.
 *  force (boot render, post-clear render) lands the reader at the bottom; a
 *  normal call (poll tick, run finish, busy re-sync) lands there only for a
 *  reader who was pinned BEFORE the rebuild grows the transcript, and
 *  otherwise restores the pre-render reading position exactly, so a 2 s poll
 *  refresh never yanks someone reading an older message. */
function renderChatTranscript(messages, force = false) {
  const zone = document.getElementById("chat-transcript");
  if (!zone) return;
  // Both decisions are captured BEFORE the content is touched: wasPinned is
  // what decides the bottom landing after the refill — re-measuring then
  // would read a transcript possibly grown past the pin threshold (a tall
  // assistant row pushing an at-bottom reader away) and wrongly skip the
  // landing. savedTop keeps the exact restore position; the wipe itself does
  // not reset the scroll in this synchronous sequence (no layout runs between
  // the wipe and the refill), the save/restore is for safety and clarity
  // across any future async gap between the two steps.
  const wasPinned = force || chatScrollPinned(zone);
  const savedTop = !wasPinned ? zone.scrollTop : null;
  zone.innerHTML = "";
  chat.pendingBubble = null;
  for (const rec of Array.isArray(messages) ? messages : []) {
    if (!rec || typeof rec !== "object") continue;
    if (rec.role === "user") {
      zone.appendChild(makeUserRow(rec.text, rec.ts));
    } else if (rec.role === "assistant") {
      // rec.activity (absent on older servers / user records) flows to the
      // collapsed block builder, rec.usage (successful turns only) to the
      // grey micro-line — rows without them render exactly as before.
      zone.appendChild(rec.error ? makeErrorRow(rec) : makeAssistantRow(rec.text, rec.ts, rec.activity, rec.usage));
    }
  }
  if (savedTop !== null) {
    zone.scrollTop = savedTop;
  } else {
    zone.scrollTop = zone.scrollHeight; // wasPinned pre-growth, never re-measured
  }
}

/** Live append right after an accepted POST: the server persists the user
 *  message too, so the next authoritative render shows the same bubble.
 *  The reader's own send always scrolls — the one forced append. */
function appendUserBubble(text) {
  const zone = document.getElementById("chat-transcript");
  if (!zone) return;
  zone.appendChild(makeUserRow(text, null));
  scrollChatToBottom(true);
}

/** Pending assistant bubble ("L'agent travaille…" + tool-activity lines).
 *  Never duplicated: a still-connected bubble is reused. */
function addPendingBubble() {
  const zone = document.getElementById("chat-transcript");
  if (!zone) return;
  if (chat.pendingBubble && chat.pendingBubble.isConnected) return;
  chatFollow(() => {
    const row = document.createElement("div");
    row.className = "chat-row chat-row-assistant";
    const bubble = document.createElement("div");
    bubble.className = "chat-bubble chat-bubble-assistant chat-bubble-pending";
    bubble.innerHTML =
      `<div class="chat-activity" hidden></div>` +
      `<span class="chat-pending-status">L'agent travaille…</span>`;
    row.appendChild(bubble);
    zone.appendChild(row);
    chat.pendingBubble = bubble;
  });
}

/** Activity container of the pending bubble; un-hidden by the first line. */
function chatActivityZone() {
  const zone = chat.pendingBubble ? chat.pendingBubble.querySelector(".chat-activity") : null;
  if (zone) zone.hidden = false;
  return zone;
}

function clearChatActivity() {
  const zone = chat.pendingBubble ? chat.pendingBubble.querySelector(".chat-activity") : null;
  if (zone) {
    zone.innerHTML = "";
    zone.hidden = true;
  }
}

/**
 * Bounded single-line preview of any API text — shared by the chat activity
 * lines and the /agent screen tab strip.
 */
function previewLine(s, max) {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/** One tool-activity line per event, as a standalone node (no scrolling):
 *  the single line builder behind both the live pending-bubble appends (which
 *  scroll per line) and the wholesale renders (collapsed details block,
 *  poll-tick rebuild — the caller owns the single scroll at the end).
 *  The caller has already checked ev.type; unknown fields degrade via ?? "". */
function chatActivityCallLine(ev) {
  const line = document.createElement("div");
  line.className = "chat-act-line";
  line.innerHTML =
    `<span class="chat-act-mark">▸</span> ` +
    `<code class="chat-act-tool">${escapeHtml(String(ev.tool ?? ""))}(${escapeHtml(previewLine(ev.argsPreview, CHAT_ACTIVITY_MAX))})</code>`;
  return line;
}

/** Result-line twin of chatActivityCallLine — same node-only builder (no
 *  scrolling, wholesale renders scroll once at the end), same rules: the
 *  caller has already checked ev.type; unknown fields degrade via ?? "". */
function chatActivityResultLine(ev) {
  const ok = ev.ok === true;
  const dur = fmtDuration(ev.durationMs);
  const line = document.createElement("div");
  line.className = "chat-act-line";
  line.innerHTML =
    `<span class="${ok ? "chat-act-ok" : "chat-act-err"}">${ok ? "✔" : "✖"}</span> ` +
    `<span class="chat-act-toolname">${escapeHtml(String(ev.tool ?? ""))}</span>` +
    (dur ? ` <span class="chat-act-dur">(${escapeHtml(dur)})</span>` : "");
  return line;
}

/** Collapsed tool-activity block inside an assistant transcript bubble — the
 *  persisted equivalent of the pending bubble's live lines (same line markup,
 *  folded into a native <details> the reader expands by clicking). Returns
 *  null when the record carries nothing renderable (absent/empty array —
 *  older servers omit the field entirely — or only unknown event types), so
 *  the row renders exactly as before. */
function makeChatActivityDetails(activity) {
  if (!Array.isArray(activity) || activity.length === 0) return null;
  const calls = activity.filter((ev) => ev && ev.type === "toolCall").length;
  const details = document.createElement("details");
  details.className = "chat-act-details";
  // Collapsed by default (no open attribute); the label counts the calls.
  const summary = document.createElement("summary");
  summary.textContent = calls === 1 ? "⚙ 1 appel d'outil" : `⚙ ${calls} appels d'outils`;
  details.appendChild(summary);
  const inner = document.createElement("div");
  inner.className = "chat-act-inner";
  for (const ev of activity) {
    if (!ev || typeof ev !== "object") continue;
    if (ev.type === "toolCall") inner.appendChild(chatActivityCallLine(ev));
    else if (ev.type === "toolResult") inner.appendChild(chatActivityResultLine(ev));
    // unknown event types: skip defensively (same spirit as the workflow renderer)
  }
  if (!inner.children.length) return null;
  details.appendChild(inner);
  return details;
}

/** Live pending-bubble appends: same line nodes, one scroll per line so the
 *  activity streams visibly from the bottom (wholesale renders never scroll
 *  here — they scroll once at the end). */
function appendChatActivityCall(ev, zone = chatActivityZone()) {
  if (!zone) return;
  chatFollow(() => zone.appendChild(chatActivityCallLine(ev)));
}

function appendChatActivityResult(ev, zone = chatActivityZone()) {
  if (!zone) return;
  chatFollow(() => zone.appendChild(chatActivityResultLine(ev)));
}

function appendChatActivityLagged(ev) {
  const zone = chatActivityZone();
  if (!zone) return;
  const dropped = Number(ev.dropped);
  chatFollow(() => {
    const line = document.createElement("div");
    line.className = "chat-act-line chat-act-lag";
    line.textContent = `⚠ ${Number.isFinite(dropped) ? dropped : 0} événements manqués (flux ralenti)`;
    zone.appendChild(line);
  });
}

/** Wholesale rebuild of the activity lines (workflow snapshot or a fallback
 *  poll tick — dedupe-safe). The whole rebuild runs inside ONE chatFollow:
 *  reusing the per-line live appenders here would re-measure after each line
 *  already grew the bubble, so they are replaced by the raw line builders. */
function renderChatActivity(events) {
  const zone = chat.pendingBubble ? chat.pendingBubble.querySelector(".chat-activity") : null;
  if (!zone) return;
  chatFollow(() => {
    zone.innerHTML = "";
    for (const ev of Array.isArray(events) ? events : []) {
      if (!ev || typeof ev !== "object") continue;
      if (ev.type === "toolCall") zone.appendChild(chatActivityCallLine(ev));
      else if (ev.type === "toolResult") zone.appendChild(chatActivityResultLine(ev));
    }
    zone.hidden = zone.children.length === 0;
  });
}

/** finalReply frame → show the markdown reply immediately in the pending
 *  bubble; the bubble stays "pending" until the authoritative re-render. The
 *  markdown reply can be tall — the follow decision is measured BEFORE it
 *  grows the transcript (chatFollow), otherwise it would push an at-bottom
 *  reader past the pin threshold and strand itself below the fold. */
function showChatFinalReply(ev) {
  const bubble = chat.pendingBubble;
  if (!bubble || !bubble.isConnected) return;
  chatFollow(() => {
    const status = bubble.querySelector(".chat-pending-status");
    if (status) status.hidden = true;
    const old = bubble.querySelector(".chat-reply");
    if (old) old.remove();
    const reply = document.createElement("div");
    reply.className = "chat-reply";
    reply.innerHTML = renderMarkdown(String(ev.text ?? ""));
    bubble.appendChild(reply);
  });
}

/** Enters the waiting state: pending bubble + watch on the live workflow
 *  stream. runId comes from the accepted POST (null while boot-waiting: the
 *  single-run guard makes the next run on the stream the watched one). The
 *  waiting state also exposes the « Arrêter » stop button (setChatControls). */
function enterWaiting(runId) {
  chat.running = true;
  chat.expectedRunId = runId ?? null;
  chat.adoptedRunId = null;
  stopChatStream();
  stopChatPoll();
  showChatMsg("");
  addPendingBubble();
  setChatControls(true);
  startChatStream();
}

/** Opens the chat watch stream exactly once per waiting session. */
function startChatStream() {
  if (chat.es || !chat.running) return;
  openSseStream(chat, WORKFLOW_STREAM_PATH, {
    onSnapshot: onChatSnapshot,
    onFrame: handleChatEvent,
    errLimit: WORKFLOW_ERR_LIMIT,
    startPoll: startChatPoll,
  });
}

function stopChatStream() {
  stopSseStream(chat);
}

/** SSE snapshot frame: adopt the live run (activity lines rebuilt wholesale)
 *  or, when no run is active at connect time, hand the question back to the
 *  authoritative endpoint (run ended before the stream opened, or the waiting
 *  flag was stale). */
function onChatSnapshot(snap) {
  if (!chat.es) return; // waiting session already ended
  if (snap && snap.run && snap.run.running) {
    if (chat.expectedRunId && snap.run.runId !== chat.expectedRunId) return; // foreign run
    chat.adoptedRunId = snap.run.runId ?? null;
    chat.rewatchCount = 0;
    renderChatActivity(Array.isArray(snap.events) ? snap.events : []);
    return;
  }
  void finishChat();
}

/** Live workflow frames: runStart adopts the fresh run (activity resets),
 *  tool lines append, finalReply shows the reply early, runFinished ends the
 *  watch with an authoritative re-render. */
function handleChatEvent(ev) {
  if (!chat.es) return; // waiting session already ended
  if (!ev || typeof ev.type !== "string") return;
  switch (ev.type) {
    case "runStart": {
      if (chat.expectedRunId && ev.runId !== chat.expectedRunId) return;
      chat.adoptedRunId = ev.runId ?? null;
      chat.rewatchCount = 0;
      clearChatActivity(); // fresh run → fresh activity lines
      return;
    }
    case "toolCall":
      if (!chatRunAdopted()) return;
      appendChatActivityCall(ev);
      return;
    case "toolResult":
      if (!chatRunAdopted()) return;
      appendChatActivityResult(ev);
      return;
    case "eventsLagged":
      if (!chatRunAdopted()) return;
      appendChatActivityLagged(ev);
      return;
    case "finalReply":
      if (!chatRunAdopted()) return;
      showChatFinalReply(ev);
      return;
    case "runFinished":
      // runFinished frames carry no runId: attribution comes from the adopted
      // run (frames for an un-adopted run's lifetime cannot appear under the
      // single-run guard — a finish we see belongs to the run we watch).
      if (!chatRunAdopted()) return;
      void finishChat();
      return;
    default:
      return; // unknown event type: ignore defensively
  }
}

function stopChatPoll() {
  stopBoundedPoll(chat);
}

/** SSE fallback: poll the authoritative transcript every ~2 s while the run
 *  is going (same cadence and bound as the workflow fallback). Wholesale
 *  renders dedupe; tool-activity lines rebuild from /api/agent/workflow. */
function startChatPoll() {
  runBoundedPoll(chat, {
    ms: WORKFLOW_POLL_MS,
    maxMs: WORKFLOW_POLL_MAX_MS,
    tick: pollChatTick,
    onBound() {
      // Too-long wait: the same idle teardown as the done/unavailable branches
      chat.running = false;
      chat.pendingBubble?.remove();
      chat.pendingBubble = null;
      setChatControls(false);
      showChatMsg("L'attente a été trop longue — rechargez la page pour voir le résultat.");
    },
  });
}

async function pollChatTick(token) {
  const r = await refreshChatState();
  if (chat.pollToken !== token) return false; // ended elsewhere meanwhile
  if (r.json) {
    if (r.json.running) {
      addPendingBubble(); // recreated fresh after the wholesale render
    } else {
      stopChatPoll();
      chat.running = false;
      chat.pendingBubble = null;
      setChatControls(false);
      return false;
    }
    // Still running: rebuild the activity lines from the live workflow
    // session (best effort — the display is decorative).
    try {
      const wfres = await fetch(apiUrl(WORKFLOW_PATH));
      if (wfres.ok) {
        const snap = await wfres.json();
        if (snap && snap.run && snap.run.running) {
          renderChatActivity(snap.events || []);
        }
      }
    } catch {
      /* activity display is best-effort */
    }
  } else if (r.unavailable) {
    // Agent unconfigured mid-wait: stop waiting and say why (transient
    // failures keep polling until the bound instead).
    stopChatPoll();
    chat.running = false;
    chat.pendingBubble?.remove();
    chat.pendingBubble = null;
    setChatControls(false);
    showChatMsg("Agent indisponible pour le moment — rechargez la page pour réessayer.");
    return false;
  }
  return true;
}

/** Re-fetches the authoritative transcript and re-renders it wholesale.
 *  Returns { json } on a well-formed answer, { json: null, unavailable: true }
 *  on 503 (agent unconfigured), { json: null } on any other failure. */
async function refreshChatState() {
  try {
    const res = await fetch(apiUrl(CHAT_PATH));
    if (res.status === 503) return { json: null, unavailable: true };
    if (!res.ok) return { json: null };
    const body = await res.json();
    if (!body || !Array.isArray(body.messages)) return { json: null };
    renderChatTranscript(body.messages);
    // The wholesale render is also the session-chip refresh point (the
    // totals ride the same GET answer; absent on older servers → hidden).
    renderChatUsage(body.usage);
    return { json: body };
  } catch {
    return { json: null };
  }
}

/** Ends the waiting state: the watched run finished (or the stream lost it)
 *  → re-fetch the authoritative transcript, then either re-enter the wait
 *  (a new run took the slot right away) or restore the controls. */
async function finishChat() {
  if (chat.finishing) return;
  chat.finishing = true;
  try {
    stopChatStream();
    stopChatPoll();
    chat.adoptedRunId = null;
    const r = await refreshChatState();
    if (r.json && r.json.running) {
      if (chat.rewatchCount < CHAT_REWATCH_LIMIT) {
        chat.rewatchCount += 1;
        enterWaiting(null); // watch the run that took the slot
        return;
      }
      showChatMsg("Une autre exécution occupe l'agent — réessayez une fois terminée.");
    } else if (!r.json) {
      showChatMsg("Résultat indisponible — rechargez la page pour voir la réponse de l'agent.");
    }
    chat.running = false;
    chat.pendingBubble?.remove();
    chat.pendingBubble = null;
    setChatControls(false);
  } finally {
    chat.finishing = false;
  }
}

/** Send: POST /api/agent/chat → 202 {runId} (watch the stream), 400 / 409 /
 *  503 / others → inline French error near the input, controls re-enabled. */
async function sendChatMessage() {
  if (chat.running) return;
  const input = document.getElementById("chat-input");
  const text = (input?.value ?? "").trim();
  if (!text) {
    showChatMsg("Écrivez un message avant d'envoyer.");
    return;
  }
  const sendBtn = document.getElementById("chat-send");
  if (sendBtn) sendBtn.disabled = true;
  showChatMsg("");
  const res = await postJson(CHAT_PATH, { message: text });
  if (res.status === 202) {
    // The runId may be absent from a malformed body: boot-like watch then
    // (the single-run guard makes the next run the watched one)
    const runId = res.body?.runId ?? null;
    if (input) input.value = "";
    appendUserBubble(text);
    enterWaiting(runId);
    return; // controls stay disabled until the run ends
  }
  showChatMsg(describeStatus(res, {
    network: serverUnreachableMsg("message non envoyé"),
    busy: "Une exécution de l'agent est déjà en cours — réessayez dans un instant.",
    refused: "Message vide — rien à envoyer.",
    auth: "l'envoi",
    unavailable: AGENT_UNAVAILABLE_MSG,
    fail: (s) => `Échec de l'envoi (code HTTP ${s}).`,
  }));
  if (sendBtn) sendBtn.disabled = false; // failure path only: 202 keeps it disabled while watching
}

/** « Arrêter »: POST /api/agent/stop — best-effort cooperative stop of the
 *  run being watched (same-origin page: plain fetch, no CORS concern). The
 *  button stays disabled for the rest of the waiting state — it is re-shown
 *  re-enabled only when the watch ends (finishChat → setChatControls(false);
 *  a new waiting session re-arms it). The stopped run's finalization (audit,
 *  transcript error bubble) flows through the ordinary runFinished frames —
 *  the error record shows the raw server string "stopped by operator", the
 *  same convention as "timeout". */
async function stopChatRun() {
  if (!chat.running) return;
  const stopBtn = document.getElementById("chat-stop");
  if (stopBtn) stopBtn.disabled = true;
  showChatMsg("");
  const res = await postJson(AGENT_STOP_PATH);
  if (res.ok) {
    showChatMsg(
      res.body && res.body.stopped
        ? "Arrêt demandé — l'exécution va s'interrompre."
        : "L'exécution s'est déjà terminée.",
    );
    return; // stop accepted (or already finished): the watch closes the session
  }
  showChatMsg(describeStatus(res, {
    network: serverUnreachableMsg("arrêt non envoyé"),
    auth: "l'arrêt",
    fail: (s) => `Échec de l'arrêt (code HTTP ${s}).`,
  }));
}

/** « Effacer la conversation »: idempotent server-side clear, then the local
 *  transcript is wiped too (no confirmation asked). Blocked while running.
 *  A 200 answer can still report ok:false/busy:true (a run — chat or
 *  maintenance — started between the controls being re-enabled and the
 *  click): the server then keeps the conversation, so the local view
 *  re-syncs instead of wiping — no silent divergence with the server. */
async function clearConversation() {
  if (chat.running) return;
  showChatMsg("");
  const res = await postJson(CHAT_CLEAR_PATH);
  if (res.ok) {
    if (res.body && res.body.ok === false) {
      // Busy: nothing was cleared server-side — say so and re-sync the
      // local view with the authoritative transcript
      showChatMsg("Une exécution de l'agent est en cours — conversation non effacée.");
      await refreshChatState();
      return;
    }
    renderChatTranscript([], true); // post-clear: the transcript was just emptied
    // Real clear: the server wiped the session usage with the transcript.
    renderChatUsage(null);
    return;
  }
  showChatMsg(describeStatus(res, {
    network: serverUnreachableMsg("conversation non effacée"),
    auth: "l'effacement",
    unavailable: AGENT_UNAVAILABLE_MSG,
    fail: (s) => `Échec de l'effacement (code HTTP ${s}).`,
  }));
}

/** Chat page boot (silent-hide rules): a static deploy never POSTs → the
 *  section never shows; an unreachable server or an unconfigured agent (503)
 *  keeps it hidden too. Only a well-formed transcript answer unhides it. */
async function initChat() {
  const section = document.getElementById("chat");
  if (!section) return;
  if (REMOTE_MODE) return;
  let body = null;
  try {
    const res = await fetch(apiUrl(CHAT_PATH));
    if (!res.ok) return;
    body = await res.json();
  } catch {
    return;
  }
  if (!body || !Array.isArray(body.messages)) return;
  section.hidden = false;
  renderChatTranscript(body.messages, true); // boot render: land at the bottom
  renderChatUsage(body.usage);
  if (body.running) {
    enterWaiting(null);
  } else {
    setChatControls(false);
  }
}

/* ------------------------------ Navigation (hamburger / off-canvas panel) ------------------------------ */

/** Reduced-motion preference (drives scroll behavior of the nav). */
function prefersReducedMotion() {
  return Boolean(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
}

/** Binds the hamburger → off-canvas navigation (one-time listeners; no leak on
 *  repeated open/close). The panel lives closed in the DOM (CSS visibility)
 *  so the page keeps working without JS and nothing is tabbable while closed. */
function setupNavigation() {
  const toggle = document.getElementById("nav-toggle");
  const panel = document.getElementById("nav-panel");
  const backdrop = document.getElementById("nav-backdrop");
  const closeBtn = document.getElementById("nav-close");
  const topBtn = document.getElementById("nav-top");
  if (!toggle || !panel || !backdrop) return;

  let navOpen = false;

  // Modal truthfulness: the page sections behind the panel become inert while
  // it is open (native `inert`; feature-checked — harmless no-op elsewhere).
  // The Tab-trap below stays as the fallback for browsers without inert.
  const behind = ["main", "header", "footer"]
    .map((sel) => document.querySelector(sel))
    .filter(Boolean);

  const openNav = () => {
    navOpen = true;
    document.documentElement.classList.add("nav-open");
    toggle.setAttribute("aria-expanded", "true");
    toggle.setAttribute("aria-label", "Fermer la navigation");
    for (const el of behind) if ("inert" in el) el.inert = true;
    // Focus moves into the (modal) panel
    const first = panel.querySelector("a");
    if (first) first.focus();
  };

  const closeNav = () => {
    navOpen = false;
    document.documentElement.classList.remove("nav-open"); // scroll lock off
    toggle.setAttribute("aria-expanded", "false");
    toggle.setAttribute("aria-label", "Ouvrir la navigation");
    // inert off BEFORE focusing the toggle (it lives inside <header>)
    for (const el of behind) if ("inert" in el) el.inert = false;
    toggle.focus(); // focus always returns to the hamburger button
  };

  toggle.addEventListener("click", () => (navOpen ? closeNav() : openNav()));
  if (closeBtn) closeBtn.addEventListener("click", closeNav);
  backdrop.addEventListener("click", closeNav);
  // Clicking a link navigates AND closes: closeNav removes the scroll lock
  // synchronously, so the browser's anchor jump after the listener still lands.
  panel.addEventListener("click", (e) => {
    if (e.target.closest("a")) closeNav();
  });
  if (topBtn) {
    topBtn.addEventListener("click", () => {
      closeNav();
      window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? "auto" : "smooth" });
    });
  }
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && navOpen) closeNav();
  });
  // Minimal focus trap while the modal panel is open (Tab wraps inside it)
  panel.addEventListener("keydown", (e) => {
    if (e.key !== "Tab") return;
    const focusables = [...panel.querySelectorAll("a, button")].filter((el) => !el.disabled);
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  });
}

/** Active-page highlight: the nav link whose href matches the current page
 *  pathname gets .active + aria-current="page" (accent + dash marker).
 *  Page-based replacement for the old in-page scrollspy — the nav links are
 *  real page links now. */
function setupNavActivePage() {
  const links = [...document.querySelectorAll(".nav-links a")];
  for (const link of links) {
    try {
      if (new URL(link.getAttribute("href"), location.href).pathname === location.pathname) {
        link.classList.add("active");
        link.setAttribute("aria-current", "page");
      }
    } catch {
      /* unparseable href: skip */
    }
  }
}

/** « Agent » / « Chat » nav entries: the published static site does not ship
 *  agent.html / chat.html (the publish prunes them), so on a static deploy the
 *  entries hide at boot — no published link targets a removed page. Same
 *  STATIC_DATA detection as the « Site public » link; the markup ships shared
 *  and hiding keeps it that way (dynamic deploys keep the full nav). */
function setupNavEntries() {
  if (!STATIC_DATA) return;
  for (const link of document.querySelectorAll("#nav-panel .nav-links a")) {
    try {
      const target = new URL(link.getAttribute("href"), location.href).pathname.split("/").pop();
      if (target === "agent.html" || target === "chat.html") link.parentElement.hidden = true;
    } catch {
      /* unparseable href: skip */
    }
  }
}

/** Header « Site public » link (stable UI-chrome URL): shown ONLY on the
 *  dynamic server — the anchor ships hidden in the HTML, and the published
 *  static site receives these very files, so it stays hidden there (its data
 *  URL is the published file, not the server API). */
function setupPublicSiteLink() {
  const link = document.getElementById("public-site-link");
  if (link) link.hidden = STATIC_DATA;
}

/* ------------------------------ Errors ------------------------------ */

function showFetchError(err) {
  const zone = document.getElementById("error-zone");
  if (!zone) return;
  if (STATIC_DATA) {
    // Static deployment: there is no server to "start" — the failure is the
    // published data file itself (its config.js URL is the useful pointer).
    zone.innerHTML = `
      <div class="error-box">
        <h2 style="border:none; margin-top:0">Impossible de charger les données</h2>
        <p>${escapeHtml(err && err.message ? err.message : String(err))}</p>
        <p>Fichier de données injoignable ou invalide (<code>${escapeHtml(DATA_URL)}</code>)&nbsp;:
        vérifiez le déploiement statique et le fichier publié.</p>
      </div>`;
    return;
  }
  zone.innerHTML = `
    <div class="error-box">
      <h2 style="border:none; margin-top:0">Impossible de charger les données</h2>
      <p>${escapeHtml(err && err.message ? err.message : String(err))}</p>
      <p>${SERVER_UNREACHABLE_PREFIX} ou donnée invalide. Le site sert ses données via l'API du
      serveur dynamique (<code>/api/data</code>)&nbsp;: assurez-vous qu'il tourne.</p>
      <p>Depuis ce répertoire, lancez&nbsp;:</p>
      <p><code>airsoft-ops serve</code></p>
      <p>puis rechargez cette page.</p>
    </div>`;
}

/* ------------------------------ Init ------------------------------ */

/** Freshness span: last-verified date from the data file's meta (fallback:
 *  static text already in the HTML) — shared, rendered on every page. */
function renderVerifiedDate() {
  const verified = state.data?.meta?.lastVerified;
  const span = document.getElementById("verified-date");
  const verifiedDate = verified && /^\d{4}-\d{2}-\d{2}$/.test(verified) ? parseIso(verified) : null;
  if (
    span &&
    verifiedDate &&
    !Number.isNaN(verifiedDate.getTime()) &&
    // parseIso doesn't validate bounds (constructor rollover, e.g. 2026-13-40 → 09/02/2027):
    // component comparison, timezone-safe.
    verifiedDate.getFullYear() === +verified.slice(0, 4) &&
    verifiedDate.getMonth() === +verified.slice(5, 7) - 1 &&
    verifiedDate.getDate() === +verified.slice(8, 10)
  ) {
    span.textContent = `Données vérifiées le ${formatDate(verified)}`;
  }
}

/** Renders everything that depends on the data file — shared pieces on every
 *  page (freshness span; the sources list only where #sources-list exists,
 *  i.e. the a-propos page), page sections behind the dispatcher. */
function renderData() {
  renderVerifiedDate();
  renderSources();

  if (PAGE === "home") {
    // MAIN page: Carte → Calendrier → Tableaux (all in this DOM order)
    renderMap();
    renderNoGeo();
    renderHero();
    renderTable();
    populateDepSelect();
    // « Ma prochaine partie » card: re-rendered with the entry facts the
    // data just landed (terrain, distance, coût…) — cheap and idempotent
    renderNextGame();
    handleEntryHash();
  }
  console.info(
    `Loaded: ${REGIONS.map((r) => `${(state.data[r] || []).length} ${REGION_LABELS[r]} entries`).join(", ")}`
  );
}

/** The zone/distance filters drive both the calendar and the unified table. */
function renderFilteredViews() {
  renderHero();
  renderTable();
}

/** Bind the zone chips + max-distance input (init-time only). */
function bindTimelineFilters() {
  document.querySelectorAll(".filter-controls .chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      const key = chip.dataset.zone;
      const on = chip.getAttribute("aria-pressed") === "true";
      chip.setAttribute("aria-pressed", on ? "false" : "true");
      if (on) state.zones.delete(key);
      else state.zones.add(key);
      renderFilteredViews();
    });
  });
  const maxKmInput = document.getElementById("max-km");
  const applyMaxKm = () => {
    const v = Number(maxKmInput.value);
    if (!Number.isFinite(v)) return;
    if (v < 10 || v > 500 || v === state.maxKm) return;
    state.maxKm = v;
    renderFilteredViews();
  };
  // While typing, react only to valid in-range values (avoids jarring re-renders mid-typing)
  maxKmInput.addEventListener("input", applyMaxKm);
  // On change (blur/Enter), clamp whatever is displayed into [10, 500] so the
  // input never contradicts the filter state; an empty or non-numeric field
  // falls back to the last valid state.maxKm
  maxKmInput.addEventListener("change", () => {
    // Number("") is 0 (finite), so check for an empty field before parsing
    const raw = maxKmInput.value.trim();
    let v = raw === "" || !Number.isFinite(Number(raw)) ? state.maxKm : Number(raw);
    v = Math.min(500, Math.max(10, v));
    maxKmInput.value = String(v);
    if (v !== state.maxKm) {
      state.maxKm = v;
      renderFilteredViews();
    }
  });
}

/** Loads the data file again and re-renders (after an agent run, agent page
 *  only): the freshness span reflects the new state (the sources list live on
 *  the a-propos page; the shared render stays harmless on the other pages). */
async function refreshData() {
  try {
    await loadData();
    renderData();
  } catch {
    // Keep the current data on failure; the page remains usable
  }
}

/** Fetches the data file and validates the payload shape; throws on failure
 *  (invalid shape counts as "donnée invalide"). */
async function loadData() {
  // no-cache: static hosts (and the server) must not hide a fresh publish
  // behind a cached copy — every load and refresh revalidates.
  const res = await fetch(DATA_URL, { cache: "no-cache" });
  if (!res.ok) throw new Error(`${DATA_URL} a renvoyé le code HTTP ${res.status}`);
  const json = await res.json();
  if (!json || typeof json !== "object" || !Array.isArray(json.rennes) || !Array.isArray(json.nanterre)) {
    throw new Error("Réponse du serveur invalide (rennes / nanterre attendus).");
  }
  state.data = json;
  // Defensive: only render what actually exists in the payload. rennes and
  // nanterre were checked above; caen may be ABSENT (stale data.json without
  // the new bucket) — every REGIONS key is normalized to an array so the
  // region loops below stay simple.
  for (const r of REGIONS) {
    if (!Array.isArray(state.data[r])) state.data[r] = [];
  }
  return json;
}

/** One-time setup per page (shared pieces everywhere, page pieces behind the
 *  dispatcher): map + tables + timeline filter + info modal dialog (home),
 *  navigation + active-page highlight (all), run button + schedule editor +
 *  nextgame fetch schedule editor + connexions editor + notes editor +
 *  browser reset (agent, same-origin deploys only), chat input bindings
 *  (chat). */
function setupStatic(page) {
  if (page === "home") {
    const mapOk = initMap();
    if (!mapOk) document.querySelector(".map-legend")?.style.setProperty("opacity", ".4");
    bindTableControls();
    bindTimelineFilters();
    bindInfoDialog();
  }
  setupNavigation();
  setupNavActivePage();
  setupNavEntries();
  setupPublicSiteLink();
  if (page === "agent") {
    if (REMOTE_MODE) {
      // Static deployment: no token client-side — the update trigger is hidden
      // once here (updateRunButtonVisibility keeps it hidden on status updates)
      const btn = document.getElementById("agent-update-btn");
      if (btn) btn.hidden = true;
      // Same rule for the schedule editor (renderScheduleEditor keeps it hidden)
      const scheduleBlock = document.getElementById("schedule-block");
      if (scheduleBlock) scheduleBlock.hidden = true;
      // Same rule for the nextgame schedule editor (renderNextGameScheduleEditor
      // keeps it hidden on status updates too — the POST answers 503 unconfigured)
      const nextgameBlock = document.getElementById("nextgame-schedule-block");
      if (nextgameBlock) nextgameBlock.hidden = true;
      // Same rule for the connexions editor (initCredentials never runs)
      const credBlock = document.getElementById("credentials-block");
      if (credBlock) credBlock.hidden = true;
      // Same rule for the browser reset block (renderBrowserClearBlock
      // keeps it hidden on status updates too)
      const browserBlock = document.getElementById("browser-clear-block");
      if (browserBlock) browserBlock.hidden = true;
      // Same rule for the notes editor (initNotes never runs)
      const notesBlock = document.getElementById("notes-block");
      if (notesBlock) notesBlock.hidden = true;
    } else {
      const updateBtn = document.getElementById("agent-update-btn");
      if (updateBtn) updateBtn.addEventListener("click", triggerAgentUpdate);
      bindScheduleEditor();
      bindNextGameScheduleEditor();
      bindCredentialsEditor();
      void initCredentials(); // reveal + list load (GET-only until a save)
      bindNotesEditor();
      void initNotes(); // reveal + list load (GET-only until a save)
      const browserClearBtn = document.getElementById("browser-clear-btn");
      if (browserClearBtn) {
        browserClearBtn.addEventListener("click", clearBrowserProfile);
      }
      // Workflow-header stop button: bound ONCE by event delegation on the
      // activity zone (the header — and its button — is re-rendered
      // wholesale by the live-view snapshots/appends).
      const activityZone = document.getElementById("agent-activity");
      if (activityZone) {
        activityZone.addEventListener("click", (e) => {
          const btn = e.target.closest("#agent-run-stop");
          if (!btn || btn.disabled) return;
          btn.disabled = true; // one stop per render; the finished-state swap re-renders
          void stopAgentRun();
        });
      }
    }
  }
  if (page === "chat") {
    const sendBtn = document.getElementById("chat-send");
    const clearBtn = document.getElementById("chat-clear");
    const stopBtn = document.getElementById("chat-stop");
    const input = document.getElementById("chat-input");
    if (sendBtn) sendBtn.addEventListener("click", sendChatMessage);
    if (clearBtn) clearBtn.addEventListener("click", clearConversation);
    if (stopBtn) stopBtn.addEventListener("click", stopChatRun);
    if (input) {
      // Enter sends, Shift+Enter inserts a newline (standard chat-input
      // behavior; isComposing keeps IME composition from sending)
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
          e.preventDefault();
          sendChatMessage();
        }
      });
    }
  }
}

function init() {
  setupStatic(PAGE);
  loadData()
    .then(renderData)
    .catch((err) => showFetchError(err));

  // Pill on every page; the workflow block and history list are agent-page-only
  // (their DOM is absent on the home page — both are null-guarded anyway)
  loadAgentStatus().then(() => {
    if (PAGE === "agent" && statusUI.agentConfigured) {
      void initAgentActivity();
      initAgentScreen(); // « Écran de l'agent » viewer, next to the workflow block
    }
    // Chat page: the same viewer folded into a collapsible panel inside #chat.
    // The REMOTE_MODE guard inside initAgentScreen stays authoritative — on a
    // static deploy #chat never unhides anyway, so nothing shows regardless.
    if (PAGE === "chat" && statusUI.agentConfigured) initAgentScreen();
  });
  if (PAGE === "agent") loadHistory();
  if (PAGE === "chat") void initChat(); // silent-hide on remote deploys / unconfigured agent
  // « Ma prochaine partie »: card + calendar marker (home) and the daily
  // fetch editor seed (agent) — silent degrade on REMOTE_MODE/failure
  if (PAGE === "home" || PAGE === "agent") void initNextGame();
}

init();