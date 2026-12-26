// The page around the globe: fetches /api/traffic, paints the countries, runs the
// controls and fills in the lists. The drawing itself is in globe.js.
import { createGlobe } from "./globe.js";

const $ = (s) => document.querySelector(s);
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
};
const HUMAN = [0, 212, 255], MIDDLE = [138, 92, 255], BOT = [255, 0, 128];
const REFRESH = 3 * 60 * 1000;
// The "Both" colour scale runs from this % of bots to that %.
const SCALE = [10, 70];

const names = new Intl.DisplayNames(["en"], { type: "region" });
const nameOf = (code) => { try { return names.of(code); } catch { return code; } };
const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
const pct = (v) => (v >= 10 ? v.toFixed(0) : v >= 0.1 ? v.toFixed(1) : v >= 0.01 ? v.toFixed(2) : "<0.01") + "%";
const clock = (s) => new Date(s * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const span = (secs) => {
  const m = Math.max(1, Math.round(secs / 60));
  return m < 60 ? `${m} min` : m < 2880 ? `${Math.round(m / 60)} hr` : `${Math.round(m / 1440)} days`;
};
const lower = (s) => (s || "").toLowerCase().replaceAll("_", " ");

let globe, report, view = "both", chosen = null, flowsFrom;

/* ── Figures worked out from the report ── */
const T = () => report?.traffic.data;
function country(code) {
  const t = T();
  if (!t) return null;
  const h = t.human[code] || 0, b = t.bots[code] || 0;
  if (!h && !b) return null;
  // Turn "share of the world's bots" and "share of the world's humans" into
  // "how much of this country's own traffic is bots".
  const bots = b * t.botShare, humans = h * (100 - t.botShare);
  const whole = h > 0 && b > 0; // both lists stop at 200 places
  return { human: h, bots: b, all: (bots + humans) / 100, botPart: whole ? (100 * bots) / (bots + humans) : null };
}
// Traffic is hugely uneven, so brightness follows a log scale from 0.005% to 20%.
const strength = (share) => (share > 0 ? 0.12 + 0.88 * Math.min(1, Math.max(0, Math.log10(share / 0.005) / Math.log10(20 / 0.005))) : 0);

function paint() {
  globe?.paint((code) => {
    const c = country(code);
    if (!c) return null;
    if (view === "human") return c.human ? { rgb: HUMAN, strength: strength(c.human) } : null;
    if (view === "bots") return c.bots ? { rgb: BOT, strength: strength(c.bots) } : null;
    if (c.botPart === null) return null;
    const x = Math.min(1, Math.max(0, (c.botPart - SCALE[0]) / (SCALE[1] - SCALE[0])));
    return { rgb: x < 0.5 ? mix(HUMAN, MIDDLE, x * 2) : mix(MIDDLE, BOT, x * 2 - 1), strength: strength(c.all) };
  });
  const [bar, from, to] = $("#tg-scale").children;
  bar.className = `is-${view}`;
  [from.textContent, to.textContent] = view === "both" ? [`${SCALE[0]}% bots`, `${SCALE[1]}% bots`] : ["Less traffic", "More traffic"];
}

/* ── Traffic arcs: real volumes, guessed destinations ── */
function picker(shares) {
  const list = Object.entries(shares).filter(([c, v]) => globe.has(c) && v > 0);
  let sum = 0;
  const steps = list.map(([c, v]) => [(sum += v), c]);
  return () => { const r = Math.random() * sum; return steps.find(([s]) => s >= r)?.[1]; };
}
function setFlows() {
  const t = T();
  if (!t) return globe.flows(null);
  const people = picker(t.human), bots = picker(t.bots);
  const anywhere = picker(Object.fromEntries(globe.codes.map((c) => [c, country(c)?.all || 0])));
  globe.flows(() => {
    const bot = view === "bots" || (view === "both" && Math.random() * 100 < t.botShare);
    const from = (bot ? bots : people)();
    let to = anywhere();
    for (let i = 0; i < 4 && to === from; i++) to = anywhere();
    return { from, to, rgb: (bot ? BOT : HUMAN).map((v) => v / 255) };
  });
}

/* ── Outages from both sources, one line per place ── */
function outages() {
  const now = report.now;
  const sure = (report.confirmed.data || []).filter((o) => o.active || now - o.end < 86400).map((o) => ({ ...o, confirmed: true }));
  const known = new Set(sure.map((o) => o.code));
  const seen = (report.drops.data || []).filter((o) => !known.has(o.code));
  return [...sure, ...seen].sort((a, b) => b.active - a.active || !!b.confirmed - !!a.confirmed || b.start - a.start);
}
function describe(o) {
  const when = o.active ? `for ${span(report.now - o.start)}` : `lasted ${span(o.end - o.start)}, ended ${span(report.now - o.end)} ago`;
  if (o.confirmed) {
    const cause = lower(o.cause);
    return `${o.type ? `${o.type[0]}${lower(o.type).slice(1)} outage` : "Outage"}${cause && cause !== "unknown" ? `, cause: ${cause}` : ""}, ${when}`;
  }
  return `${pct(o.drop)} of networks ${o.signal === "bgp" ? "missing from global routing" : "not answering"}, ${when}`;
}

/* ── Text on the page ── */
const pickButton = (code, label) => el("button", { type: "button", onclick: () => { select(code); $(".tg-stage").scrollIntoView({ block: "start" }); } }, label || nameOf(code));
const fill = (id, items, empty) => $(id).replaceChildren(...(items.length ? items : [el("li", { className: "tg-none", textContent: empty })]));

function why(section, what) {
  if (section.status === "no-token") return `${what} isn't connected yet.`;
  return `${what} isn't answering right now. This page will keep trying.`;
}

function showRecords() {
  const top = report?.records?.data;
  const box = $("#tg-records");
  box.hidden = !top || !$('[data-layer="records"]').checked;
  if (top) {
    const line = (r, order) => el("p", {},
      el("span", { textContent: `Busiest day: ${new Date(r.day).toLocaleDateString([], { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })}` }),
      ...order.map(([name, cls, v]) => el("span", { className: cls, textContent: `${name}: ${v.toFixed(1)}%` })));
    const both = (people, bots) => [["Humans", "is-human", people], ["Bots", "is-bot", bots]];
    box.replaceChildren(
      line(top.human, both(top.human.share, 100 - top.human.share)),
      line(top.bots, both(100 - top.bots.share, top.bots.share).reverse()));
  }
  globe?.refit();
}

function write() {
  const t = T();
  const { traffic, attacks, confirmed, drops } = report;

  const stale = [traffic, attacks, confirmed, drops].some((s) => s.status === "stale");
  const status = $("#tg-status");
  status.className = `tg-status ${t ? (stale ? "is-late" : "is-live") : "is-late"}`;
  status.textContent = t
    ? stale ? `Some sources are late. Traffic checked at ${clock(traffic.at)}` : `Live, last 24 hours, checked at ${clock(traffic.at)}`
    : `${why(traffic, "Traffic data")}${drops.data ? " Outages are live." : ""}`;

  $("#tg-split").hidden = !t;
  if (t) {
    $("#tg-human").textContent = `${(100 - t.botShare).toFixed(1)}%`;
    $("#tg-bot").textContent = `${t.botShare.toFixed(1)}%`;
    showRecords();
    const b = t.hours.bot;
    if (b.length > 1) {
      const lo = Math.min(...b), hi = Math.max(...b), pad = Math.max(1, (hi - lo) * 0.2);
      const pts = b.map((v, i) => `${((i / (b.length - 1)) * 240).toFixed(1)},${(52 - ((v - lo + pad) / (hi - lo + pad * 2)) * 48).toFixed(1)}`);
      $("#tg-day").innerHTML = `<polygon points="0,56 ${pts.join(" ")} 240,56"/><polyline points="${pts.join(" ")}"/>`;
      $("#tg-day-note").textContent = `Bot share by hour: ${lo.toFixed(0)}% to ${hi.toFixed(0)}% over the last day`;
    }
  }

  const row = (code, value) => el("li", {}, pickButton(code), el("span", { textContent: pct(value) }));
  const top = (shares) => Object.entries(shares).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([c, v]) => row(c, v));
  fill("#tg-humans", t ? top(t.human) : [], why(traffic, "Traffic data"));
  fill("#tg-bots", t ? top(t.bots) : [], why(traffic, "Traffic data"));
  fill("#tg-attacks", (attacks.data || []).slice(0, 8).map((a) =>
    el("li", {}, el("span", { className: "tg-route" }, pickButton(a.from), a.from === a.to ? " (within)" : " → ", ...(a.from === a.to ? [] : [pickButton(a.to)])), el("span", { textContent: pct(a.share) }))
  ), why(attacks, "Attack data"));

  const out = outages();
  const blind = !drops.data && !confirmed.data;
  fill("#tg-outages", out.slice(0, 10).map((o) =>
    el("li", { className: o.active ? "is-active" : "" }, el("div", {}, pickButton(o.code), el("small", { textContent: describe(o) })), el("span", { textContent: o.active ? "Now" : "Over" }))
  ), blind ? why(drops, "Outage data") : "No country-wide outages in the last day.");

  // A layer with nothing behind it is switched off, not faked.
  for (const [name, ok] of [["arcs", t], ["attacks", attacks.data], ["outages", !blind]]) {
    const box = $(`[data-layer="${name}"]`);
    box.disabled = !ok;
    box.closest("label").classList.toggle("is-off", !ok);
  }
  document.querySelectorAll('[name="tg-view"]').forEach((r) => { r.disabled = !t; });
  $("#tg-scale").hidden = !t;
}

