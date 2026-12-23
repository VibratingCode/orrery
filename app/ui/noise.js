// Noise field library for planet generation.
//
// Ported from the Godot PlanetGenerator, which used Godot's built-in
// FastNoiseLite. There is no JS equivalent with matching Worley modes, so the
// fields are implemented here directly.
//
// The hash is an integer bit-mix rather than the sin()-based hash the older
// HTML version used. Same value-noise structure, but sin() was the single
// hottest call in generation (8 per lattice sample, ~250M per bake at 1K) and
// swapping it for integer ops is worth roughly an order of magnitude. Noise
// values differ from the old app's as a result, so old seeds render different
// planets - seeds are arbitrary, so this only matters if you were attached to
// a specific one.

// Plain script, not an ES module. pywebview actually serves the UI from its
// own local HTTP server, so Workers are available - and plain scripts are what
// importScripts() wants inside one, where ES modules would need a build step.
//
// `self` rather than `window`: this file is loaded both in the page and inside
// the bake workers, and a worker global has no `window`.
self.ORRERY = self.ORRERY || {};

(function (NS) {
  "use strict";

function hashInt(x, y, z, seed) {
  let h = (x * 374761393) ^ (y * 668265263) ^ (z * 2147483647) ^ (seed * 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h = (h ^ (h >>> 16)) >>> 0;
  return h / 4294967296;
}

const fade = (t) => t * t * t * (t * (t * 6 - 15) + 10);
const lerp = (a, b, t) => a + (b - a) * t;

function noise3(x, y, z, seed) {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const xf = x - xi, yf = y - yi, zf = z - zi;
  const u = fade(xf), v = fade(yf), w = fade(zf);

  const c000 = hashInt(xi, yi, zi, seed),         c100 = hashInt(xi + 1, yi, zi, seed);
  const c010 = hashInt(xi, yi + 1, zi, seed),     c110 = hashInt(xi + 1, yi + 1, zi, seed);
  const c001 = hashInt(xi, yi, zi + 1, seed),     c101 = hashInt(xi + 1, yi, zi + 1, seed);
  const c011 = hashInt(xi, yi + 1, zi + 1, seed), c111 = hashInt(xi + 1, yi + 1, zi + 1, seed);

  const x00 = lerp(c000, c100, u), x10 = lerp(c010, c110, u);
  const x01 = lerp(c001, c101, u), x11 = lerp(c011, c111, u);
  return lerp(lerp(x00, x10, v), lerp(x01, x11, v), w);
}

function fbm3(x, y, z, seed, octaves) {
  let total = 0, amp = 0.5, freq = 1, max = 0;
  for (let i = 0; i < octaves; i++) {
    total += noise3(x * freq, y * freq, z * freq, seed + i * 17) * amp;
    max += amp;
    amp *= 0.5;
    freq *= 2.13;
  }
  return total / max;
}

function ridged3(x, y, z, seed, octaves) {
  let total = 0, amp = 0.5, freq = 1, max = 0;
  for (let i = 0; i < octaves; i++) {
    let n = noise3(x * freq, y * freq, z * freq, seed + i * 13);
    let r = 1 - Math.abs(n * 2 - 1);
    total += r * r * amp;
    max += amp;
    amp *= 0.5;
    freq *= 2.13;
  }
  return total / max;
}

// Worley/cellular noise. The Godot version leaned on this heavily for anything
// that wants a *network* or *cell* structure rather than a cloud: crater bowls,
// branching rivers, ice cracks, mineral veins, crystal facets, lakes.
//
// mode 0 (F1)      - distance to nearest feature point; bowl/blob shapes.
// mode 1 (F2 - F1) - gap between the two nearest; near-zero along the ridges
//                    equidistant from both, which is what draws the thin
//                    branching lines that read as rivers or cracks.
function worley3(x, y, z, seed, mode) {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  let f1 = 1e9, f2 = 1e9;

  for (let dz = -1; dz <= 1; dz++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const cx = xi + dx, cy = yi + dy, cz = zi + dz;
        // One feature point per cell, jittered inside it.
        const px = cx + hashInt(cx, cy, cz, seed);
        const py = cy + hashInt(cx, cy, cz, seed + 1013);
        const pz = cz + hashInt(cx, cy, cz, seed + 2027);
        const ox = px - x, oy = py - y, oz = pz - z;
        const d = Math.sqrt(ox * ox + oy * oy + oz * oz);
        if (d < f1) { f2 = f1; f1 = d; }
        else if (d < f2) { f2 = d; }
      }
    }
  }
  return mode === 1 ? Math.min(1, f2 - f1) : Math.min(1, f1);
}

// Worley variant that also reports *which* cell won, as a 0-1 random value.
// Plain worley3 makes every cell identical, which is what gives an impact-
// cratered world that unmistakable golf-ball look. With a per-cell id each
// crater can pick its own depth and radius, so the field gets a size
// distribution instead of a repeating stamp.
function worleyCell3(x, y, z, seed) {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  let f1 = 1e9, f2 = 1e9, id = 0;

  for (let dz = -1; dz <= 1; dz++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const cx = xi + dx, cy = yi + dy, cz = zi + dz;
        const px = cx + hashInt(cx, cy, cz, seed);
        const py = cy + hashInt(cx, cy, cz, seed + 1013);
        const pz = cz + hashInt(cx, cy, cz, seed + 2027);
        const ox = px - x, oy = py - y, oz = pz - z;
        const d = Math.sqrt(ox * ox + oy * oy + oz * oz);
        if (d < f1) {
          f2 = f1; f1 = d;
          id = hashInt(cx, cy, cz, seed + 4051);
        } else if (d < f2) {
          f2 = d;
        }
      }
    }
  }
  return { f1, f2, id };
}

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smoothstep = (e0, e1, x) => {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};

  NS.noise = { noise3, fbm3, ridged3, worley3, worleyCell3, clamp01, smoothstep };
})(self.ORRERY);
