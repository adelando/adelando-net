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

async function getJson(url, headers = {}) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(12000) });
  if (!res.ok) {
    const detail = await res.json().then((b) => b.errors?.[0]?.message, () => null);
    throw new Error(`HTTP ${res.status} from ${new URL(url).pathname}${detail ? `: ${detail}` : ""}`);
  }
  return res.json();
}

async function radar(env, path, params) {
  if (!env.RADAR_API_TOKEN) throw Object.assign(new Error("RADAR_API_TOKEN is not set"), { code: "no-token" });
  const query = new URLSearchParams({ format: "json" });
  // A list repeats the parameter, which is how Radar takes several series at once.
  for (const [k, v] of Object.entries(params)) for (const one of [v].flat()) query.append(k, one);
  const body = await getJson(`${RADAR}${path}?${query}`, { authorization: `Bearer ${env.RADAR_API_TOKEN}` });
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

/* ── Radar: the busiest day for people and for bots in the last 52 weeks ──
   Radar gives daily volume on a relative scale, not as a count. That's enough to find
   the busiest day; the percentage comes from the human/bot split for the same day. */
function busiestDays(human, bots, split, now) {
  const botKey = Object.keys(split).find((k) => k !== "timestamps" && isBot(k));
  const botPart = new Map(split.timestamps.map((t, i) => [t.slice(0, 10), Number(split[botKey]?.[i])]));
  const top = (serie, share) => {
    let best = null;
    serie.timestamps.forEach((t, i) => {
      const value = Number(serie.values[i]), part = botPart.get(t.slice(0, 10));
      // Skip today, which isn't over, and any day without a split.
      if (Date.parse(t) + 864e5 > now || !(value > 0) || !(part > 0 && part < 100)) return;
      if (!best || value > best.value) best = { value, day: t.slice(0, 10), share: share(part) };
    });
    if (!best) throw new Error("No complete days in Radar's yearly figures");
    return { day: best.day, share: best.share };
  };
  return { human: top(human, (p) => 100 - p), bots: top(bots, (p) => p) };
}

/* Radar won't give daily figures for a whole year at once, so ask for four 13-week blocks
   in one request. Asked for together, they share one scale and can be compared. */
async function records(env) {
  const today = Math.floor(Date.now() / 864e5) * 864e5, block = 91 * 864e5;
  const starts = [4, 3, 2, 1].map((n) => today - n * block);
  const names = starts.map((_, i) => `block${i}`);
  const iso = (ms) => new Date(ms).toISOString().replace(".000Z", "Z");
  const year = {
    name: names,
    dateStart: starts.map(iso),
    dateEnd: starts.map((t) => iso(t + block - 15 * 6e4)),
    aggInterval: "1d",
  };
  const each = (value) => names.map(() => value);
  const join = (result) => {
    const out = {};
    for (const n of names) for (const [k, list] of Object.entries(result[n])) (out[k] ??= []).push(...list);
    return out;
  };
  const daily = async (cls) => {
    const serie = join(await radar(env, "/http/timeseries", { ...year, botClass: each(cls) }));
    // On a shared scale only the busiest day of the year is 1. Several would mean each
    // block was scaled on its own, and the "record" would be meaningless.
    if (serie.values.filter((v) => Number(v) > 0.999999).length > 1) throw new Error("Radar scaled the blocks separately");
    return serie;
  };
  const [human, bots, split] = await Promise.all([
    daily("LIKELY_HUMAN"),
    daily("LIKELY_AUTOMATED"),
    radar(env, "/http/timeseries_groups/bot_class", year).then(join),
  ]);
  return busiestDays(human, bots, split, Date.now());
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
    cached("records", 6 * 60 * MIN, () => records(env)),
  ]);
  return { now: Math.round(Date.now() / 1000), traffic: t, attacks: a, confirmed: c, drops: d, records: r };
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/traffic") {
      if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
      return Response.json(await trafficReport(env), {
        headers: { "cache-control": "public, max-age=60", "x-content-type-options": "nosniff" },
      });
    }
    return env.ASSETS.fetch(request);
  },
};