function facts(code) {
  const c = country(code), rows = [];
  if (c?.botPart != null) rows.push(["Bot share", pct(c.botPart)]);
  if (c?.human) rows.push(["Of all human traffic", pct(c.human)]);
  if (c?.bots) rows.push(["Of all bot traffic", pct(c.bots)]);
  const a = report?.attacks.data || [];
  const sent = a.filter((x) => x.from === code).length, got = a.filter((x) => x.to === code).length;
  if (sent) rows.push(["Top attack routes from here", sent]);
  if (got) rows.push(["Top attack routes to here", got]);
  return rows;
}
function select(code) {
  if (document.documentElement.classList.contains("tg-bare")) code = null;
  chosen = code;
  globe?.select(code);
  const card = $("#tg-card");
  card.hidden = !code;
  if (code) { $("#tg-panel").classList.remove("is-open"); $("#tg-open").setAttribute("aria-expanded", false); }
  $("#tg").classList.toggle("has-card", !!code);
  if (!code) return;
  const rows = facts(code);
  const close = el("button", { type: "button", className: "tg-close", ariaLabel: "Close", textContent: "×", onclick: () => select(null) });
  const out = report ? outages().filter((o) => o.code === code) : [];
  card.replaceChildren(close, el("h2", { textContent: nameOf(code) }));
  if (rows.length) card.append(el("dl", {}, ...rows.flatMap(([k, v]) => [el("dt", { textContent: k }), el("dd", { textContent: v })])));
  for (const o of out) {
    const p = el("p", { className: "tg-card-out", textContent: describe(o) });
    if (o.link) p.append(" ", el("a", { href: o.link, target: "_blank", rel: "noopener", textContent: "Source" }));
    card.append(p);
  }
  if (!rows.length && !out.length) card.append(el("p", { textContent: T() ? "Too little traffic to show up in today's figures." : "No outages here in the last day." }));
}

