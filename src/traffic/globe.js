// The globe: plain WebGL2, no libraries. It draws what it's told and knows
// nothing about where the data comes from (that's page.js).

const RAD = Math.PI / 180;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

export const toVec = (lon, lat) => {
  const c = Math.cos(lat * RAD);
  return [c * Math.sin(lon * RAD), Math.sin(lat * RAD), c * Math.cos(lon * RAD)];
};

const unpack = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer;

const COMMON = `#version 300 es
precision highp float;
uniform mat3 uRot;      // globe -> view
uniform vec4 uView;     // focal/aspect, focal, camera distance, vertical shift
uniform vec2 uPx;       // size of a CSS pixel in clip space
uniform float uTime;
vec4 project(vec3 p) {
  vec3 v = uRot * p;
  float w = uView.z - v.z;
  return vec4(v.x * uView.x, v.y * uView.y + uView.w * w, (w - 1.0) * 0.5, w);
}`;

const SHADERS = {
  glow: [
    `#version 300 es
in vec2 a; out vec2 p; void main(){ p = a; gl_Position = vec4(a, 0.0, 1.0); }`,
    `#version 300 es
precision highp float;
in vec2 p; out vec4 o; uniform vec4 uView; uniform float uAspect;
void main(){
  float edge = uView.y / sqrt(uView.z * uView.z - 1.0);
  float r = length(vec2(p.x * uAspect, p.y - uView.w)) / edge;
  float g = exp(-max(r - 1.0, 0.0) * 9.0) * 0.42;
  vec3 c = mix(vec3(0.62, 0.0, 1.0), vec3(0.0, 0.62, 1.0), clamp(p.y * 0.6 + 0.55, 0.0, 1.0));
  o = vec4(c * g, g);
}`,
  ],
  sphere: [
    COMMON + `
in vec3 a; out vec3 n; out vec3 v;
void main(){ n = a; v = uRot * a; gl_Position = project(a * 0.996); }`,
    `#version 300 es
precision highp float;
in vec3 n; in vec3 v; out vec4 o; uniform vec3 uSun; uniform float uNight; uniform vec4 uView;
void main(){
  vec3 eye = normalize(vec3(0.0, 0.0, uView.z) - v);
  float rim = pow(1.0 - max(dot(normalize(v), eye), 0.0), 3.0);
  float day = smoothstep(-0.12, 0.2, dot(normalize(n), uSun));
  vec3 base = mix(vec3(0.034, 0.034, 0.082), mix(vec3(0.02, 0.02, 0.05), vec3(0.062, 0.068, 0.16), day), uNight);
  o = vec4(base + rim * vec3(0.10, 0.16, 0.42), 1.0);
}`,
  ],
  dots: [
    COMMON + `
in vec2 a; in vec3 pos; in float country;
uniform sampler2D uData; uniform vec3 uSun; uniform float uNight; uniform float uDot;
out vec2 q; out vec4 col;
void main(){
  vec4 d = texelFetch(uData, ivec2(int(country), 0), 0);  // rgb colour, a = strength
  vec4 e = texelFetch(uData, ivec2(int(country), 1), 0);  // r = outage, g = highlighted
  vec3 up = abs(pos.y) > 0.99 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 1.0, 0.0);
  vec3 u = normalize(cross(up, pos)), w = cross(pos, u);
  float beat = 0.5 + 0.5 * sin(uTime * 3.2);
  float size = uDot * (0.62 + 0.42 * d.a + 0.2 * e.g + 0.25 * e.r * beat);
  q = a;
  float day = smoothstep(-0.12, 0.2, dot(pos, uSun));
  float light = mix(1.0, 0.5 + 0.5 * day, uNight);
  vec3 c = mix(vec3(0.36, 0.38, 0.7), d.rgb, smoothstep(0.0, 0.12, d.a)) * (0.55 + 0.6 * d.a) * light;
  c = mix(c, vec3(1.0, 0.69, 0.13) * (0.6 + 0.5 * beat), e.r);
  c = mix(c, vec3(1.0), e.g * 0.22);
  col = vec4(c, 1.0);
  gl_Position = project(pos * 1.001 + (u * a.x + w * a.y) * size);
}`,
    `#version 300 es
precision highp float;
in vec2 q; in vec4 col; out vec4 o;
void main(){ float r = length(q), f = fwidth(r); float a = 1.0 - smoothstep(1.0 - f * 1.5, 1.0, r); if (a < 0.02) discard; o = vec4(col.rgb * a, a); }`,
  ],
  lines: [
    COMMON + `
in vec3 a; void main(){ gl_Position = project(a * 1.0005); }`,
    `#version 300 es
precision highp float;
out vec4 o; void main(){ o = vec4(0.36, 0.4, 0.78, 1.0) * 0.42; }`,
  ],
  // Each arc is a strip bent along a great circle. The GPU moves the comet along it.
  arcs: [
    COMMON + `
in vec2 a;                                    // position along (0-1), side (-1/1)
in vec3 from; in vec3 to; in vec4 tint;       // rgb, width in px
in vec2 when;                                 // start time, duration
out float along; out float side; out vec3 c; flat out vec2 head;
vec3 at(float t){
  float ang = max(acos(clamp(dot(from, to), -1.0, 1.0)), 0.001);
  vec3 p = (sin((1.0 - t) * ang) * from + sin(t * ang) * to) / sin(ang);
  return normalize(p) * (1.003 + (0.03 + 0.085 * ang) * 4.0 * t * (1.0 - t));
}
void main(){
  float life = (uTime - when.x) / when.y;
  vec4 p = project(at(a.x)), p2 = project(at(a.x + (a.x > 0.5 ? -0.01 : 0.01)));
  vec2 dir = (p2.xy / p2.w - p.xy / p.w) / uPx * (a.x > 0.5 ? -1.0 : 1.0);
  dir = normalize(dir + vec2(1e-6, 0.0));
  p.xy += vec2(-dir.y, dir.x) * a.y * (tint.w * 0.5 + 1.0) * uPx * p.w;
  gl_Position = (life < 0.0 || life > 1.0) ? vec4(2.0, 2.0, 2.0, 1.0) : p;
  along = a.x; side = a.y; c = tint.rgb;
  head = vec2(life * 1.45, 1.0 - smoothstep(0.85, 1.0, life));
}`,
    `#version 300 es
precision highp float;
in float along; in float side; in vec3 c; flat in vec2 head; out vec4 o;
void main(){
  float d = head.x - along;
  if (d < 0.0) discard;
  float tail = exp(-d * 5.0), tip = exp(-d * 60.0);
  float a = (0.16 * step(d, 1.0) + 0.75 * tail) * head.y * (1.0 - smoothstep(0.35, 1.0, abs(side)));
  o = vec4((c + tip * 0.8) * a, a * 0.55);
}`,
  ],
  rings: [
    COMMON + `
in vec2 a; in vec3 pos; in vec4 tint; in vec3 when;   // rgb, radius / start, period, loops
out vec2 q; out vec3 c; flat out float life;
void main(){
  vec3 up = abs(pos.y) > 0.99 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 1.0, 0.0);
  vec3 u = normalize(cross(up, pos)), w = cross(pos, u);
  float t = (uTime - when.x) / when.y;
  life = when.z > 0.5 ? fract(t) : t;
  q = a; c = tint.rgb;
  gl_Position = (t < 0.0 || life > 1.0) ? vec4(2.0, 2.0, 2.0, 1.0) : project(pos * 1.004 + (u * a.x + w * a.y) * tint.w);
}`,
    `#version 300 es
precision highp float;
in vec2 q; in vec3 c; flat in float life; out vec4 o;
void main(){
  float r = length(q), f = fwidth(r) * 1.5, R = 0.12 + 0.82 * (1.0 - (1.0 - life) * (1.0 - life));
  float ring = 1.0 - smoothstep(0.0, 0.07 + f, abs(r - R));
  float a = (ring + 0.18 * (1.0 - smoothstep(R - 0.05, R, r))) * (1.0 - life);
  o = vec4(c * a, a * 0.6);
}`,
  ],
};

