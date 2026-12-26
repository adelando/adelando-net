// The only server code on the site. Everything else is static files.
//
//   GET /api/traffic   data for the globe at /traffic
//
// It asks Cloudflare Radar and IODA for figures, tidies them up and caches them,
// so visitors never hit those services directly and the Radar token stays secret.
// The token is a Worker secret called RADAR_API_TOKEN (see README). Without it the
// Radar sections report "no-token" and the page says so. Nothing is ever made up.

const RADAR = "https://api.cloudflare.com/client/v4/radar";
const IODA = "https://api.ioda.inetintel.cc.gatech.edu/v2";
const MIN = 60;

/* ── Cache: fresh for `ttl`, then kept a day as a fallback if a source is down ── */
const memory = new Map();

async function cached(name, ttl, load) {
  const key = new Request(`https://traffic-cache.internal/v2/${name}`);
  const store = globalThis.caches?.default;
  const now = Date.now() / 1000;
  let hit = memory.get(name);
  if (!hit || now - hit.at >= ttl) {
    const saved = await store?.match(key);
    if (saved) {
      const entry = await saved.json();
      if (!hit || entry.at > hit.at) hit = entry;
    }
  }
  if (hit && now - hit.at < ttl) return { status: "ok", ...hit };
  try {
    const entry = { at: Math.round(now), data: await load() };
    memory.set(name, entry);
    await store?.put(key, new Response(JSON.stringify(entry), { headers: { "cache-control": "max-age=86400" } }));
    return { status: "ok", ...entry };
  } catch (err) {
    console.error(`${name}: ${err.message}`);
    if (hit && now - hit.at < 86400) return { status: "stale", ...hit };
    // `reason` is the source's own message. It never contains the token.
    return { status: err.code || "error", reason: err.message, at: null, data: null };
  }
}

async function getJson(url, headers = {}, patience = 12000) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(patience) });
  if (!res.ok) {
    const detail = await res.json().then((b) => b.errors?.[0]?.message, () => null);
    throw new Error(`HTTP ${res.status} from ${new URL(url).pathname}${detail ? `: ${detail}` : ""}`);
  }
  return res.json();
}

async function radar(env, path, params, patience) {
  if (!env.RADAR_API_TOKEN) throw Object.assign(new Error("RADAR_API_TOKEN is not set"), { code: "no-token" });
  const query = new URLSearchParams({ format: "json" });
  // A list repeats the parameter, which is how Radar takes several series at once.
  for (const [k, v] of Object.entries(params)) for (const one of [v].flat()) query.append(k, one);
  const body = await getJson(`${RADAR}${path}?${query}`, { authorization: `Bearer ${env.RADAR_API_TOKEN}` }, patience);
  if (!body.success) throw new Error(`Radar refused ${path}`);
  return body.result;
}

/* ── Radar: who sends the traffic, people or bots ── */
const isBot = (key) => /bot|automated/i.test(key);

const byCountry = (r) => Object.fromEntries(r.top_0.map((x) => [x.clientCountryAlpha2, Number(x.value)]));

/* `volume` is each country's percent of the world's requests. `botPart` is the percent
   of a country's OWN requests that are bots. (Radar's bot_class ranking gives the second,
   not a share of the world's bots.) Together they give each country's share of the world's
   people and of the world's bots. */
function worldShares(volume, botPart, botShare) {
  const human = {}, bots = {};
  let total = 0, botTotal = 0;
  for (const [code, v] of Object.entries(volume)) {
    const p = botPart[code];
    if (!(v > 0) || !Number.isFinite(p)) continue;
    human[code] = (v * (100 - p)) / (100 - botShare);
    bots[code] = (v * p) / botShare;
    total += v;
    botTotal += v * p;
  }
  // The parts must add back up to Radar's own worldwide figure. If they don't, one of
  // these feeds means something else, and no numbers are better than wrong ones.
  if (total < 60 || total > 101 || Math.abs(botTotal / total - botShare) > 8) {
    throw new Error(`Country figures don't add up: ${total.toFixed(1)}% of traffic, ${(botTotal / total).toFixed(1)}% bots against ${botShare}%`);
  }
  return { human, bots };
}