function hover(code, x, y) {
  const tip = $("#tg-tip");
  tip.hidden = !code || document.documentElement.classList.contains("tg-bare");
  if (tip.hidden) return;
  const c = country(code);
  tip.textContent = nameOf(code) + (c?.botPart != null ? `, ${pct(c.botPart)} bots` : "");
  const box = $(".tg-stage").getBoundingClientRect();
  tip.style.transform = `translate(${Math.min(x - box.left + 14, box.width - tip.offsetWidth - 8)}px, ${y - box.top + 16}px)`;
}

/* ── Start ── */
async function refresh() {
  try {
    const res = await fetch("/api/traffic");
    if (!res.ok) throw new Error(res.status);
    report = await res.json();
  } catch {
    if (!report) {
      $("#tg-status").className = "tg-status is-late";
      $("#tg-status").textContent = "Couldn't load live data. Trying again shortly.";
    }
    setTimeout(refresh, report ? REFRESH : 20000);
    return;
  }
  write();
  if (globe) {
    paint();
    if (report.traffic.at !== flowsFrom) { flowsFrom = report.traffic.at; setFlows(); }
    const top = report.attacks.data || [], most = Math.max(...top.map((a) => a.share), 0.01);
    globe.attacks(top.map((a) => ({ ...a, rgb: [1, 0.24, 0.16], width: 1.5 + 3 * (a.share / most) })));
    globe.outages(outages());
  }
  if (chosen) select(chosen);
  setTimeout(refresh, REFRESH);
}