export function createGlobe(canvas, data, { onHover, onSelect } = {}) {
  const gl = canvas.getContext("webgl2", { antialias: true, alpha: true, powerPreference: "low-power" });
  if (!gl) return null;

  /* ── Geography ── */
  const n = data.codes.length;
  const index = new Map(data.codes.map((c, i) => [c, i]).filter(([c]) => c));
  const centers = data.codes.map((_, i) => [data.centers[i * 2], data.centers[i * 2 + 1]]);
  const rawDots = new Int16Array(unpack(data.dots));
  const dotCountry = new Uint8Array(unpack(data.dotCountry));
  const dotPos = new Float32Array(dotCountry.length * 3);
  const dotsOf = Array.from({ length: n }, () => []);
  const deg = (v) => (v / 32767) * 180;
  dotCountry.forEach((c, i) => {
    dotPos.set(toVec(deg(rawDots[i * 2]), deg(rawDots[i * 2 + 1])), i * 3);
    dotsOf[c].push(i);
  });
  const rawLines = new Int16Array(unpack(data.borders));
  const segs = [];
  let prev = null;
  for (let i = 0; i < rawLines.length; i += 2) {
    if (rawLines[i + 1] === 32767) { prev = null; continue; }
    const p = toVec(deg(rawLines[i]), deg(rawLines[i + 1]));
    if (prev) segs.push(...prev, ...p);
    prev = p;
  }

  /* ── GL plumbing ── */
  const programs = {};
  for (const [name, [vs, fs]] of Object.entries(SHADERS)) {
    const prog = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(`${name}: ${gl.getShaderInfoLog(s)}`);
      gl.attachShader(prog, s);
    }
    gl.linkProgram(prog);
    const u = {};
    for (let i = 0; i < gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS); i++) {
      const { name: key } = gl.getActiveUniform(prog, i);
      u[key] = gl.getUniformLocation(prog, key);
    }
    programs[name] = { prog, u };
  }
  const buffer = (arr, usage = gl.STATIC_DRAW) => {
    const b = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, b);
    gl.bufferData(gl.ARRAY_BUFFER, arr, usage);
    return b;
  };
  // layout: [attribute, size, stride, offset, per-instance]
  const vao = (name, parts) => {
    const v = gl.createVertexArray();
    gl.bindVertexArray(v);
    for (const [buf, stride, attrs] of parts) {
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      for (const [attr, size, offset, inst] of attrs) {
        const loc = gl.getAttribLocation(programs[name].prog, attr);
        if (loc < 0) continue;
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride * 4, offset * 4);
        if (inst) gl.vertexAttribDivisor(loc, 1);
      }
    }
    gl.bindVertexArray(null);
    return v;
  };

  const quad = buffer(new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]));
  const sphere = [];
  const LAT = 48, LON = 96;
  for (let y = 0; y < LAT; y++) for (let x = 0; x < LON; x++) {
    const P = (i, j) => toVec((i / LON) * 360, 90 - (j / LAT) * 180);
    const a = P(x, y), b = P(x + 1, y), c = P(x, y + 1), d = P(x + 1, y + 1);
    sphere.push(...a, ...c, ...b, ...b, ...c, ...d);
  }
  const STEPS = 48;
  const strip = [];
  for (let i = 0; i <= STEPS; i++) strip.push(i / STEPS, -1, i / STEPS, 1);
  const MAX_ARCS = 160, ARC = 12, MAX_RINGS = 220, RING = 10;
  const arcData = new Float32Array(MAX_ARCS * ARC).fill(-1e6);
  const ringData = new Float32Array(MAX_RINGS * RING).fill(-1e6);
  const arcBuf = buffer(arcData, gl.DYNAMIC_DRAW);
  const ringBuf = buffer(ringData, gl.DYNAMIC_DRAW);
  const vaos = {
    glow: vao("glow", [[quad, 2, [["a", 2, 0]]]]),
    sphere: vao("sphere", [[buffer(new Float32Array(sphere)), 3, [["a", 3, 0]]]]),
    lines: vao("lines", [[buffer(new Float32Array(segs)), 3, [["a", 3, 0]]]]),
    dots: vao("dots", [
      [quad, 2, [["a", 2, 0]]],
      [buffer(dotPos), 3, [["pos", 3, 0, true]]],
      [buffer(Float32Array.from(dotCountry)), 1, [["country", 1, 0, true]]],
    ]),
    arcs: vao("arcs", [
      [buffer(new Float32Array(strip)), 2, [["a", 2, 0]]],
      [arcBuf, ARC, [["from", 3, 0, true], ["to", 3, 3, true], ["tint", 4, 6, true], ["when", 2, 10, true]]],
    ]),
    rings: vao("rings", [
      [quad, 2, [["a", 2, 0]]],
      [ringBuf, RING, [["pos", 3, 0, true], ["tint", 4, 3, true], ["when", 3, 7, true]]],
    ]),
  };
  // Row 0: colour + strength per country. Row 1: outage, highlight.
  const now8 = new Uint8Array(n * 2 * 4), goal = new Float32Array(n * 2 * 4), live = new Float32Array(n * 2 * 4);
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, n, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, now8);

  /* ── State ── */
  const layers = { arcs: true, attacks: true, outages: true, night: true, borders: true };
  const cam = { lon: -20, lat: 18, zoom: 1, vLon: 0, vLat: 0, fly: null };
  let spin = true, holdUntil = 0, dragging = false, hovered = -1, selected = -1;
  let w = 1, h = 1, focal = 2.6, shift = 0, visible = true, raf = 0, last = 0, time = 0;
  let nightMix = 1, flowSource = null, routes = [], ringsUsed = 0;
  const dist = () => 1 + 2.6 / cam.zoom;

  const rotation = () => {
    const a = -cam.lon * RAD, b = cam.lat * RAD;
    const ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b);
    // Rx(lat) * Ry(-lon), written row by row then transposed for GL.
    const r = [ca, 0, sa, sb * sa, cb, -sb * ca, -cb * sa, sb, cb * ca];
    return { rows: r, gl: [r[0], r[3], r[6], r[1], r[4], r[7], r[2], r[5], r[8]] };
  };

  const resize = () => {
    const dpr = Math.min(devicePixelRatio || 1, 2);
    w = Math.max(1, canvas.clientWidth);
    h = Math.max(1, canvas.clientHeight);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    fit();
    focal = want.focal;
    shift = want.shift;
  };
  // Size and place the globe at zoom 1. On a phone it goes between the text and the
  // buttons, with room on top for the arcs, which rise about a third of its radius.
  const want = { focal: 2.6, shift: 0 };
  let insets = () => null;
  const fit = () => {
    const cover = w < 900 ? insets() : null;
    let radius = Math.min(h * 0.42, w * (w < 760 ? 0.45 : 0.42)), middle = h / 2;
    if (cover) {
      const room = h - cover.top - cover.bottom;
      radius = Math.max(90, Math.min(radius, room / 2.36));
      middle = cover.top + 1.3 * radius + Math.max(0, room - 2.36 * radius) / 2;
    }
    want.focal = (radius / (h / 2)) * Math.sqrt(3.6 * 3.6 - 1);
    want.shift = 1 - middle / (h / 2);
  };

  /* ── Arcs ── */
  const randomDot = (c) => {
    const list = dotsOf[c];
    const i = list[(Math.random() * list.length) | 0] * 3;
    return [dotPos[i], dotPos[i + 1], dotPos[i + 2]];
  };
  const slots = Array.from({ length: MAX_ARCS }, () => ({ until: 0, kind: "" }));
  const angle = (a, b) => Math.acos(clamp(a[0] * b[0] + a[1] * b[1] + a[2] * b[2], -1, 1));
  let ringCursor = 0;
  const pulse = (pos, rgb, radius, start, period) => {
    // Short one-off rings share the end of the buffer; outage rings sit at the start.
    const room = MAX_RINGS - ringsUsed;
    if (room <= 0) return;
    const i = ringsUsed + (ringCursor++ % room);
    ringData.set([...pos, ...rgb, radius, start, period, 0], i * RING);
    ringDirty = true;
  };
  let arcDirty = false, ringDirty = false;

  function launch(slot, from, to, rgb, width, kind, delay) {
    const a = randomDot(from), b = randomDot(to);
    const ang = angle(a, b);
    const start = time + delay;
    if (ang < 0.05) {
      // Same place (many attacks stay inside one country): show a pulse instead.
      pulse(a, rgb, 0.05 + width * 0.012, start, 1.6);
      slots[slot] = { until: start + 1.8, kind };
      return;
    }
    const dur = 1.5 + ang * 1.25;
    arcData.set([...a, ...b, ...rgb, width, start, dur], slot * ARC);
    arcDirty = true;
    pulse(b, rgb, 0.02 + width * 0.008, start + dur * 0.69, 0.9);
    slots[slot] = { until: start + dur, kind };
  }

  function feedArcs() {
    const wide = w >= 760;
    const flowSlots = wide ? 96 : 56, attackSlots = Math.min(48, routes.length * 2);
    for (let i = 0; i < MAX_ARCS; i++) {
      if (slots[i].until > time) continue;
      const fresh = slots[i].until === 0;
      const delay = Math.random() * (fresh ? 4 : 0.8);
      if (i < flowSlots) {
        const f = layers.arcs && flowSource?.();
        if (f) launch(i, f.from, f.to, f.rgb, 1.5, "flow", delay);
      } else if (i >= MAX_ARCS - attackSlots && layers.attacks) {
        const r = routes[(MAX_ARCS - 1 - i) % routes.length];
        launch(i, r.from, r.to, r.rgb, r.width, "attack", delay);
      }
    }
  }
  const clearArcs = (kind) => slots.forEach((s, i) => {
    if (s.kind !== kind) return;
    arcData[i * ARC + 10] = -1e6;
    slots[i] = { until: 0, kind: "" };
    arcDirty = true;
  });

  /* ── Drawing ── */
  function use(name, rot, sun) {
    const { prog, u } = programs[name];
    gl.useProgram(prog);
    gl.bindVertexArray(vaos[name]);
    if (u.uRot) gl.uniformMatrix3fv(u.uRot, false, rot.gl);
    if (u.uView) gl.uniform4f(u.uView, (focal * h) / w, focal, dist(), shift);
    if (u.uAspect) gl.uniform1f(u.uAspect, w / h);
    if (u.uPx) gl.uniform2f(u.uPx, 2 / w, 2 / h);
    if (u.uTime) gl.uniform1f(u.uTime, time);
    if (u.uSun) gl.uniform3fv(u.uSun, sun);
    if (u.uNight) gl.uniform1f(u.uNight, nightMix);
    return u;
  }

  function sunNow() {
    // Good to about a degree, which is plenty at this size.
    const d = new Date();
    const day = (Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - Date.UTC(d.getUTCFullYear(), 0, 0)) / 864e5;
    const hours = d.getUTCHours() + d.getUTCMinutes() / 60;
    const b = ((360 / 365) * (day - 81)) * RAD;
    const eot = 9.87 * Math.sin(2 * b) - 7.53 * Math.cos(b) - 1.5 * Math.sin(b);
    return toVec(-15 * (hours - 12 + eot / 60), 23.45 * Math.sin(b));
  }

  function draw() {
    const rot = rotation(), sun = sunNow();
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    gl.disable(gl.DEPTH_TEST);
    use("glow", rot, sun);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    use("sphere", rot, sun);
    gl.drawArrays(gl.TRIANGLES, 0, sphere.length / 3);
    gl.depthMask(false);

    if (layers.borders) {
      use("lines", rot, sun);
      gl.drawArrays(gl.LINES, 0, segs.length / 3);
    }
    gl.bindTexture(gl.TEXTURE_2D, tex);
    const u = use("dots", rot, sun);
    gl.uniform1i(u.uData, 0);
    gl.uniform1f(u.uDot, 0.0072);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, dotCountry.length);

    use("rings", rot, sun);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, MAX_RINGS);
    use("arcs", rot, sun);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, strip.length / 2, MAX_ARCS);
    gl.bindVertexArray(null);
    gl.depthMask(true);
  }

  function step(dt) {
    time += dt;
    const ease = 1 - Math.exp(-dt * 6);
    if (cam.fly) {
      const dl = ((cam.fly.lon - cam.lon + 540) % 360) - 180;
      cam.lon += dl * ease * 0.6;
      cam.lat += (cam.fly.lat - cam.lat) * ease * 0.6;
      if (cam.fly.zoom) cam.zoom += (cam.fly.zoom - cam.zoom) * ease * 0.6;
      if (Math.abs(dl) < 0.2 && Math.abs(cam.fly.lat - cam.lat) < 0.2 && Math.abs((cam.fly.zoom || cam.zoom) - cam.zoom) < 0.01) cam.fly = null;
    } else if (!dragging) {
      cam.lon += cam.vLon * dt;
      cam.lat = clamp(cam.lat + cam.vLat * dt, -80, 80);
      const drag = Math.exp(-dt * 3);
      cam.vLon *= drag;
      cam.vLat *= drag;
      if (spin && selected < 0 && time > holdUntil) cam.lon += 5 * dt;
    }
    cam.lon = ((cam.lon + 540) % 360) - 180;
    focal += (want.focal - focal) * ease;
    shift += (want.shift - shift) * ease;
    nightMix += ((layers.night ? 1 : 0) - nightMix) * ease;

    let moved = false;
    for (let i = 0; i < goal.length; i++) {
      const d = goal[i] - live[i];
      if (Math.abs(d) > 0.4) { live[i] += d * ease; now8[i] = live[i]; moved = true; }
    }
    if (moved) {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, n, 2, gl.RGBA, gl.UNSIGNED_BYTE, now8);
    }
    feedArcs();
    if (arcDirty) { gl.bindBuffer(gl.ARRAY_BUFFER, arcBuf); gl.bufferSubData(gl.ARRAY_BUFFER, 0, arcData); arcDirty = false; }
    if (ringDirty) { gl.bindBuffer(gl.ARRAY_BUFFER, ringBuf); gl.bufferSubData(gl.ARRAY_BUFFER, 0, ringData); ringDirty = false; }
  }

  const running = () => visible && !document.hidden && !gl.isContextLost();
  function frame(t) {
    raf = 0;
    if (!running()) return;
    step(Math.min(0.05, (t - last) / 1000 || 0));
    last = t;
    draw();
    raf = requestAnimationFrame(frame);
  }
  const wake = () => { if (!raf && running()) { last = performance.now(); raf = requestAnimationFrame(frame); } };

  /* ── Pointer, touch and keyboard ── */
  function pick(px, py) {
    const r = canvas.getBoundingClientRect();
    const x = ((px - r.left) / w) * 2 - 1, y = 1 - ((py - r.top) / h) * 2;
    const d = dist();
    let dir = [(x * w) / (focal * h), (y - shift) / focal, -1];
    const len = Math.hypot(...dir);
    dir = dir.map((v) => v / len);
    const b = dir[2] * d, disc = b * b - (d * d - 1);
    if (disc < 0) return -1;
    const t = -b - Math.sqrt(disc);
    const v = [dir[0] * t, dir[1] * t, d + dir[2] * t];
    const m = rotation().rows;
    const p = [0, 1, 2].map((i) => m[i] * v[0] + m[i + 3] * v[1] + m[i + 6] * v[2]);
    let best = -1, near = Math.cos(2.2 * RAD);
    for (let i = 0; i < dotCountry.length; i++) {
      const s = dotPos[i * 3] * p[0] + dotPos[i * 3 + 1] * p[1] + dotPos[i * 3 + 2] * p[2];
      if (s > near) { near = s; best = dotCountry[i]; }
    }
    return best >= 0 && data.codes[best] ? best : -1;
  }
  const mark = () => {
    for (let i = 0; i < n; i++) goal[(n + i) * 4 + 1] = i === selected ? 255 : i === hovered ? 150 : 0;
  };
  const hover = (i, x, y) => {
    if (i !== hovered) { hovered = i; mark(); canvas.style.cursor = i >= 0 ? "pointer" : ""; }
    onHover?.(i >= 0 ? data.codes[i] : null, x, y);
  };
  const setZoom = (z) => { cam.fly = null; cam.zoom = clamp(z, 0.8, 5); };

  const pointers = new Map();
  let travel = 0, pinch = 0, stamp = 0;
  canvas.addEventListener("pointerdown", (e) => {
    if (e.button) return;
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, [e.clientX, e.clientY]);
    if (pointers.size === 1) travel = 0;
    pinch = 0;
    dragging = true;
    cam.fly = null;
    cam.vLon = cam.vLat = 0;
  });
  canvas.addEventListener("pointermove", (e) => {
    const p = pointers.get(e.pointerId);
    if (!p) { if (e.pointerType === "mouse") hover(pick(e.clientX, e.clientY), e.clientX, e.clientY); return; }
    const dx = e.clientX - p[0], dy = e.clientY - p[1];
    pointers.set(e.pointerId, [e.clientX, e.clientY]);
    travel += Math.abs(dx) + Math.abs(dy);
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const gap = Math.hypot(a[0] - b[0], a[1] - b[1]);
      if (pinch) setZoom((cam.zoom * gap) / pinch);
      pinch = gap;
      return;
    }
    // Keep the ground under the finger, roughly, at any zoom.
    const k = (2 * (dist() - 1)) / (focal * h) / RAD;
    cam.lon -= dx * k;
    cam.lat = clamp(cam.lat + dy * k, -80, 80);
    const dt = Math.max(8, e.timeStamp - stamp) / 1000;
    stamp = e.timeStamp;
    cam.vLon = clamp((-dx * k) / dt, -240, 240) * 0.6;
    cam.vLat = clamp((dy * k) / dt, -240, 240) * 0.6;
    if (travel > 6) hover(-1);
  });
  const release = (e) => {
    if (!pointers.delete(e.pointerId)) return;
    if (pointers.size) { pinch = 0; return; }
    dragging = false;
    holdUntil = time + 2.5;
    if (e.timeStamp - stamp > 90) cam.vLon = cam.vLat = 0;
    if (e.type === "pointerup" && travel < 6) {
      const i = pick(e.clientX, e.clientY);
      onSelect?.(i >= 0 ? data.codes[i] : null);
    }
  };
  canvas.addEventListener("pointerup", release);
  canvas.addEventListener("pointercancel", release);
  canvas.addEventListener("pointerleave", () => hover(-1));
  canvas.addEventListener("dblclick", () => setZoom(cam.zoom * 1.5));
  canvas.addEventListener("wheel", (e) => {
    if (!e.ctrlKey && !e.metaKey) return; // a plain scroll still scrolls the page
    e.preventDefault();
    setZoom(cam.zoom * Math.exp(-e.deltaY * 0.01));
  }, { passive: false });
  canvas.addEventListener("keydown", (e) => {
    const move = { ArrowLeft: [-8, 0], ArrowRight: [8, 0], ArrowUp: [0, 8], ArrowDown: [0, -8] }[e.key];
    if (move) {
      cam.fly = null;
      cam.lon += move[0];
      cam.lat = clamp(cam.lat + move[1], -80, 80);
      holdUntil = time + 2.5;
    } else if (e.key === "+" || e.key === "=") setZoom(cam.zoom * 1.25);
    else if (e.key === "-") setZoom(cam.zoom / 1.25);
    else if (e.key === "Escape") onSelect?.(null);
    else return;
    e.preventDefault();
  });

  resize();
  new ResizeObserver(() => { resize(); if (running()) draw(); }).observe(canvas);
  new IntersectionObserver(([e]) => { visible = e.isIntersecting; wake(); }).observe(canvas);
  document.addEventListener("visibilitychange", wake);
  // If the phone reclaims the graphics memory, start clean.
  canvas.addEventListener("webglcontextlost", (e) => e.preventDefault());
  canvas.addEventListener("webglcontextrestored", () => location.reload());
  wake();

  return {
    // fn() -> { top, bottom } in px covered by other things, or null
    insets(fn) { insets = fn; resize(); },
    refit: () => fit(),
    has: (code) => index.has(code),
    codes: [...index.keys()],
    // paint(code) -> { rgb: [0-255 x3], strength: 0-1 } or null for "no figure"
    paint(fn) {
      for (const [code, i] of index) {
        const v = fn(code);
        goal[i * 4 + 3] = v ? clamp(v.strength, 0.06, 1) * 255 : 0;
        if (v) goal.set(v.rgb, i * 4);
      }
    },
    // list: [{ code, active }]
    outages(list) {
      for (let i = 0; i < n; i++) goal[(n + i) * 4] = 0;
      ringData.fill(-1e6);
      const shown = layers.outages ? list.filter((o) => index.has(o.code)).slice(0, 80) : [];
      shown.forEach((o, k) => {
        const i = index.get(o.code);
        if (o.active) goal[(n + i) * 4] = 255;
        ringData.set([...toVec(...centers[i]), 1, 0.69, 0.13, o.active ? 0.13 : 0.055, time - k * 0.37, o.active ? 1.8 : 4, 1], k * RING);
      });
      ringsUsed = shown.length;
      ringDirty = true;
    },
    // next() -> { from: code, to: code, rgb } each time an arc is needed
    flows(next) {
      clearArcs("flow");
      flowSource = next && (() => {
        const f = next();
        return f && index.has(f.from) && index.has(f.to) ? { ...f, from: index.get(f.from), to: index.get(f.to) } : null;
      });
    },
    // list: [{ from, to, rgb, width }]
    attacks(list) {
      clearArcs("attack");
      routes = list.filter((r) => index.has(r.from) && index.has(r.to)).map((r) => ({ ...r, from: index.get(r.from), to: index.get(r.to) }));
    },
    layer(name, on) {
      layers[name] = on;
      if (!on && name === "arcs") clearArcs("flow");
      if (!on && name === "attacks") clearArcs("attack");
    },
    select(code) {
      selected = code && index.has(code) ? index.get(code) : -1;
      mark();
      if (selected >= 0) cam.fly = { lon: centers[selected][0], lat: clamp(centers[selected][1], -60, 60) };
    },
    spin(on) { spin = on; holdUntil = 0; if (!on) cam.vLon = cam.vLat = 0; },
    zoom: (k) => { cam.fly = null; setZoom(cam.zoom * k); },
    reset() { cam.fly = { lon: cam.lon, lat: 18, zoom: 1 }; },
  };
}
