// Regenerates src/traffic/globe-data.json (land dots, borders, country centres).
// You only need this if country borders change. It isn't part of the site build.
//
//   npm install --no-save world-atlas topojson-client topojson-simplify d3-geo i18n-iso-countries
//   node tools/make-globe-data.mjs
//
// Source: Natural Earth 1:50m (public domain), via the world-atlas package.
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { feature, mesh } from "topojson-client";
import { presimplify, simplify, quantile } from "topojson-simplify";
import { geoArea, geoBounds, geoCentroid, geoContains } from "d3-geo";

const require = createRequire(import.meta.url);
const iso = require("i18n-iso-countries");
const topo = JSON.parse(readFileSync(require.resolve("world-atlas/countries-50m.json")));
const DOTS = 62000; // spread over the whole sphere; about a third land on land

const countries = [];
for (const f of feature(topo, topo.objects.countries).features) {
  const code = (f.id && iso.numericToAlpha2(f.id)) || (f.properties.name === "Kosovo" ? "XK" : "");
  if (code === "AQ") continue; // no meaningful traffic, and a big bright cap
  const polys = (f.geometry.type === "Polygon" ? [f.geometry.coordinates] : f.geometry.coordinates).map((c) => {
    const g = { type: "Polygon", coordinates: c };
    return { g, area: geoArea(g), b: geoBounds(g) };
  });
  // Some countries are split up (Australia's reef territories share its code): keep one entry each.
  const same = code && countries.find((c) => c.code === code);
  if (same) {
    same.polys.push(...polys);
    same.polys.sort((a, b) => b.area - a.area);
    same.center = geoCentroid(same.polys[0].g);
    continue;
  }
  polys.sort((a, b) => b.area - a.area);
  countries.push({ code, polys, center: geoCentroid(polys[0].g), dots: 0 });
}
countries.sort((a, b) => a.code.localeCompare(b.code));

const inBounds = ([[w, s], [e, n]], x, y) => y >= s && y <= n && (w <= e ? x >= w && x <= e : x >= w || x <= e);
const dots = [];
const golden = Math.PI * (3 - Math.sqrt(5));
for (let i = 0; i < DOTS; i++) {
  const lat = (Math.asin(1 - (2 * (i + 0.5)) / DOTS) * 180) / Math.PI;
  const lon = ((((i * golden * 180) / Math.PI) % 360) + 540) % 360 - 180;
  if (lat < -60) continue;
  const c = countries.findIndex((k) => k.polys.some((p) => inBounds(p.b, lon, lat) && geoContains(p.g, [lon, lat])));
  if (c >= 0) { dots.push([lon, lat, c]); countries[c].dots++; }
}
// Tiny places (Singapore, Malta…) can fall between dots. Give each at least one.
countries.forEach((c, i) => { if (!c.dots) dots.push([...c.center, i]); });

const pre = presimplify(topo);
const slim = simplify(pre, quantile(pre, 0.16));
const lines = mesh(slim, { type: "GeometryCollection", geometries: slim.objects.countries.geometries.filter((g) => g.id !== "010") }).coordinates;
// Polylines back to back; lat 180 (impossible) marks the end of each one.
const path = [];
for (const l of lines) { for (const p of l) path.push(p[0], p[1]); path.push(0, 180); }

const pack = (deg) => Math.round((deg / 180) * 32767);
const b64 = (arr) => Buffer.from(arr.buffer).toString("base64");
const out = {
  codes: countries.map((c) => c.code),
  centers: countries.flatMap((c) => c.center.map((v) => +v.toFixed(1))),
  dots: b64(Int16Array.from(dots.flatMap(([x, y]) => [pack(x), pack(y)]))),
  dotCountry: b64(Uint8Array.from(dots.map((d) => d[2]))),
  borders: b64(Int16Array.from(path.map(pack))),
};
writeFileSync(new URL("../src/traffic/globe-data.json", import.meta.url), JSON.stringify(out));
console.log(`${countries.length} countries, ${dots.length} dots, ${path.length / 2} border points`);
console.log("No ISO code:", countries.filter((c) => !c.code).length);