async function start() {
  const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
  try {
    const data = await (await fetch($("#tg").dataset.globe)).json();
    globe = createGlobe($("#tg-canvas"), data, { onHover: hover, onSelect: select });
  } catch (err) { console.error(err); }
  globe?.insets(() => {
    // How much of the top and bottom the text and buttons cover on a phone.
    if (document.documentElement.classList.contains("tg-bare")) return null;
    const stage = $(".tg-stage").getBoundingClientRect();
    return { top: $(".tg-top").getBoundingClientRect().bottom - stage.top, bottom: stage.bottom - $(".tg-controls").getBoundingClientRect().top };
  });
  if (!globe) $("#tg").classList.add("no-globe");

  const spin = $("#tg-spin");
  const setSpin = (on) => { spin.setAttribute("aria-pressed", on); globe?.spin(on); };
  spin.onclick = () => { const on = spin.getAttribute("aria-pressed") !== "true"; if (on && chosen) select(null); setSpin(on); };
  $("#tg-in").onclick = () => globe?.zoom(1.35);
  $("#tg-out").onclick = () => globe?.zoom(1 / 1.35);
  $("#tg-reset").onclick = () => { select(null); globe?.reset(); };
  document.querySelectorAll("[data-layer]").forEach((box) => {
    const apply = () => { globe?.layer(box.dataset.layer, box.checked); if (box.dataset.layer === "outages" && report) globe?.outages(outages()); if (box.dataset.layer === "records") showRecords(); };
    box.onchange = apply;
    if (calm && box.dataset.layer === "arcs") box.checked = false;
    apply();
  });
  document.querySelectorAll('[name="tg-view"]').forEach((r) => { r.onchange = () => { view = r.value; paint(); if (globe) setFlows(); }; });
  const open = $("#tg-open");
  open.onclick = () => open.setAttribute("aria-expanded", $("#tg-panel").classList.toggle("is-open"));
  const bare = (on) => {
    if (on) select(null);
    document.documentElement.classList.toggle("tg-bare", on);
    $("#tg-panel").classList.remove("is-open");
    open.setAttribute("aria-expanded", false);
    globe?.refit();
    if (on) $("#tg-bare-off").focus({ preventScroll: true });
  };
  $("#tg-bare-on").onclick = () => bare(true);
  $("#tg-bare-off").onclick = () => bare(false);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") bare(false); });
  if (calm) setSpin(false);
  refresh();
}
// The site preloads pages in the background; wait until this one is really opened.
if (document.prerendering) document.addEventListener("prerenderingchange", start, { once: true });
else start();