async function traffic(env) {
  const day = { dateRange: "1d" };
  const [volume, bots, split, hours] = await Promise.all([
    radar(env, "/http/top/locations", { ...day, limit: "200" }),
    radar(env, "/http/top/locations/bot_class/LIKELY_AUTOMATED", { ...day, limit: "250" }),
    radar(env, "/http/summary/bot_class", day),
    radar(env, "/http/timeseries_groups/bot_class", { ...day, aggInterval: "1h" }),
  ]);
  const botKey = Object.keys(split.summary_0).find(isBot);
  const serie = hours.serie_0;
  const botSerie = Object.keys(serie).find((k) => k !== "timestamps" && isBot(k));
  const botShare = Number(split.summary_0[botKey]);
  if (!(botShare > 0 && botShare < 100)) throw new Error("Radar's bot summary changed shape");
  return {
    // Percent of all human (or bot) requests worldwide that came from each country.
    ...worldShares(byCountry(volume), byCountry(bots), botShare),
    // Percent of all requests that were bots, and the same for each hour of the last day.
    botShare,
    hours: { t: serie.timestamps, bot: (serie[botSerie] || []).map(Number) },
    measuredTo: volume.meta?.dateRange?.[0]?.endTime || null,
  };
}

/* ── The busiest day on record for people and for bots ──
   Kept in KV (binding RECORDS), so visitors only ever read the stored answer. A daily
   Cron Trigger compares the record with recent days and replaces it if it's beaten.

   "Busiest" means the most requests, not the highest percentage. Radar gives volume on a
   relative scale that's only comparable within one request, so each check asks for the
   record day again alongside the last 13 weeks. That also covers any missed checks. */
const DAY = 864e5, BLOCK = 91 * DAY;
const dayOf = (t) => t.slice(0, 10);

// The busiest day within a few 13-week blocks (the longest Radar gives daily figures for).
async function busiestDay(env, cls, starts) {
  const iso = (ms) => new Date(ms).toISOString().replace(".000Z", "Z");
  const names = starts.map((_, i) => `block${i}`);
  const query = {
    name: names,
    dateStart: starts.map(iso),
    dateEnd: starts.map((t) => iso(t + BLOCK - 15 * 6e4)),
    aggInterval: "1d",
  };
  const [volume, split] = await Promise.all([
    radar(env, "/http/timeseries", { ...query, botClass: names.map(() => cls) }, 28000),
    radar(env, "/http/timeseries_groups/bot_class", query, 28000),
  ]);
  const days = new Map(), botPart = new Map();
  for (const n of names) {
    volume[n].timestamps.forEach((t, i) => days.set(dayOf(t), Number(volume[n].values[i])));
    const botKey = Object.keys(split[n]).find((k) => k !== "timestamps" && isBot(k));
    split[n].timestamps.forEach((t, i) => botPart.set(dayOf(t), Number(split[n][botKey][i])));
  }
  // On a shared scale only the busiest day is 1. Several would mean each block was
  // scaled on its own, and comparing them would be meaningless.
  if ([...days.values()].filter((v) => v > 0.999999).length > 1) throw new Error("Radar scaled the blocks separately");
  let best = null;
  for (const [day, value] of days) {
    const bots = botPart.get(day);
    if (value > 0 && bots > 0 && bots < 100 && (!best || value > best.value)) best = { day, value, bots };
  }
  if (!best) throw new Error("Radar returned no usable days");
  return { day: best.day, share: cls === "LIKELY_HUMAN" ? 100 - best.bots : best.bots };
}

async function updateRecords(env) {
  const today = Math.floor(Date.now() / DAY) * DAY; // today isn't over, so it can't count yet
  const recent = today - BLOCK;
  const old = await env.RECORDS.get("busiest", "json");
  const check = (cls, record) => {
    // Nothing stored yet: search the last 52 weeks, once.
    if (!record) return busiestDay(env, cls, [4, 3, 2, 1].map((n) => today - n * BLOCK));
    const held = Date.parse(record.day);
    return busiestDay(env, cls, held < recent ? [held, recent] : [recent]);
  };
  const [human, bots] = await Promise.all([check("LIKELY_HUMAN", old?.human), check("LIKELY_AUTOMATED", old?.bots)]);
  await env.RECORDS.put("busiest", JSON.stringify({ human, bots, checked: new Date().toISOString() }));
  console.log(`Busiest days: human ${human.day}, bots ${bots.day}`);
}

async function storedRecords(env) {
  const saved = await env.RECORDS?.get("busiest", "json");
  if (!saved) throw Object.assign(new Error("No record stored yet"), { code: "pending" });
  return saved;
}

