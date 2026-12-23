// Planet surface generator.
//
// Ported from the Godot PlanetGenerator's PlanetTextureGenerator.gd, which is
// the more developed of the two ancestors (the older HTML/Three.js version had
// a simpler elevation model and faked rivers with plain FBM).
//
// Produces a set of equirectangular maps for one planet: colour, elevation,
// emissive, roughness and a derived normal map.

self.ORRERY = self.ORRERY || {};

(function (NS) {
  "use strict";
  const { fbm3, ridged3, worley3, worleyCell3, clamp01, smoothstep } = NS.noise;

const ROCKY_FAMILIES = new Set(['moon', 'volcanic', 'barren', 'metallic', 'crystal', 'molten']);

// Worlds with no solid surface. They take a completely different path: no
// elevation, no biomes, no water - just a banded cloud deck.
const GAS_FAMILIES = new Set(['gas']);

// Worley's F2-F1 mode traces the boundary between neighbouring cells, which is
// what makes it good at branching networks - but a Voronoi boundary is a
// straight line segment, so sampling it raw draws rivers and cracks as a mesh
// of hard polygons stretched across the terrain. Warping the sample point
// through an FBM field first bends those segments into meandering curves.
//
// The warp vector is computed once per texel by warpVector() and shared by
// every network below. Giving each field its own warp costs three extra FBM
// evaluations apiece - fifteen per texel across five networks - which was
// enough on its own to push a bake from seconds into minutes.
function warpVector(x, y, z, seed) {
  return [
    fbm3(x * 1.9 + 5.3, y * 1.9 + 5.3, z * 1.9 + 5.3, seed + 911, 3) - 0.5,
    fbm3(x * 1.9 + 9.1, y * 1.9 + 9.1, z * 1.9 + 9.1, seed + 923, 3) - 0.5,
    fbm3(x * 1.9 + 2.7, y * 1.9 + 2.7, z * 1.9 + 2.7, seed + 937, 3) - 0.5,
  ];
}

// `amount` trades realism for legibility: too little and the polygons show
// through, too much and the network dissolves into noise.
function warpedNetwork(x, y, z, w, seed, scale, amount, mode) {
  return worley3(
    (x + w[0] * amount) * scale,
    (y + w[1] * amount) * scale,
    (z + w[2] * amount) * scale,
    seed, mode === undefined ? 1 : mode
  );
}

// ---------------------------------------------------------------------------
// Elevation
// ---------------------------------------------------------------------------

// Domain-warped elevation on the unit sphere. The warp is what stops coastlines
// reading as obviously noise-generated - it pushes the sample point around
// before the continent field is read, so edges wander and fold instead of
// running in smooth blobs.
// The raw continental field, before any hypsometric shaping. Split out so it
// can be sampled on its own to calibrate the shelf break (see calibrate()).
function baseField(x, y, z, seed) {
  const qx = fbm3(x + 1.7, y + 9.2, z + 2.1, seed + 11, 4) - 0.5;
  const qy = fbm3(x + 8.3, y + 2.8, z + 4.6, seed + 23, 4) - 0.5;
  const qz = fbm3(x + 3.1, y + 5.5, z + 7.7, seed + 37, 4) - 0.5;
  const wx = x + qx * 0.35, wy = y + qy * 0.35, wz = z + qz * 0.35;

  const continent = fbm3(wx * 0.85, wy * 0.85, wz * 0.85, seed, 4);
  const detail = fbm3(wx * 3.2, wy * 3.2, wz * 3.2, seed + 5, 5);
  const coast = fbm3(wx * 6.1, wy * 6.1, wz * 6.1, seed + 71, 4);

  // Islands and broken coast detail belong near continental margins, not in
  // the middle of an ocean basin or deep inland - weight them by how close
  // this sample is to the continent field's own shoreline value.
  const marginProximity = 1 - smoothstep(0, 0.22, Math.abs(continent - 0.5));
  const islandWeight = 0.08 + (0.34 - 0.08) * marginProximity;

  const e = continent * 0.78 + detail * islandWeight * 0.6 + coast * islandWeight * 0.4;
  return 0.5 + (e - 0.5) * 1.15;
}

function elevationAt(x, y, z, seed, opts) {
  const e = baseField(x, y, z, seed);

  // --- Hypsometry -------------------------------------------------------
  // Real planets are bimodal: broad flat abyssal basins and broad flat
  // continental platforms, joined by a short steep continental slope. Raw
  // summed noise instead produces one uniform gradient where every feature
  // has the same slope, which is exactly why nothing reads as a distinct
  // landform. Blending the field toward a smoothstep flattens the basins and
  // the platforms while steepening the shelf break between them, so a
  // coastline becomes an actual edge instead of a fade.
  //
  // The two bounds come from calibrate() rather than being hardcoded. An FBM
  // sum has a narrow, seed-dependent spread, so guessed constants put the
  // shelf break in the wrong place: it landed inside the flattest band, which
  // piled 60% of the surface into one height bucket and left sea level
  // sitting in the middle of it, making coastlines mushy and wildly
  // oversensitive to the ocean slider.
  const platform = smoothstep(opts.shelfLow, opts.shelfHigh, e);

  // Each band gets an explicit slice of the 0-1 height budget. Adding freely
  // scaled noise terms instead lets them stack past the ceiling: an earlier
  // version pinned 7.6% of the surface flat at maximum height and squeezed
  // 69% of all terrain into the top fifth of the range, which flattens peaks
  // and leaves nothing to tell a plain from a plateau.
  //   0.10-0.40  abyssal basin and its relief
  //   0.40-0.74  continental slope up onto the platform
  //   0.74-0.98  mountain belts
  let h = 0.10 + e * 0.30;
  h += platform * 0.34;

  // Rolling relief across the platform. Without this the continents come out
  // as one dead-flat shelf - 61% of the surface landing in a single height
  // bucket - and there is nothing to distinguish upland from lowland plain.
  const hills = fbm3(x * 2.9 + 21, y * 2.9 + 21, z * 2.9 + 21, seed + 305, 4);
  h += (hills - 0.5) * platform * 0.11;

  // `platform` doubles as the continental mask. Using it avoids a
  // chicken-and-egg problem: sea level is a percentile of this very field, so
  // it is not known yet at this point.
  const landMask = platform;

  // --- Mountain belts ---------------------------------------------------
  // Orogeny follows plate margins, so ranges run in belts with quiet plains
  // between them. Without a belt mask the ridged field spatters peaks evenly
  // over every continent and the planet has no distinct regions at all.
  const belt = ridged3(x * 1.15 + 13, y * 1.15 + 13, z * 1.15 + 13, seed + 140, 3);
  const beltMask = smoothstep(0.30, 0.68, belt);
  // Raised to a power to sharpen the ridge crests. At 1.55 the field stayed
  // rounded and the ranges read as grey hills; a higher exponent pulls the
  // mass down out of the mid-slopes and concentrates it into the crests, so
  // peaks get pointier without the range as a whole getting taller.
  const ridge = Math.pow(ridged3(x * 4.6, y * 4.6, z * 4.6, seed + 7, 5), 2.1);
  // A second finer ridged octave adds subsidiary spurs and arêtes so a range
  // is a range rather than one smooth ridge.
  const spur = Math.pow(ridged3(x * 11.5 + 7, y * 11.5 + 7, z * 11.5 + 7, seed + 17, 4), 2.4);
  h += (ridge + spur * 0.32) * landMask * beltMask * 0.36 * opts.mountainStrength;

  // --- Mid-ocean ridges -------------------------------------------------
  // Islands that are not broken-off continent: the crest of a submarine ridge
  // rising just far enough to break the surface. Applied where there is no
  // continental platform at all, so the chains run through open ocean.
  //
  // The trick is the second, finer ridged field multiplying the first. One
  // ridged field alone raises a continuous wall of land - a long thin
  // continent, not an archipelago. Multiplying it by a knotted field along its
  // length pinches the crest into separate high points, and only those points
  // clear sea level.
  if (opts.seamountStrength > 0) {
    // The belt is deliberately narrow. A broad one lifts the whole abyssal
    // plain into shallow shelf, which reads as a drowned continent rather than
    // as open ocean with island chains crossing it.
    const chain = smoothstep(0.46, 0.80, ridged3(x * 0.85 + 55, y * 0.85 + 55, z * 0.85 + 55, seed + 430, 3));
    const crest = Math.pow(ridged3(x * 3.1 + 9, y * 3.1 + 9, z * 3.1 + 9, seed + 441, 5), 3.8);
    const knots = Math.pow(ridged3(x * 8.5 + 3, y * 8.5 + 3, z * 8.5 + 3, seed + 447, 4), 2.4);
    h += crest * (0.16 + knots * 1.45) * (1 - landMask) * chain * 0.60 * opts.seamountStrength;
  }

  // --- Canyons ----------------------------------------------------------
  // Narrow, steep-walled and flat-floored, cut into the platform away from
  // the mountain belts. Thresholding a ridged field hard keeps the incision
  // narrow and gives branching drainage lines; a Voronoi network would cut
  // dead-straight walls instead.
  const cRaw = ridged3(x * 5.2 + 40, y * 5.2 + 40, z * 5.2 + 40, seed + 91, 4);
  const canyonLine = smoothstep(0.70, 0.94, cRaw);
  h -= canyonLine * 0.10 * landMask * (1 - beltMask * 0.65) * opts.canyonStrength;

  // --- Plateaus ---------------------------------------------------------
  // Quantising a slice of the highland into a few flat steps gives mesas and
  // tablelands: hard rims with level tops, which read very differently from
  // the rounded hills the noise produces on its own.
  if (opts.terraceStrength > 0) {
    const steps = 14;   // step height ~0.07, a believable escarpment
    const terraced = Math.round(h * steps) / steps;
    const region = smoothstep(0.5, 0.72, fbm3(x * 2.2 + 88, y * 2.2 + 88, z * 2.2 + 88, seed + 610, 3));
    h += (terraced - h) * region * landMask * (1 - beltMask) * opts.terraceStrength;
  }

  // Craters. Three scales, and each individual crater varies: its own radius,
  // its own depth, and whether it exists at all. A uniform Worley field stamps
  // identically-sized dents into every cell, which is the golf-ball look; real
  // cratering has a size distribution and uneven regional density (old
  // highlands saturated, young maria nearly clean).
  if (opts.craterStrength > 0) {
    const density = fbm3(x * 1.4 + 60, y * 1.4 + 60, z * 1.4 + 60, seed + 950, 3);
    for (const [scale, weight, sd] of [[2.1, 1.0, 500], [5.3, 0.6, 900], [12.7, 0.3, 1300]]) {
      const c = worleyCell3(x * scale, y * scale, z * scale, seed + sd);
      // Roughly two thirds of cells actually carry a crater, biased by region.
      const present = c.id * 0.75 + density * 0.25;
      if (present < 0.38) continue;

      // Per-crater radius and depth. Small craters are far more common than
      // large ones, so bias the size curve low.
      const radius = 0.18 + Math.pow(c.id, 2.2) * 0.34;
      const depth = 0.06 + Math.pow(c.id, 1.6) * 0.16;

      const bowl = 1 - smoothstep(0, radius, c.f1);
      // Rim sits just outside the bowl and decays outward as ejecta.
      const rim = smoothstep(radius * 0.78, radius, c.f1) * (1 - smoothstep(radius, radius * 1.5, c.f1));

      h -= bowl * bowl * depth * weight * opts.craterStrength;
      h += rim * depth * 0.55 * weight * opts.craterStrength;
    }
  }

  // Slight bias toward land at the poles so ice caps have something to sit on.
  const polar = Math.abs(y);
  h += smoothstep(0.72, 1.0, polar) * 0.035;

  return clamp01(h);
}

// ---------------------------------------------------------------------------
// Threshold resolution
// ---------------------------------------------------------------------------

// The sliders are expressed as "% of the surface", but elevation is an
// arbitrary noise field - 0.5 is not automatically the 50th percentile. So
// sample the sphere evenly, sort the elevations, and read the actual cutoff at
// each requested percentile. Without this, "Ocean 60%" is a lie whose real
// coverage drifts with the seed.
// Find where the raw field actually sits so the continental slope can be
// placed on real percentiles instead of guessed constants. Cheap: it only
// evaluates the base field, not the full elevation stack.
async function calibrate(seed, sampleCount = 3000) {
  const samples = new Float64Array(sampleCount);
  const golden = Math.PI * (3 - Math.sqrt(5));
  let sliceStart = performance.now();
  for (let i = 0; i < sampleCount; i++) {
    const zc = 1 - (2 * i) / (sampleCount - 1);
    const r = Math.sqrt(Math.max(0, 1 - zc * zc));
    const th = golden * i;
    samples[i] = baseField(r * Math.cos(th), zc, r * Math.sin(th), seed);
    if (performance.now() - sliceStart > 7) {
      await breathe();
      sliceStart = performance.now();
    }
  }
  samples.sort();
  const at = (p) => samples[Math.max(0, Math.min(sampleCount - 1, Math.round(p * (sampleCount - 1))))];
  // The slope spans the middle of the distribution: everything below is basin,
  // everything above is platform, and the transition between them is short and
  // steep - which is what a continental shelf actually looks like.
  return { shelfLow: at(0.30), shelfHigh: at(0.72) };
}

async function resolveThresholds(seed, opts, preset, sampleCount = 6000) {
  const samples = new Float64Array(sampleCount);
  const golden = Math.PI * (3 - Math.sqrt(5));
  // Sliced like the main loop: six thousand elevation evaluations up front is
  // its own visible hitch at the start of every regenerate.
  let sliceStart = performance.now();
  for (let i = 0; i < sampleCount; i++) {
    // Fibonacci sphere: uniform in z gives equal-area coverage.
    const zc = 1 - (2 * i) / (sampleCount - 1);
    const r = Math.sqrt(Math.max(0, 1 - zc * zc));
    const th = golden * i;
    samples[i] = elevationAt(r * Math.cos(th), zc, r * Math.sin(th), seed, opts);
    if (performance.now() - sliceStart > 7) {
      await breathe();
      sliceStart = performance.now();
    }
  }
  samples.sort();

  const at = (pct) => {
    const idx = Math.round(clamp01(pct / 100) * (sampleCount - 1));
    return samples[Math.max(0, Math.min(sampleCount - 1, idx))];
  };

  const oceanCut = at(preset.ocean_pct);
  // Mountain/snow percentages are "% of land", not "% of globe".
  const landFrac = 1 - clamp01(preset.ocean_pct / 100);
  const mountainCut = at(preset.ocean_pct + landFrac * (100 - preset.mountain_pct));
  const snowCut = at(preset.ocean_pct + landFrac * (100 - preset.snow_pct));

  // Ice cap latitude from the spherical-cap area formula: a cap above
  // latitude L covers (1 - sin L) of the hemisphere.
  const iceLat = Math.asin(clamp01(1 - clamp01(preset.ice_pct / 100))) / (Math.PI / 2);

  return { oceanCut, mountainCut, snowCut, iceLat };
}

// ---------------------------------------------------------------------------
// Colour
// ---------------------------------------------------------------------------

const mixRGB = (a, b, t) => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];

const shade = (c, f) => [c[0] * f, c[1] * f, c[2] * f];

// Earth-like path: elevation picks the band, moisture picks the biome within
// the lowlands, then water features and ice are layered on top.
// ---------------------------------------------------------------------------
// Surface character
// ---------------------------------------------------------------------------
// Colour alone makes every biome a flat blotch that happens to be a different
// hue. What actually tells sand from forest from rock is the *surface*: how it
// clumps, which way its grain runs, and how it catches light. Each of these
// returns a tint, a roughness, and a micro-relief height that is folded into
// the normal map only - never into displacement, so the geometry stays sane
// while the lighting gains texture.

// Sand: dunes run in long parallel crests, so the field is sampled stretched
// (fine across latitude, coarse along it) and then folded into repeating
// ripples rather than left as smooth noise.
function sandDetail(s) {
  const d = fbm3(s.x * 7 + 301, s.y * 40 + 301, s.z * 7 + 301, s.seed + 755, 3);
  const ripple = Math.abs(Math.sin(d * Math.PI * 3.0));
  const grain = fbm3(s.x * 90, s.y * 90, s.z * 90, s.seed + 757, 2);
  return { lift: 1.0 + ripple * 0.16 + (grain - 0.5) * 0.06, rough: 0.94, micro: (ripple - 0.5) * 0.010 };
}

// Forest: a canopy is clumps of crowns with shadowed gaps between them, which
// is a cell structure rather than a smooth gradient.
function forestDetail(s) {
  const canopy = worley3(s.x * 30, s.y * 30, s.z * 30, s.seed + 733, 0);
  const clump = 1 - smoothstep(0, 0.34, canopy);
  const scatter = fbm3(s.x * 62, s.y * 62, s.z * 62, s.seed + 735, 2);
  // Lit crowns, dark gaps, plus fine leaf scatter on top.
  const lift = 0.78 + clump * 0.42 + (scatter - 0.5) * 0.16;
  return { lift, rough: 0.88 + clump * 0.08, micro: (clump - 0.5) * 0.013 };
}

// Grass: no structure to speak of, just a fine even mottle with faint drift.
function grassDetail(s) {
  const m = fbm3(s.x * 34, s.y * 34, s.z * 34, s.seed + 741, 3);
  const fine = fbm3(s.x * 105, s.y * 105, s.z * 105, s.seed + 743, 2);
  return { lift: 0.9 + m * 0.22 + (fine - 0.5) * 0.07, rough: 0.9, micro: (m - 0.5) * 0.005 };
}

// Rock: bedding planes and fracture. Ridged noise gives the striations, and
// the cracks read darker and rougher than the faces between them.
function rockDetail(s) {
  const strata = ridged3(s.x * 22, s.y * 22, s.z * 22, s.seed + 711, 3);
  const crack = smoothstep(0.58, 0.94, strata);
  const grit = fbm3(s.x * 120, s.y * 120, s.z * 120, s.seed + 713, 2);
  return {
    lift: 1.0 - crack * 0.42 + (grit - 0.5) * 0.10,
    rough: 0.86 + crack * 0.12,
    micro: (strata - 0.5) * 0.020,
  };
}

// Snow: the giveaway is not colour - it is that wind-glazed crust is nearly
// specular while fresh powder is matte, so roughness has to vary across it.
function snowDetail(s) {
  const drift = fbm3(s.x * 26, s.y * 26, s.z * 26, s.seed + 721, 3);
  const glint = fbm3(s.x * 150, s.y * 150, s.z * 150, s.seed + 723, 2);
  return {
    lift: 0.95 + drift * 0.10,
    rough: 0.62 - drift * 0.42,      // glazed patches catch the sun
    micro: (drift - 0.5) * 0.008 + (glint - 0.5) * 0.002,
  };
}

function genericPixel(p, s) {
  const { preset, th } = p;
  let col, rough, emissive = 0, micro = 0;

  if (s.isOcean) {
    // The seabed, not the sea. Water is a separate translucent shell in the
    // renderer, so what gets painted here is the floor *under* it: pale
    // carbonate sediment on the continental shelf grading to dark basaltic
    // rock on the abyssal plain. Painting flat blue here instead is what makes
    // an ocean look like a sticker rather than something with depth.
    const depth = clamp01((th.oceanCut - s.elev) / Math.max(0.001, th.oceanCut));
    const shelf = shade(preset.arid_color, 1.02);
    const abyss = shade(preset.rock_color, 0.45);
    col = mixRGB(shelf, abyss, smoothstep(0.06, 0.62, depth));
    // A little of the water's own colour bleeds into the bed so the two read
    // as one body rather than a blue film over unrelated ground.
    col = mixRGB(col, shade(preset.ocean_color, 0.9), 0.22);
    rough = 0.9;
  } else {
    const landT = clamp01((s.elev - th.oceanCut) / Math.max(0.001, 1 - th.oceanCut));

    if (s.elev >= th.snowCut) {
      const d = snowDetail(s);
      col = shade(preset.snow_color, d.lift);
      rough = d.rough;
      micro = d.micro;
    } else if (s.elev >= th.mountainCut) {
      const t = clamp01((s.elev - th.mountainCut) / Math.max(0.001, th.snowCut - th.mountainCut));
      const d = rockDetail(s);
      // Exposed rock pales and warms toward the peaks as vegetation and soil
      // give out, which keeps a range from reading as one grey mass.
      const base = mixRGB(preset.rock_color, shade(preset.rock_color, 1.35), t);
      col = shade(base, d.lift);
      rough = d.rough;
      micro = d.micro;
    } else {
      // Lowland biome banding by moisture, each with its own surface grain.
      const m = s.moist;
      let d;
      if (m > 0.62) { col = preset.forest_color; d = forestDetail(s); }
      else if (m > 0.42) { col = mixRGB(preset.plains_color, preset.forest_color, (m - 0.42) / 0.2); d = grassDetail(s); }
      else if (m > 0.28) { col = mixRGB(preset.arid_color, preset.plains_color, (m - 0.28) / 0.14); d = grassDetail(s); }
      else { col = preset.arid_color; d = sandDetail(s); }
      col = shade(col, d.lift);
      rough = d.rough;
      micro = d.micro;

      // Rivers. Kept deliberately narrow and desaturated: at whole-planet
      // scale a real river is a hairline, and drawing them bright blue turns
      // every continent into a glowing spiderweb. They also want genuinely wet
      // lowland, or the network sprawls across ground that has no water.
      const width = 0.005 + (1 - landT) * 0.005;
      const riverLine = 1 - smoothstep(0, width, s.river);
      const wetEnough = smoothstep(0.42, 0.62, m);
      const lowEnough = 1 - smoothstep(0.28, 0.5, landT);
      const riverAmt = riverLine * wetEnough * lowEnough;
      if (riverAmt > 0.02) {
        col = mixRGB(col, shade(preset.ocean_color, 1.05), riverAmt * 0.5);
        rough = rough + (0.15 - rough) * riverAmt;
      }
      // Lakes: Worley F1 basins, restricted to genuinely damp low ground.
      const lakeAmt = (1 - smoothstep(0, 0.055, s.lake)) * wetEnough * lowEnough;
      if (lakeAmt > 0.02) {
        col = mixRGB(col, preset.ocean_color, lakeAmt * 0.8);
        rough = rough + (0.09 - rough) * lakeAmt;
      }
    }
  }

  if (s.iceCap) {
    const sd = snowDetail(s);
    micro = sd.micro;
    // Fade in over the last few degrees so the cap has a ragged margin rather
    // than a drawn-on edge, and let sea ice sit thinner than glacial ice.
    const t = clamp01((s.latAbs - (th.iceLat - 0.06)) / 0.16);
    // Fine crevasses. Deliberately high-frequency and weak: an earlier version
    // reused the coarse cap-boundary field here and the caps came out looking
    // like visible honeycomb polygons.
    const crev = (1 - smoothstep(0, 0.028, s.iceCrack)) * 0.5
               + (1 - smoothstep(0, 0.012, s.iceFine)) * 0.5;
    let ice = mixRGB(preset.snow_color, shade(preset.snow_color, 0.88), crev * 0.55);
    // Thin ice over deep water keeps a hint of the ocean beneath it.
    if (s.isOcean) ice = mixRGB(mixRGB(col, preset.snow_color, 0.55), ice, clamp01(t * 1.3));
    col = mixRGB(col, ice, clamp01(0.15 + t * 0.85));
    rough = 0.35 + crev * 0.25;
  }

  if (preset.lava_glow) {
    // Lava sits in the cracks and the lowest ground.
    const crack = 1 - smoothstep(0, 0.05, s.river);
    if (!s.isOcean && crack > 0) emissive = Math.max(emissive, crack * 0.9);
    if (s.elev < th.oceanCut * 0.85) emissive = Math.max(emissive, 0.7);
  }

  if (preset.city_lights && !s.isOcean && !s.iceCap && s.elev < th.mountainCut) {
    // Cities cluster - a broad region field gates the fine point field.
    const region = s.cityRegion;
    if (region > 0.62) {
      const pts = 1 - smoothstep(0, 0.09, s.cityPoint);
      emissive = Math.max(emissive, pts * (region - 0.62) / 0.38);
    }
  }

  return { col, rough, emissive, micro };
}

// Airless/rocky path: no moisture, no vegetation. Elevation plus mineral veins,
// crystal facets and lava networks do all the work.
function rockyPixel(p, s) {
  const { preset, th } = p;
  let col, emissive = 0;

  const t = clamp01((s.elev - 0.2) / 0.8);
  col = mixRGB(preset.arid_color, preset.rock_color, t);

  // Bare rock everywhere, so the striation and fracture detail carries the
  // whole surface here rather than just the peaks.
  const d = rockDetail(s);
  col = shade(col, d.lift);
  let rough = d.rough;
  let micro = d.micro;

  if (s.elev >= th.snowCut) col = mixRGB(col, preset.snow_color, 0.7);

  // Mineral veins / crystal facets: F2-F1 again, but read as hard lines.
  const vein = 1 - smoothstep(0, 0.04, s.vein);
  if (vein > 0) col = mixRGB(col, preset.plains_color, vein * 0.8);

  if (preset.base_key === 'crystal') {
    const facet = 1 - smoothstep(0, 0.02, s.vein);
    if (facet > 0) { col = mixRGB(col, preset.snow_color, facet * 0.6); rough = 0.15; }
  }

  if (preset.lava_glow) {
    const crack = 1 - smoothstep(0, 0.055, s.river);
    if (crack > 0) {
      col = mixRGB(col, [1.0, 0.35, 0.05], crack * 0.7);
      emissive = Math.max(emissive, crack);
    }
    if (s.elev < th.oceanCut) {
      col = mixRGB(col, [1.0, 0.45, 0.1], 0.6);
      emissive = Math.max(emissive, 0.85);
    }
  }

  return { col, rough, emissive, micro };
}

// ---------------------------------------------------------------------------
// Gas giants
// ---------------------------------------------------------------------------

// There is no surface on a gas giant at all: what you look at is the top of a
// cloud deck, organised by zonal wind into alternating light zones (rising,
// cold, high ammonia haze) and dark belts (sinking, warmer, showing deeper
// cloud), with vortices caught in the shear between them.
//
// The whole look hangs on *anisotropic* warping. Zonal winds stretch the
// turbulence until it is far wider than it is tall, so the sample point is
// pushed hard in longitude and barely at all in latitude, and every noise
// field is read coarse around the equator and fine across it. Warping
// isotropically - the obvious thing, and what the terrain path does - gives a
// marbled ball that reads as polished stone rather than as weather.
function gasSample(x, y, z, lon, latAbs, seed) {
  // Zonal wind profile. A function of latitude *alone*, so every point on a
  // parallel is dragged by the same amount and a band stays coherent the whole
  // way round the planet instead of tearing into blobs.
  const jet = fbm3(0.0, y * 5.5 + 17.0, 0.0, seed + 1201, 4) - 0.5;
  const dphi = jet * 2.6;
  const cs = Math.cos(dphi), sn = Math.sin(dphi);
  // Rotating (x, z) is a true displacement in longitude - the sheared frame
  // every other field below is then read in.
  const wx = x * cs - z * sn, wz = x * sn + z * cs;

  return {
    x, y, z, lon, latAbs, seed,
    // Coarse in longitude, fine in latitude: thin drawn-out filaments.
    turb: fbm3(wx * 1.6, y * 13.0, wz * 1.6, seed + 1211, 5),
    fine: fbm3(wx * 4.2, y * 34.0, wz * 4.2, seed + 1213, 4),
    // Band-edge undulation, same anisotropy an octave lower.
    wobble: fbm3(wx * 1.1 + 4.0, y * 6.5, wz * 1.1 + 4.0, seed + 1221, 4) - 0.5,
    // Band *widths* are not uniform either. Warping the latitude coordinate
    // before the band function stretches some belts and pinches others, which
    // is most of the difference between weather and wood grain. A function of
    // latitude alone again, so it cannot tilt a band out of true.
    bandWarp: (fbm3(0.0, y * 2.3 + 61.0, 0.0, seed + 1241, 3) - 0.5) * 0.55,
    // Vortices, squashed in latitude so cells come out as longitude-elongated
    // ovals rather than circles.
    cell: worleyCell3(wx * 3.4, y * 9.0, wz * 3.4, seed + 1231),
  };
}

// Shortest signed distance between two longitudes, across the seam.
function lonDelta(a, b) {
  let d = a - b;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

function bandedPixel(p, s) {
  const { preset } = p;
  const bands = preset.band_count || 9;

  // Belts and zones alternate with latitude. Multiplying by sin(lat) rather
  // than latitude itself narrows the bands toward the poles, which is what the
  // real jets do.
  const phase = (s.y + s.bandWarp) * bands + s.wobble * 0.55;
  // Sharpened from a sine into an edge: a belt boundary is a front, not a fade.
  let band = smoothstep(0.28, 0.72, Math.sin(phase * Math.PI) * 0.5 + 0.5);

  // Turbulent exchange across the boundary drags cloud from one band into the
  // next in filaments, which is what stops the planet reading as painted-on
  // stripes.
  const mix = clamp01(band + (s.turb - 0.5) * 0.85 + (s.fine - 0.5) * 0.30);

  // arid = belt (deep, warm), plains = zone (high, bright), forest = the
  // darkest cloud showing through the belt floor. Reusing the terrestrial
  // colour slots keeps the whole existing palette UI working unchanged.
  let col = mixRGB(preset.arid_color, preset.plains_color, mix);
  col = mixRGB(preset.forest_color, col, smoothstep(0.0, 0.30, mix));
  col = shade(col, 0.90 + s.fine * 0.20);

  // Polar hood: the banding breaks down at high latitude into a flat haze.
  const hood = smoothstep(0.64, 1.0, s.latAbs);
  col = mixRGB(col, preset.snow_color, hood * 0.62);

  let rough = 0.95 - mix * 0.15;
  let micro = (s.turb - 0.5) * 0.030 + (s.fine - 0.5) * 0.012;

  // --- Vortices ---------------------------------------------------------
  // Only cells in the top of the id distribution carry a storm, so the belts
  // are mostly clear with occasional ovals rather than uniformly spotted.
  if (s.cell.id > 0.62) {
    const radius = 0.16 + (s.cell.id - 0.62) * 0.55;
    const core = 1 - smoothstep(radius * 0.35, radius, s.cell.f1);
    if (core > 0.01) {
      // Storms are brighter and higher than the belt they sit in.
      const tint = mixRGB(preset.plains_color, preset.snow_color, 0.35);
      col = mixRGB(col, tint, core * 0.55);
      micro += core * 0.02;
      rough -= core * 0.1;
    }
  }

  // --- The great spot ---------------------------------------------------
  // One large anticyclone per world, parked in the shear between two bands.
  // Every giant we have photographed has one, and it is the single feature
  // that makes a planet legible as a specific place rather than as stripes.
  if (preset.great_spot !== false) {
    const sd = (Math.sin(s.seed * 0.00173) * 0.5 + 0.5);
    const spotLon = (sd * 2 - 1) * Math.PI;
    const spotLat = (preset.spot_lat !== undefined ? preset.spot_lat : -0.34);
    const dLon = lonDelta(s.lon, spotLon);
    const dLat = s.y - spotLat;
    // Elongated in longitude, as a real spot is - it is a vortex sheared by
    // the same winds that draw the bands out.
    const rr = Math.sqrt((dLon / 0.62) * (dLon / 0.62) + (dLat / 0.15) * (dLat / 0.15));
    if (rr < 1.25) {
      const ang = Math.atan2(dLat / 0.15, dLon / 0.62);
      // Logarithmic swirl, same construction as the hurricane in the cloud
      // shader: the twist has to grow with radius or it reads as a pinwheel.
      const swirl = Math.cos(ang * 2 - Math.log(Math.max(rr, 0.02)) * 3.2) * 0.5 + 0.5;
      const body = 1 - smoothstep(0.72, 1.15, rr);
      const spot = body * (0.62 + swirl * 0.38);
      const spotCol = preset.spot_color || preset.ocean_color;
      col = mixRGB(col, spotCol, spot * 0.85);
      // A pale collar of upwelled cloud around the rim.
      const collar = smoothstep(0.80, 1.02, rr) * (1 - smoothstep(1.02, 1.24, rr));
      col = mixRGB(col, preset.snow_color, collar * 0.35);
      micro += body * 0.035;
      rough -= body * 0.15;
    }
  }

  // Hot giants glow from below: the deep belts are the thin places in the
  // deck, so the heat leaks out through exactly the bands that read darkest
  // in reflected light. Reuses the same lava_glow flag the volcanic worlds
  // carry, so the toggle means one consistent thing everywhere.
  let emissive = 0;
  if (preset.lava_glow) emissive = Math.pow(1 - mix, 2.0) * 0.85;

  return { col, rough: clamp01(rough), emissive, micro };
}

// ---------------------------------------------------------------------------
// Normal map
// ---------------------------------------------------------------------------

// Central-difference height -> tangent-space normal. Done on the CPU rather
// than in the shader so the fine relief survives at grazing angles and in the
// flat map view.
function heightToNormal(height, w, h, strength) {
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    const yn = y > 0 ? y - 1 : y;
    const yp = y < h - 1 ? y + 1 : y;
    for (let x = 0; x < w; x++) {
      const xn = (x - 1 + w) % w;   // wrap: the map is seamless in longitude
      const xp = (x + 1) % w;
      const dx = (height[y * w + xn] - height[y * w + xp]) * strength;
      const dy = (height[yn * w + x] - height[yp * w + x]) * strength;
      const len = Math.sqrt(dx * dx + dy * dy + 1);
      const o = (y * w + x) * 4;
      out[o] = ((dx / len) * 0.5 + 0.5) * 255;
      out[o + 1] = ((dy / len) * 0.5 + 0.5) * 255;
      out[o + 2] = (1 / len) * 255;
      out[o + 3] = 255;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

// Async so the row loop can yield: a full bake is seconds of solid CPU, and
// without handing control back the window just freezes with a dead progress
// bar. Yields on the same cadence as the progress callback.
//
// MessageChannel rather than setTimeout(0): browsers clamp nested timeouts to
// 4ms, and to a full 1000ms once the window is hidden or backgrounded, which
// turned a ~2s bake into a 30s+ one whenever the window lost focus mid-render.
// A channel message is an unclamped macrotask, so it yields without the tax.
const _chan = typeof MessageChannel !== 'undefined' ? new MessageChannel() : null;
const breathe = _chan
  ? () => new Promise((resolve) => {
      _chan.port1.onmessage = () => resolve();
      _chan.port2.postMessage(0);
    })
  : () => new Promise((r) => setTimeout(r, 0));

// Leaves roughly half a 60fps frame for rendering the scene the user is
// watching while a main-thread bake runs underneath it. Workers get a far
// coarser slice: nothing is being drawn on that thread, so the only reason to
// yield at all is to post a progress message.
const SLICE_MS = 7;

// Everything a bake needs that depends on the world rather than on the pixel:
// the terrain shaping constants and the percentile-solved thresholds.
//
// Split out from the bake itself so a parallel bake can solve once and hand
// the same answers to every worker. Solving per worker would waste the work
// eight times over and, worse, let two workers disagree about where sea level
// is - a seam straight down the map at every slice boundary.
async function solveWorld(preset, seed) {
  const isRockyFam = ROCKY_FAMILIES.has(preset.base_key);
  const opts = {
    mountainStrength: 0.55,
    // Airless worlds keep sharp tectonic-free relief and dramatic rifts;
    // wet worlds have their canyons cut by water and their mesas softened.
    canyonStrength: isRockyFam ? 1.25 : 1.0,
    terraceStrength: isRockyFam ? 0.55 : 0.32,
    // Airless worlds keep their impact record; anything with weather and water
    // has eroded most of it away, so a trace is enough - at full strength the
    // craters fight the coastlines and the whole surface reads as lumpy.
    craterStrength: isRockyFam ? 1.0 : 0.04,
    // Off unless a world asks for it: seamount chains are a particular kind of
    // world, not a feature every ocean should grow.
    seamountStrength: preset.seamount_strength || 0,
  };

  // A gas giant has no solid surface, so there is no elevation field to take
  // percentiles of and nothing for the nine thousand sample evaluations to
  // measure. Sea level is pinned at the mid-point purely so the displacement
  // bias in the renderer resolves to zero and the sphere stays a sphere.
  if (GAS_FAMILIES.has(preset.base_key)) {
    return { opts, th: { oceanCut: 0.5, mountainCut: 1.1, snowCut: 1.2, iceLat: 2 } };
  }

  Object.assign(opts, await calibrate(seed));
  const th = await resolveThresholds(seed, opts, preset);
  return { opts, th };
}

// Bake rows [y0, y1) of the map set.
//
// Row-independent by construction: every pixel is a pure function of its own
// position, the seed and the solved thresholds, which is exactly what makes
// splitting the image across workers safe. The only cross-row step in the
// whole generator is the normal map, and that is deferred to assemble().
async function bakeRows(job) {
  const { preset, seed, width, height, opts, th } = job;
  const y0 = job.y0 | 0, y1 = job.y1 | 0;
  const onProgress = job.onProgress;
  const sliceMs = job.sliceMs || SLICE_MS;

  const isGas = GAS_FAMILIES.has(preset.base_key);
  const isRocky = ROCKY_FAMILIES.has(preset.base_key);
  const pixelFn = isGas ? bandedPixel : (isRocky ? rockyPixel : genericPixel);
  const ctx = { preset, th };

  const rows = Math.max(0, y1 - y0);
  const n = width * rows;
  const color = new Uint8ClampedArray(n * 4);
  const emissive = new Uint8ClampedArray(n * 4);
  const roughness = new Uint8ClampedArray(n * 4);
  const elevImg = new Uint8ClampedArray(n * 4);
  const heightF = new Float32Array(n);

  // Coverage stats are area-weighted by cos(lat). An equirectangular grid badly
  // over-represents the poles - a row at 80 deg covers a sixth of the real
  // surface an equatorial row does - so counting raw pixels reports far more
  // ice and far less ocean than the planet actually has.
  let oceanArea = 0, iceArea = 0, moistSum = 0, tempSum = 0, totalArea = 0;

  let sliceStart = performance.now();

  for (let py = y0; py < y1; py++) {
    const lat = (0.5 - py / height) * Math.PI;
    const latAbs = Math.abs(lat) / (Math.PI / 2);
    const cosLat = Math.cos(lat), sinLat = Math.sin(lat);
    const areaW = Math.max(0, cosLat);

    for (let px = 0; px < width; px++) {
      const lon = (px / width) * Math.PI * 2 - Math.PI;
      const x = cosLat * Math.cos(lon);
      const y = sinLat;
      const z = cosLat * Math.sin(lon);

      let out, elev, moist, temp, isOcean = false, iceCap = false;

      if (isGas) {
        const s = gasSample(x, y, z, lon, latAbs, seed);
        out = bandedPixel(ctx, s);
        // Flat: pinned to the same value solveWorld() used for sea level, so
        // the displacement bias cancels it out exactly and the cloud detail
        // lives entirely in the normal map.
        elev = 0.5;
        moist = clamp01(s.turb + preset.moist_bias);
        // Cloud-top temperature: no surface, so no lapse-rate term.
        temp = (1 - latAbs) * 0.55 + preset.temp_bias;
      } else {
        elev = elevationAt(x, y, z, seed, opts);
        const warp = warpVector(x, y, z, seed);
        moist = clamp01(fbm3(x * 2 + 50, y * 2 + 50, z * 2 + 50, seed + 99, 4) + preset.moist_bias);
        temp = (1 - latAbs) + preset.temp_bias - Math.max(0, elev - 0.55) * 1.2;
        // Cap boundary wobble wants a smooth organic field, not a cellular one -
        // FBM gives a wandering margin, Worley gave polygon edges.
        const iceWobble = fbm3(x * 3.1 + 12, y * 3.1 + 12, z * 3.1 + 12, seed + 250, 4) - 0.5;
        isOcean = elev < th.oceanCut;
        // Ice also creeps down mountains and out of cold ground, not only from
        // the poles, so high or cold terrain can hold it at lower latitudes.
        const altitudeChill = Math.max(0, elev - th.snowCut * 0.92) * 1.4;
        iceCap = latAbs > th.iceLat + iceWobble * 0.13
              || (!isOcean && temp + altitudeChill < 0.06 + iceWobble * 0.05);

        const s = {
          // Position and seed travel with the sample so each biome can pull the
          // micro-detail field it needs, and only the biome that needs it pays.
          x, y, z, seed,
          elev, moist, temp, latAbs, isOcean, iceCap,
          iceCrack: warpedNetwork(x, y, z, warp, seed + 260, 16, 0.10),
          iceFine: warpedNetwork(x, y, z, warp, seed + 270, 41, 0.05),
          river: warpedNetwork(x, y, z, warp, seed + 400, 5.5, 0.55),
          lake: warpedNetwork(x, y, z, warp, seed + 520, 4.2, 0.35, 0),
          vein: warpedNetwork(x, y, z, warp, seed + 150, 6.5, 0.40),
          cityRegion: preset.city_lights ? fbm3(x * 2.4 + 11, y * 2.4 + 11, z * 2.4 + 11, seed + 800, 3) : 0,
          cityPoint: preset.city_lights ? worley3(x * 26, y * 26, z * 26, seed + 810, 0) : 1,
        };
        out = pixelFn(ctx, s);
      }

      const idx = (py - y0) * width + px;
      const o = idx * 4;

      color[o] = out.col[0] * 255;
      color[o + 1] = out.col[1] * 255;
      color[o + 2] = out.col[2] * 255;
      color[o + 3] = 255;

      const em = out.emissive;
      emissive[o] = em * 255;
      emissive[o + 1] = em * 255 * 0.42;
      emissive[o + 2] = em * 255 * 0.12;
      emissive[o + 3] = 255;

      const r = clamp01(out.rough * preset.base_roughness_mult) * 255;
      roughness[o] = roughness[o + 1] = roughness[o + 2] = r;
      roughness[o + 3] = 255;

      const hv = elev * 255;
      elevImg[o] = elevImg[o + 1] = elevImg[o + 2] = hv;
      elevImg[o + 3] = 255;
      // Normal map only: micro-relief gives each biome its own tactile grain
      // under lighting without disturbing displacement or the water depth,
      // both of which read the untouched elevation image.
      heightF[idx] = elev + (out.micro || 0);

      if (isOcean) oceanArea += areaW;
      if (iceCap) iceArea += areaW;
      moistSum += moist * areaW;
      tempSum += temp * areaW;
      totalArea += areaW;
    }

    // Time-sliced rather than every-N-rows. A fixed row count is a fixed
    // amount of *work*, but the cost per row scales with width, so at 2048 a
    // 16-row chunk is a ~100ms block that blows straight through the frame
    // budget and makes the whole scene stutter while a slider is being
    // dragged. Yielding on elapsed time keeps every chunk inside one frame.
    if (performance.now() - sliceStart > sliceMs || py === y1 - 1) {
      if (onProgress) onProgress((py + 1 - y0) / Math.max(1, rows));
      await breathe();
      sliceStart = performance.now();
    }
  }

  return {
    y0, y1, width,
    color, emissive, roughness, elevImg, heightF,
    area: { oceanArea, iceArea, moistSum, tempSum, totalArea },
  };
}

// Stitch bake slices back into one map set and derive the normal map.
//
// The normal map is the one step that cannot be sliced: a central difference
// needs the row above and the row below, so a worker working on rows 512-1023
// has no idea what is at row 511. Doing it here, once, over the assembled
// height field, is both correct and cheap next to the bake itself.
function assemble(parts, width, height, th) {
  parts.sort((a, b) => a.y0 - b.y0);

  const n = width * height;
  const color = new Uint8ClampedArray(n * 4);
  const emissive = new Uint8ClampedArray(n * 4);
  const roughness = new Uint8ClampedArray(n * 4);
  const elevation = new Uint8ClampedArray(n * 4);
  const heightF = new Float32Array(n);

  let oceanArea = 0, iceArea = 0, moistSum = 0, tempSum = 0, totalArea = 0;

  for (const p of parts) {
    const o4 = p.y0 * width * 4, o1 = p.y0 * width;
    color.set(p.color, o4);
    emissive.set(p.emissive, o4);
    roughness.set(p.roughness, o4);
    elevation.set(p.elevImg, o4);
    heightF.set(p.heightF, o1);
    oceanArea += p.area.oceanArea;
    iceArea += p.area.iceArea;
    moistSum += p.area.moistSum;
    tempSum += p.area.tempSum;
    totalArea += p.area.totalArea;
  }

  const normal = heightToNormal(heightF, width, height, 6.0);
  const denom = totalArea || 1;

  return {
    width, height,
    color, emissive, roughness, elevation, normal,
    oceanCut: th.oceanCut,
    stats: {
      oceanPct: Math.round((oceanArea / denom) * 100),
      icePct: Math.round((iceArea / denom) * 100),
      humidityPct: Math.round((moistSum / denom) * 100),
      tempC: Math.round((tempSum / denom) * 45 - 5),
    },
  };
}

// Single-threaded bake. Still the path used when Workers are unavailable, and
// the one the low-resolution system-view thumbnails take, where the whole job
// is smaller than the cost of waking a worker pool.
async function generatePlanet({ preset, seed, width, height, onProgress }) {
  const { opts, th } = await solveWorld(preset, seed);
  const part = await bakeRows({
    preset, seed, width, height, opts, th,
    y0: 0, y1: height, onProgress, sliceMs: SLICE_MS,
  });
  return assemble([part], width, height, th);
}

// ---------------------------------------------------------------------------
// Point probe
// ---------------------------------------------------------------------------

// What is at this spot? Re-runs the classification for a single sample rather
// than storing per-texel biome maps, which at 4096 would cost tens of megabytes
// to answer a question about one pixel under the cursor. One elevation
// evaluation is microseconds, so this is comfortably cheap enough to run on
// every mouse move.
function probeAt(lat, lon, preset, seed, opts, th) {
  const cosLat = Math.cos(lat), sinLat = Math.sin(lat);
  const x = cosLat * Math.cos(lon), y = sinLat, z = cosLat * Math.sin(lon);
  const latAbs = Math.abs(lat) / (Math.PI / 2);

  if (GAS_FAMILIES.has(preset.base_key)) {
    const s = gasSample(x, y, z, lon, latAbs, seed);
    const bands = preset.band_count || 9;
    const phase = (s.y + s.bandWarp) * bands + s.wobble * 0.55;
    const band = smoothstep(0.28, 0.72, Math.sin(phase * Math.PI) * 0.5 + 0.5);
    let biome = band > 0.55 ? "Zone" : "Belt";
    if (latAbs > 0.72) biome = "Polar hood";
    else if (s.cell.id > 0.62 && s.cell.f1 < 0.16) biome = "Vortex";
    return {
      biome,
      elevKm: null,
      tempC: Math.round(((1 - latAbs) * 0.55 + preset.temp_bias) * 45 - 5),
      moistPct: Math.round(clamp01(s.turb + preset.moist_bias) * 100),
    };
  }

  const elev = elevationAt(x, y, z, seed, opts);
  const moist = clamp01(fbm3(x * 2 + 50, y * 2 + 50, z * 2 + 50, seed + 99, 4) + preset.moist_bias);
  const temp = (1 - latAbs) + preset.temp_bias - Math.max(0, elev - 0.55) * 1.2;
  const iceWobble = fbm3(x * 3.1 + 12, y * 3.1 + 12, z * 3.1 + 12, seed + 250, 4) - 0.5;
  const isOcean = elev < th.oceanCut;
  const altitudeChill = Math.max(0, elev - th.snowCut * 0.92) * 1.4;
  const iceCap = latAbs > th.iceLat + iceWobble * 0.13
              || (!isOcean && temp + altitudeChill < 0.06 + iceWobble * 0.05);

  let biome;
  if (iceCap) biome = isOcean ? "Sea ice" : "Ice sheet";
  else if (isOcean) {
    const depth = clamp01((th.oceanCut - elev) / Math.max(0.001, th.oceanCut));
    biome = depth > 0.55 ? "Abyssal plain" : depth > 0.18 ? "Ocean" : "Shelf";
  } else if (ROCKY_FAMILIES.has(preset.base_key)) {
    biome = elev >= th.snowCut ? "Highland frost" : elev >= th.mountainCut ? "Massif" : "Regolith";
  } else if (elev >= th.snowCut) biome = "Snowfield";
  else if (elev >= th.mountainCut) biome = "Mountain";
  else if (moist > 0.62) biome = "Forest";
  else if (moist > 0.42) biome = "Grassland";
  else if (moist > 0.28) biome = "Steppe";
  else biome = "Desert";

  // Elevation as a real number rather than a 0-1 field value. The displacement
  // scale in the renderer is 0.092 of a unit radius; on an Earth-sized world
  // that is ~586 km of relief across the whole range, which is far too much to
  // report honestly, so the readout is quoted against sea level on a scale
  // where the full land range spans roughly 9 km - about right for a
  // terrestrial planet, and clearly labelled as approximate in the UI.
  const span = Math.max(0.001, 1 - th.oceanCut);
  const elevKm = ((elev - th.oceanCut) / span) * 9.0;

  return {
    biome,
    elevKm,
    tempC: Math.round(temp * 45 - 5),
    moistPct: Math.round(moist * 100),
  };
}

  NS.generatePlanet = generatePlanet;
  NS.solveWorld = solveWorld;
  NS.bakeRows = bakeRows;
  NS.assemble = assemble;
  NS.probeAt = probeAt;
  NS.ROCKY_FAMILIES = ROCKY_FAMILIES;
  NS.GAS_FAMILIES = GAS_FAMILIES;
})(self.ORRERY);