/* ── Radar: attack routes. These country pairs are real, not decoration. ── */
async function attacks(env) {
  const r = await radar(env, "/attacks/layer7/top/attacks", { dateRange: "1d", limit: "30" });
  return r.top_0.map((x) => ({ from: x.originCountryAlpha2, to: x.targetCountryAlpha2, share: Number(x.value) }));
}

/* ── Outages Cloudflare's team has confirmed ── */
async function confirmedOutages(env) {
  const r = await radar(env, "/annotations/outages", { dateRange: "7d", limit: "50" });
  const now = Date.now();
  return r.annotations.flatMap((a) =>
    a.locations.map((code) => ({
      code,
      active: !a.endDate || Date.parse(a.endDate) > now,
      start: Date.parse(a.startDate) / 1000,
      end: a.endDate ? Date.parse(a.endDate) / 1000 : null,
      cause: a.outage?.outageCause || null,
      type: a.outage?.outageType || null,
      where: a.scope || null,
      link: /^https:\/\//.test(a.linkedUrl || "") ? a.linkedUrl : null,
    }))
  );
}

/* ── Drops IODA has detected in the last day ──
   Uses the alert feed, where each entry gives the level now against the usual one.
   IODA's "events" feed looks handier but at times lists dozens of countries as down
   from the same second, which is a measuring glitch and not an outage. */
function dropsFromAlerts(alerts, now) {
  const groups = new Map();
  for (const a of alerts) {
    const k = `${a.entity.code} ${a.datasource}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(a);
  }
  const drops = new Map();
  for (const list of groups.values()) {
    list.sort((a, b) => a.time - b.time);
    let start = null, worst = 0, last = null;
    for (const a of list) {
      if (a.level !== "normal") {
        if (start === null) { start = a.time; worst = 0; }
        worst = Math.max(worst, a.historyValue ? 1 - a.value / a.historyValue : 0);
        last = { start, end: null, drop: worst };
      } else if (start !== null) {
        last = { start, end: a.time, drop: worst };
        start = null;
      }
    }
    if (!last || (last.end && now - last.end > 86400)) continue;
    const { code } = list[0].entity;
    const entry = { code, active: !last.end, start: last.start, end: last.end, drop: Math.round(last.drop * 1000) / 10, signal: list[0].datasource };
    const seen = drops.get(code);
    if (!seen || (entry.active && !seen.active) || (entry.active === seen.active && entry.drop > seen.drop)) drops.set(code, entry);
  }
  return [...drops.values()];
}

async function detectedDrops() {
  const now = Math.floor(Date.now() / 1000);
  const feed = async (source) => {
    const q = new URLSearchParams({ from: now - 2 * 86400, until: now, entityType: "country", datasource: source, limit: "2000" });
    return (await getJson(`${IODA}/outages/alerts?${q}`)).data || [];
  };
  return dropsFromAlerts((await Promise.all([feed("bgp"), feed("ping-slash24")])).flat(), now);
}

async function trafficReport(env) {
  const [t, a, c, d, r] = await Promise.all([
    cached("traffic", 10 * MIN, () => traffic(env)),
    cached("attacks", 10 * MIN, () => attacks(env)),
    cached("confirmed", 10 * MIN, () => confirmedOutages(env)),
    cached("drops", 5 * MIN, detectedDrops),
    cached("busiest", 10 * MIN, () => storedRecords(env)),
  ]);
  return { now: Math.round(Date.now() / 1000), traffic: t, attacks: a, confirmed: c, drops: d, records: r };
}

let seeding = false;

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/traffic") {
      if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
      const report = await trafficReport(env);
      // First run only: fill the empty store in the background, without holding up the page.
      if (report.records.status === "pending" && env.RECORDS && env.RADAR_API_TOKEN && !seeding) {
        seeding = true;
        ctx.waitUntil(updateRecords(env).catch((e) => console.error(`records: ${e.message}`)).finally(() => { seeding = false; }));
      }
      return Response.json(report, {
        headers: { "cache-control": "public, max-age=60", "x-content-type-options": "nosniff" },
      });
    }
    return env.ASSETS.fetch(request);
  },
  // Daily, once yesterday's figures are complete (see "triggers" in wrangler.jsonc).
  async scheduled(event, env) {
    await updateRecords(env);
  },
};
