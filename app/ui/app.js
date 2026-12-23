(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const NS = window.ORRERY;
  const { fbm3, clamp01, smoothstep } = NS.noise;

  // ---------------------------------------------------------------
  // Backend bridge. Same probe-for-a-real-method pattern the other glass
  // apps use: pywebview creates window.pywebview.api as an empty object
  // first and attaches the Python methods a moment later, so testing for
  // the object alone reports ready while every call is still undefined.
  // ---------------------------------------------------------------
  const hasNative = () =>
    !!(window.pywebview && window.pywebview.api &&
       typeof window.pywebview.api.getState === "function");

  const MockBackend = {
    async getState() { return { preset: "earth", seed: 12345, detail: 1024, spin: true }; },
    async setState() { return true; },
    async exportPng() { return { ok: true, path: "(preview mode)" }; },
    async beginMapExport() { return { ok: true, dir: "(preview mode)" }; },
    async writeMapFile() { return { ok: true }; },
    async writeTextFile() { return { ok: true }; },
    async revealPath() { return false; },
    async restartApp() {},
    async savePreset(k, p) { return { ok: true, custom: {} }; },
    async deletePreset() { return { ok: true, custom: {} }; },
    async revealExports() { return false; },
    async closeWindow() {}, async minimizeWindow() {}, async toggleFullscreen() {},
    async beginDrag() { return false; }, async dragWindow() { return false; },
    async endDrag() { return true; }, async lockWindowDrag() { return true; },
  };

  const Backend = new Proxy({}, {
    get: (_t, prop) => (...args) => {
      if (hasNative() && typeof window.pywebview.api[prop] === "function") {
        return window.pywebview.api[prop](...args);
      }
      if (window.pywebview) {
        return Promise.reject(new Error(`backend method "${String(prop)}" unavailable`));
      }
      const fn = MockBackend[prop];
      return typeof fn === "function" ? fn.apply(MockBackend, args) : Promise.resolve(null);
    },
  });

  // ---------------------------------------------------------------
  // State
  // ---------------------------------------------------------------
  const S = {
    preset: null,
    seed: 12345,
    detail: 1024,
    spin: true,
    // Enough to throw a clear terminator without hiding the terrain you are
    // there to look at. Fully adjustable from the Lighting section.
    sunAngle: 34,
    nightLift: 0.18,    // how far from black the unlit hemisphere sits
    exposure: 1.15,
    rings: "none",
    clouds: 0.45,
    waterDensity: 5.5,   // Beer-Lambert coefficient for water opacity
    waves: 0.05,         // ripple strength on the water surface
    sky: "nebula",       // backdrop style
    weather: "scattered",
    mapView: false,
    // Current values ease toward the T targets from the render loop.
    mapZoom: 1, mapZoomT: 1,
    mapPanX: 0, mapPanY: 0,
    mapPanTX: 0, mapPanTY: 0,
    mapBase: null,       // offscreen copy blitted while the view is moving
    mapDirty: false,
    mapRest: 0,
    mapTool: "pan",      // "pan" | "place"
    mapKind: "city",     // what Place drops
    terr: null,          // decoded owner grid
    terrOwner: null,     // the preset that grid belongs to
    terrEdges: null,     // cached border segments
    terrFaction: 1,      // which faction Claim assigns
    terrBrushPx: 22,     // brush radius in screen pixels, not degrees
    terrLast: null,      // last stamp, so a stroke can be joined up
    mapCursor: null,     // for the brush ring
    terrErase: false,
    mapSel: null,        // id of the selected marker
    busy: false,
    custom: {},          // user-saved worlds, keyed like built-ins
    stats: null,
    dirty: null,        // debounce handle for slider-driven regeneration
    // The solved world from the last bake. Held so the hover probe can answer
    // "what is under the cursor" against exactly the thresholds that were
    // drawn, rather than re-solving and quietly disagreeing with the picture.
    opts: null,
    th: null,
    lastBake: null,     // full map set, for the texture export
    history: [],        // undo stack of planet snapshots
    systemView: false,
    system: [],         // worlds placed on orbits, as {key, seed, dist, ...}
    star: null,         // the system's star, set from saved state at boot
    categories: {},     // per-world category overrides, keyed like presets
    openCats: {},       // which rail groups are expanded
    openPanels: {},     // which side-panel sections are expanded
    timeScale: 1,       // system-view orbital speed multiplier
  };

  const toRGBHex = (c) =>
    "#" + [0, 1, 2].map((i) => Math.round(clamp01(c[i]) * 255).toString(16).padStart(2, "0")).join("");
  const fromRGBHex = (h) => [
    parseInt(h.slice(1, 3), 16) / 255,
    parseInt(h.slice(3, 5), 16) / 255,
    parseInt(h.slice(5, 7), 16) / 255,
  ];

  // ---------------------------------------------------------------
  // Toasts / status
  // ---------------------------------------------------------------
  const ICON_OK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M20 6L9 17l-5-5"/></svg>`;
  const ICON_ERR = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M12 8v5M12 17h.01"/><circle cx="12" cy="12" r="9"/></svg>`;

  function toast(msg, kind = "ok") {
    const el = document.createElement("div");
    el.className = `toast ${kind}`;
    el.innerHTML = (kind === "err" ? ICON_ERR : ICON_OK) + `<span></span>`;
    el.lastChild.textContent = msg;
    $("toasts").appendChild(el);
    setTimeout(() => { el.classList.add("out"); setTimeout(() => el.remove(), 260); }, 2100);
  }

  function setStatus(text, busy = false) {
    $("statusText").textContent = text;
    $("statusDot").className = "status-dot" + (busy ? " busy" : "");
  }
  function setProgress(pct) {
    $("genProgress").classList.add("on");
    $("genProgressBar").style.width = pct + "%";
  }
  function hideProgress() {
    $("genProgress").classList.remove("on");
    $("genProgressBar").style.width = "0%";
  }

  // ---------------------------------------------------------------
  // Three.js scene
  // ---------------------------------------------------------------
  const V = {};
  const _sunObj = new THREE.Vector3();
  const _invM = new THREE.Matrix4();

  function initScene() {
    const canvas = $("view");
    // Opaque, not alpha: the drifting goo blobs behind the shell would
    // otherwise bleed through the viewport and read as stray suns hanging in
    // space. The starfield supplies all the depth this view needs.
    V.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, preserveDrawingBuffer: true });
    V.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    V.renderer.setClearColor(0x03050e, 1);
    // Colour management: the albedo/emissive textures are authored in sRGB, so
    // the renderer has to output sRGB too. Left at the r128 default of linear
    // output, every planet renders visibly washed out and flat.
    V.renderer.outputEncoding = THREE.sRGBEncoding;
    // Filmic tone mapping keeps the lit limb from clipping to flat white while
    // still letting lava and city lights read as genuinely bright.
    V.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    V.renderer.toneMappingExposure = S.exposure;
    V.maxAniso = V.renderer.capabilities.getMaxAnisotropy();

    V.scene = new THREE.Scene();
    V.scene.background = new THREE.Color(0x03050e);
    V.camera = new THREE.PerspectiveCamera(42, 1, 0.1, 500);
    V.camera.position.set(0, 0.6, 3.4);

    V.sun = new THREE.DirectionalLight(0xfff4e8, 1.35);
    // Deliberately off-axis from the default camera. Lit straight down the view
    // vector the globe reads as a flat evenly-lit disc with no terminator at
    // all; a decent angle between the two is what sells it as a sphere.
    setSunAngle(S.sunAngle);
    V.scene.add(V.sun);
    // Deliberately very low: a planet's night side is lit only by starlight and
    // whatever its moons bounce back. Anything brighter flattens the terminator
    // and the whole globe reads as a evenly-lit ball rather than a lit sphere
    // with a real shadow. Just enough to keep the umbra from being pure black.
    V.ambient = new THREE.AmbientLight(0x121a33, 0.02 + S.nightLift * 0.5);
    V.scene.add(V.ambient);

    V.root = new THREE.Group();
    V.scene.add(V.root);

    // Moons live inside the planet's frame, not loose in the scene, so they
    // inherit its axial tilt. Their own group then carries the orbital plane,
    // which is the same plane the rings sit in - see applyRings().
    V.moonFrame = new THREE.Group();
    V.root.add(V.moonFrame);

    // Planet. MeshStandardMaterial rather than a hand-ported spatial shader:
    // it already does PBR + normal/roughness/emissive/displacement, which is
    // everything the Godot planet shader was doing by hand.
    V.planet = new THREE.Mesh(
      new THREE.SphereGeometry(1, 192, 96),
      new THREE.MeshStandardMaterial({ metalness: 0.0, roughness: 0.9 })
    );
    installTerrainShadows(V.planet.material);
    V.root.add(V.planet);

    // Water. A real translucent shell sitting exactly at sea level rather than
    // blue paint baked into the surface, so the seabed shows through the
    // shallows, depth actually reads as depth, and coasts and mountains rise
    // out of it. Absorption is Beer-Lambert: light falls off exponentially
    // with depth, which is the whole reason shallow water is clear and deep
    // water is not.
    V.waterMat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false,
      uniforms: {
        uElev: { value: null },
        uSea: { value: 0.5 },
        uShallow: { value: new THREE.Color(0x4fd0e0) },
        uDeep: { value: new THREE.Color(0x041d46) },
        uSun: { value: new THREE.Vector3(1, 0, 0) },
        uDensity: { value: 5.5 },     // how fast the water turns opaque
        uNightLift: { value: 0.18 },
        uRipple: { value: 0.05 },     // wave normal perturbation strength
      },
      vertexShader: `
        varying vec2 vUv; varying vec3 vN; varying vec3 vW;
        void main(){
          vUv = uv;
          vN = normalize(mat3(modelMatrix) * normal);
          vW = (modelMatrix * vec4(position, 1.0)).xyz;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: `
        uniform sampler2D uElev; uniform float uSea;
        uniform vec3 uShallow; uniform vec3 uDeep; uniform vec3 uSun;
        uniform float uDensity; uniform float uNightLift; uniform float uRipple;
        varying vec2 vUv; varying vec3 vN; varying vec3 vW;

        // Static swell. Four interfering sine trains read as ocean chop far
        // more cheaply than a noise texture, and since they only perturb the
        // normal they cost nothing but a few sines. They do not need to move:
        // the point is to break the specular into glitter so the surface stops
        // looking like polished glass.
        //
        // The direction vectors are deliberately non-harmonic. Trains sharing
        // simple ratios interfere into a visible plaid lattice, and near one
        // cycle per pixel that lattice aliases into a hard square grid right
        // where the sun glint is brightest.
        float swell(vec2 p){
          return sin(p.x * 1.00 + p.y * 0.37)
               + sin(p.x * -0.51 + p.y * 1.13) * 0.78
               + sin(p.x * 1.61 - p.y * 0.87) * 0.54
               + sin(p.x * 0.29 + p.y * 1.87) * 0.37;
        }

        void main(){
          float h = texture2D(uElev, vUv).r;
          float depth = uSea - h;
          // Anything at or above sea level is land - drop the fragment so the
          // shell is genuinely only where there is water.
          if (depth <= 0.0008) discard;

          float d = clamp(depth / max(uSea, 0.001), 0.0, 1.0);

          // Two separate exponentials: one for how much light gets absorbed
          // (opacity) and a faster one for colour, since red is extinguished
          // long before blue. That gradient from turquoise shallows to near
          // black deeps is what sells the depth.
          float alpha = 1.0 - exp(-d * uDensity);
          vec3 col = mix(uShallow, uDeep, 1.0 - exp(-d * 4.5));

          vec3 N = normalize(vN);

          // Ripples. Equirectangular UVs bunch up hard toward the poles, so
          // the horizontal frequency is scaled by cos(latitude) to keep the
          // wave cells roughly square instead of smearing into streaks.
          float latScale = max(sin(vUv.y * 3.14159265), 0.08);
          // ~170 cycles around the equator. The first attempt used 620, which
          // is about one cycle per screen pixel on a globe this size and
          // aliased badly.
          vec2 wp = vec2(vUv.x * 170.0 * latScale, vUv.y * 85.0);
          float h0 = swell(wp);
          float dxw = swell(wp + vec2(0.5, 0.0)) - h0;
          float dyw = swell(wp + vec2(0.0, 0.5)) - h0;
          // Rough tangent frame for a UV sphere - good enough to push a normal
          // around, and avoids needing real tangent attributes.
          vec3 T = normalize(cross(vec3(0.0, 1.0, 0.0), N));
          vec3 B = cross(N, T);
          // Chop is strongest in the shallows where the seabed shoals.
          float chop = uRipple * mix(1.35, 0.75, d);
          N = normalize(N + (T * dxw + B * dyw) * chop);

          vec3 L = normalize(uSun);
          vec3 Vd = normalize(cameraPosition - vW);
          float diff = clamp(dot(N, L), 0.0, 1.0);

          // Tight specular for the sun glint, plus Fresnel so the water turns
          // mirror-like toward the limb the way a real ocean does.
          // Broad rather than mirror-tight. A very high exponent concentrates
          // the highlight into a few pixels, which is exactly where a rippled
          // normal aliases worst - the glint turned into a hard grid.
          vec3 H = normalize(L + Vd);
          float spec = pow(clamp(dot(N, H), 0.0, 1.0), 90.0);
          float fres = pow(1.0 - clamp(dot(N, Vd), 0.0, 1.0), 4.0);

          vec3 lit = col * (uNightLift * 0.6 + diff * 1.05)
                   + vec3(1.0, 0.96, 0.88) * spec * 1.5 * diff
                   + uShallow * fres * 0.28 * diff;

          gl_FragColor = vec4(lit, clamp(alpha + fres * 0.30, 0.0, 1.0));
        }`,
    });
    // Fractionally above sea level to avoid z-fighting with terrain that sits
    // exactly at the cut.
    V.water = new THREE.Mesh(new THREE.SphereGeometry(1.0012, 192, 96), V.waterMat);
    V.water.renderOrder = 1;
    V.root.add(V.water);

    // Clouds get a shader rather than a standard material so the hurricane can
    // be drawn live in the fragment stage. Baking a storm into the texture
    // would freeze it: a hurricane that does not turn is just a smudge.
    V.cloudMat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false,
      uniforms: {
        uMap: { value: null },
        uTint: { value: new THREE.Color(0xffffff) },
        uSun: { value: new THREE.Vector3(1, 0, 0) },
        uNightLift: { value: 0.18 },
        uHur: { value: 0.0 },                                  // 0..1 presence
        uHurCentre: { value: new THREE.Vector2(0.5, 0.5) },     // in UV
        uHurSpin: { value: 0.0 },
      },
      vertexShader: `
        varying vec2 vUv; varying vec3 vN;
        void main(){
          vUv = uv;
          vN = normalize(mat3(modelMatrix) * normal);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: `
        uniform sampler2D uMap; uniform vec3 uTint; uniform vec3 uSun;
        uniform float uNightLift; uniform float uHur;
        uniform vec2 uHurCentre; uniform float uHurSpin;
        varying vec2 vUv; varying vec3 vN;

        void main(){
          float a = texture2D(uMap, vUv).a;

          if (uHur > 0.001) {
            // Work in a locally square frame: equirectangular UVs are stretched
            // 2:1 and squeezed by latitude, so a circle in raw UV space comes
            // out as a smeared ellipse.
            float cosLat = max(sin(vUv.y * 3.14159265), 0.15);
            vec2 d = vec2((vUv.x - uHurCentre.x) * 2.0 * cosLat, vUv.y - uHurCentre.y);
            float r = length(d);
            float ang = atan(d.y, d.x);

            float reach = 0.20;
            if (r < reach) {
              // Logarithmic arms: the twist grows with radius, which is what
              // makes a spiral read as rotating rather than as a pinwheel.
              float arms = 2.0;
              float spiral = cos(ang * arms - log(max(r, 0.004)) * 7.0 + uHurSpin);
              float band = smoothstep(0.15, 0.95, spiral);
              float fade = 1.0 - smoothstep(reach * 0.35, reach, r);
              float storm = band * fade;
              // Clear eye at the centre.
              storm *= smoothstep(0.012, 0.045, r);
              a = clamp(a + storm * uHur, 0.0, 1.0);
            }
          }

          if (a < 0.004) discard;
          float diff = clamp(dot(normalize(vN), normalize(uSun)), 0.0, 1.0);
          vec3 lit = uTint * (uNightLift * 0.5 + diff * 1.05);
          gl_FragColor = vec4(lit, a);
        }`,
    });
    V.clouds = new THREE.Mesh(new THREE.SphereGeometry(1.018, 96, 48), V.cloudMat);
    V.clouds.renderOrder = 2;
    V.root.add(V.clouds);

    // Atmosphere: back-side shell, additive, rim-weighted. Ported from the
    // Godot atmosphere shader - inner tight glow plus a wider soft halo, with
    // the day/night terminator tinting warm where the sun grazes the limb.
    V.atmoMat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, side: THREE.BackSide, blending: THREE.AdditiveBlending,
      uniforms: {
        uInner: { value: new THREE.Color(0x8cc7ff) },
        uOuter: { value: new THREE.Color(0x4f9eff) },
        uSun:   { value: new THREE.Vector3(1, 0, 0) },
        uStrength: { value: 1.0 },
      },
      vertexShader: `
        varying vec3 vN; varying vec3 vW;
        void main(){
          vN = normalize(normalMatrix * normal);
          vW = normalize(mat3(modelMatrix) * normal);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0);
        }`,
      fragmentShader: `
        uniform vec3 uInner; uniform vec3 uOuter; uniform vec3 uSun; uniform float uStrength;
        varying vec3 vN; varying vec3 vW;
        void main(){
          float rim = 1.0 - abs(vN.z);
          float tight = pow(rim, 5.0);
          float halo  = pow(rim, 2.0);
          float lit = clamp(dot(normalize(vW), normalize(uSun)) * 0.5 + 0.5, 0.0, 1.0);
          // Twilight: brightest right at the terminator, like real scattering.
          float twilight = pow(1.0 - abs(lit - 0.5) * 2.0, 2.0);
          // Air only glows where sunlight reaches it, so the shell has to fall
          // away sharply across the terminator - a constant floor here leaves a
          // lit ring hanging around the night limb like a halo.
          float dayFalloff = smoothstep(0.02, 0.55, lit);
          vec3 col = mix(uOuter, uInner, tight) * (0.06 + lit * 0.95) + uInner * twilight * 0.4;
          float a = (tight * 0.9 + halo * 0.32) * uStrength * (0.04 + dayFalloff * 0.96);
          gl_FragColor = vec4(col, clamp(a, 0.0, 1.0));
        }`,
    });
    V.atmo = new THREE.Mesh(new THREE.SphereGeometry(1.075, 96, 48), V.atmoMat);
    V.root.add(V.atmo);

    // Rings get their own shader for two reasons: RingGeometry's default UVs
    // do not map cleanly to a radial band texture, and the planet needs to cast
    // a real shadow across them. Unlit rings glowing at full brightness where
    // they cross the night side is the single biggest tell that a ringed planet
    // is fake.
    V.ringMat = new THREE.ShaderMaterial({
      transparent: true, side: THREE.DoubleSide, depthWrite: false,
      uniforms: {
        uMap: { value: null },
        uSun: { value: new THREE.Vector3(1, 0, 0) },
        uInner: { value: RING_INNER },
        uOuter: { value: RING_OUTER },
        uShadow: { value: 0.14 },   // how dark the eclipsed arc goes
      },
      vertexShader: `
        varying vec3 vWorld;
        void main(){
          vWorld = (modelMatrix * vec4(position, 1.0)).xyz;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: `
        uniform sampler2D uMap; uniform vec3 uSun;
        uniform float uInner; uniform float uOuter; uniform float uShadow;
        varying vec3 vWorld;
        void main(){
          // Radial coordinate straight from world position - reliable
          // regardless of how the geometry happens to lay out its UVs.
          float r = length(vWorld);
          float t = clamp((r - uInner) / (uOuter - uInner), 0.0, 1.0);
          vec4 c = texture2D(uMap, vec2(t, 0.5));

          // Planet shadow: the ring point is eclipsed when it sits behind the
          // planet along the sun axis and within the planet's radius of it.
          vec3 L = normalize(uSun);
          float along = dot(vWorld, L);
          float perp = length(vWorld - along * L);
          float shadow = 1.0;
          if (along < 0.0) {
            // Soft edge so the terminator on the rings is not a hard cut.
            shadow = mix(uShadow, 1.0, smoothstep(0.98, 1.35, perp));
          }
          gl_FragColor = vec4(c.rgb * shadow, c.a);
        }`,
    });
    V.rings = new THREE.Mesh(new THREE.RingGeometry(RING_INNER, RING_OUTER, 192), V.ringMat);
    V.rings.rotation.x = Math.PI / 2;
    V.rings.visible = false;
    V.root.add(V.rings);

    V.scene.add(makeStarfield());
    applySky();
    wireOrbit(canvas);
    resize();
    window.addEventListener("resize", resize);
    requestAnimationFrame(tick);
  }

  // Terrain self-shadowing.
  //
  // Shadow mapping is the obvious tool and the wrong one here: the terrain
  // only exists as vertex displacement applied in the shader, so a depth pass
  // would cast shadows from a smooth undisplaced sphere - which is just the
  // terminator again. Instead the height map is ray-marched toward the sun in
  // the fragment shader. That is fully dynamic (the sun slider moves shadows
  // immediately, no rebake) and works at whatever resolution the map has.
  function installTerrainShadows(mat) {
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uElevMap = { value: null };
      shader.uniforms.uSunObj = { value: new THREE.Vector3(1, 0, 0) };
      shader.uniforms.uDisp = { value: 0.092 };
      shader.uniforms.uShadowAmt = { value: 0.85 };
      mat.userData.shader = shader;

      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>
          varying vec2 vTUv; varying vec3 vTNrm;`)
        .replace('#include <begin_vertex>', `#include <begin_vertex>
          vTUv = uv; vTNrm = normalize(normal);`);

      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>
          uniform sampler2D uElevMap; uniform vec3 uSunObj;
          uniform float uDisp; uniform float uShadowAmt;
          varying vec2 vTUv; varying vec3 vTNrm;

          float terrainShadow(){
            vec3 N = normalize(vTNrm);
            vec3 L = normalize(uSunObj);

            // Local tangent frame on the sphere. Near the poles the usual up
            // vector is parallel to the normal, so swap it out there.
            vec3 up = abs(N.y) > 0.99 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 1.0, 0.0);
            vec3 east = normalize(cross(up, N));
            vec3 north = cross(N, east);

            vec2 dir2 = vec2(dot(L, east), dot(L, north));
            float horiz = length(dir2);
            float lz = dot(L, N);
            // Sun below the local horizon is already night; nothing to add.
            if (lz <= 0.0 || horiz < 1e-4) return 1.0;

            vec2 stepDir = dir2 / horiz;
            float slope = lz / horiz;              // rise per unit horizontal
            float h0 = texture2D(uElevMap, vTUv).r;

            // Equirectangular longitude compresses toward the poles, so a step
            // in u covers less ground there and has to be scaled up.
            float cosLat = max(sin(vTUv.y * 3.14159265), 0.12);

            float occ = 0.0;
            const int STEPS = 14;
            float reach = 0.030;                   // how far to look, in v units
            for (int i = 1; i <= STEPS; i++) {
              float t = float(i) / float(STEPS);
              vec2 duv = stepDir * (reach * t);
              duv.x /= cosLat;
              vec2 suv = vec2(fract(vTUv.x + duv.x), clamp(vTUv.y + duv.y, 0.0, 1.0));

              float hs = texture2D(uElevMap, suv).r;
              // Arc length travelled, with the sphere at unit radius.
              float dist = reach * t * 3.14159265;
              // Bias grows with distance to stop the surface shadowing itself
              // from its own slope quantisation.
              float rayH = h0 * uDisp + dist * slope + 0.0006 + t * 0.0016;
              occ = max(occ, (hs * uDisp - rayH) / (uDisp * 0.22));
            }
            // Soft edge rather than a hard binary test, which would alias badly
            // along every ridge line.
            return 1.0 - clamp(occ, 0.0, 1.0) * uShadowAmt;
          }`)
        // Scale only the direct sun contribution: ambient still fills the
        // shadow, exactly as skylight does in life.
        .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
          float _ts = terrainShadow();
          reflectedLight.directDiffuse *= _ts;
          reflectedLight.directSpecular *= _ts;`);
    };
    mat.needsUpdate = true;
  }

  // Sun inclination, rolling pole to pole rather than sweeping around the
  // equator: 0 deg lights from directly over the north pole, 90 deg from the
  // front, 180 deg from the south pole, 270 deg from behind for a backlit
  // crescent. Sweeping the vertical axis moves the terminator across the
  // latitudes you actually care about when judging ice caps and biome bands.
  function setSunAngle(deg) {
    const a = (deg * Math.PI) / 180;
    V.sun.position.set(0.6, Math.cos(a) * 5, Math.sin(a) * 5);
  }

  // Axial tilt is a property of the planet, not the light: the globe leans on
  // its rotation axis and the sun stays put. Tilting the light instead would
  // swing the terminator but leave the poles pointing the wrong way, so the
  // ice caps would not lean with the seasons the way they should.
  function applyTilt() {
    const t = (S.preset ? S.preset.axial_tilt_deg : 23) * Math.PI / 180;
    V.root.rotation.z = t;
  }

  // ---------------------------------------------------------------
  // Moons
  // ---------------------------------------------------------------
  // The app is named for a model of a system, and the presets have carried a
  // moon count from the start - it just was not being rendered. Each moon is
  // a small cratered body on its own inclined orbit, lit by the same sun.

  // Small dedicated texture rather than running the full planet generator at
  // low resolution: a moon only needs craters and albedo mottle, and this is
  // ~10ms against a few hundred for a real bake.
  function makeMoonTexture(seed, tint) {
    const w = 256, h = 128;
    const col = new Uint8ClampedArray(w * h * 4);
    const bump = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      const lat = (0.5 - y / h) * Math.PI;
      const cl = Math.cos(lat), sl = Math.sin(lat);
      for (let x = 0; x < w; x++) {
        const lon = (x / w) * Math.PI * 2 - Math.PI;
        const px = cl * Math.cos(lon), py = sl, pz = cl * Math.sin(lon);

        let v = 0.55 + fbm3(px * 2.4, py * 2.4, pz * 2.4, seed + 61, 4) * 0.42;
        // Maria: broad dark basaltic plains, the thing that actually makes a
        // moon read as a moon rather than a grey ball.
        const maria = smoothstep(0.52, 0.72, fbm3(px * 1.5 + 9, py * 1.5 + 9, pz * 1.5 + 9, seed + 63, 3));
        v *= 1 - maria * 0.42;

        let dent = 0;
        for (const [sc, wt, sd] of [[4.5, 1.0, 70], [11, 0.5, 74], [26, 0.25, 78]]) {
          const c = NS.noise.worleyCell3(px * sc, py * sc, pz * sc, seed + sd);
          if (c.id < 0.4) continue;
          const rad = 0.2 + Math.pow(c.id, 2.0) * 0.32;
          const bowl = 1 - smoothstep(0, rad, c.f1);
          const rim = smoothstep(rad * 0.78, rad, c.f1) * (1 - smoothstep(rad, rad * 1.45, c.f1));
          dent += (rim * 0.6 - bowl * 0.8) * wt;
        }
        v = clamp01(v + dent * 0.22);

        const i = y * w + x, o = i * 4;
        col[o] = v * 255 * tint[0];
        col[o + 1] = v * 255 * tint[1];
        col[o + 2] = v * 255 * tint[2];
        col[o + 3] = 255;
        bump[i] = v;
      }
    }
    return {
      map: texFromRGBA(col, w, h, true),
      normal: texFromRGBA(heightToNormalJS(bump, w, h, 4.0), w, h, false),
    };
  }

  // Same central-difference height->normal as the planet generator, kept here
  // so moon textures do not have to round-trip through it.
  function heightToNormalJS(height, w, h, strength) {
    const out = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      const yn = y > 0 ? y - 1 : y, yp = y < h - 1 ? y + 1 : y;
      for (let x = 0; x < w; x++) {
        const xn = (x - 1 + w) % w, xp = (x + 1) % w;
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

  function buildMoons() {
    for (const m of V.moons || []) {
      V.moonFrame.remove(m.pivot);
      m.mesh.geometry.dispose();
      if (m.mesh.material.map) m.mesh.material.map.dispose();
      if (m.mesh.material.normalMap) m.mesh.material.normalMap.dispose();
      m.mesh.material.dispose();
    }
    V.moons = [];

    const n = Math.max(0, Math.min(6, Math.round(S.preset.moons_count || 0)));
    const isGas = NS.GAS_FAMILIES.has(S.preset.base_key);
    // Regular moons form from the same disc the rings did and are herded by
    // the same equatorial bulge, so they orbit outside the ring system rather
    // than through it.
    const inner = S.rings !== "none" ? RING_OUTER + 0.45 : 2.1;

    for (let i = 0; i < n; i++) {
      const seed = S.seed + i * 7919;
      const rnd = (k) => {
        const v = Math.sin((seed + k * 37.7) * 12.9898) * 43758.5453;
        return v - Math.floor(v);
      };
      // A moon is tiny next to a gas giant and merely small next to a rocky
      // world. Ganymede - the largest moon there is - spans under 4% of
      // Jupiter's radius, while our own Moon is 27% of Earth's. Drawing both
      // at one size throws away the only cue in the picture for how big the
      // thing in the middle actually is.
      const size = isGas
        ? 0.016 + rnd(1) * 0.026
        : 0.048 + rnd(1) * 0.115;
      const tint = [0.86 + rnd(5) * 0.14, 0.84 + rnd(6) * 0.14, 0.80 + rnd(7) * 0.18];
      const tex = makeMoonTexture(seed, tint);

      const mesh = new THREE.Mesh(
        new THREE.SphereGeometry(size, 40, 24),
        new THREE.MeshStandardMaterial({
          map: tex.map, normalMap: tex.normal, roughness: 0.95, metalness: 0.0,
          normalScale: new THREE.Vector2(1.2, 1.2),
        })
      );

      // A pivot per moon, inside the shared orbital frame. The inclination
      // left here is deliberately tiny - a couple of degrees, the scatter real
      // regular moons have. The old value was a random 20 degrees apiece,
      // which put every moon on its own arbitrary plane.
      const pivot = new THREE.Group();
      pivot.rotation.z = (rnd(2) - 0.5) * 0.07;   // inclination
      pivot.rotation.y = rnd(3) * Math.PI * 2;    // ascending node
      pivot.add(mesh);
      V.moonFrame.add(pivot);

      V.moons.push({
        pivot, mesh,
        // Gas giants are bigger, so their moon systems are spread wider.
        dist: inner + i * (isGas ? 1.05 : 0.85) + rnd(4) * 0.4,
        // Outer moons orbit slower, which is the one bit of Kepler worth
        // keeping - equal speeds look obviously wrong.
        speed: (0.22 + rnd(8) * 0.12) / Math.pow(1 + i * 0.4, 1.5),
        phase: rnd(9) * Math.PI * 2,
        spin: 0.05 + rnd(10) * 0.08,
      });
    }
  }

  // ---------------------------------------------------------------
  // Robinson projection
  // ---------------------------------------------------------------
  // Snyder's tabulated Robinson projection, sampled every 5 degrees of
  // latitude. It has no closed form - the table *is* the projection - so
  // forward mapping interpolates it and the inverse searches it.
  //   AA = length of the parallel, BB = distance from the equator.
  const ROB_AA = [1.0000, 0.9986, 0.9954, 0.9900, 0.9822, 0.9730, 0.9600,
                  0.9427, 0.9216, 0.8962, 0.8679, 0.8350, 0.7986, 0.7597,
                  0.7186, 0.6732, 0.6213, 0.5722, 0.5322];
  const ROB_BB = [0.0000, 0.0620, 0.1240, 0.1860, 0.2480, 0.3100, 0.3720,
                  0.4340, 0.4958, 0.5571, 0.6176, 0.6769, 0.7346, 0.7903,
                  0.8435, 0.8936, 0.9394, 0.9761, 1.0000];

  function robLookup(table, latDeg) {
    const a = Math.min(Math.abs(latDeg), 90);
    const i = Math.min(Math.floor(a / 5), 17);
    const t = (a - i * 5) / 5;
    return table[i] + (table[i + 1] - table[i]) * t;
  }

  // Inverse: find the latitude whose BB matches this vertical position.
  // Monotonic, so a table walk plus a linear step is exact enough at pixel
  // scale and far cheaper than iterating the forward map.
  function robLatFromY(yNorm) {
    const a = Math.min(Math.abs(yNorm), 1);
    for (let i = 0; i < 18; i++) {
      if (a <= ROB_BB[i + 1]) {
        const span = ROB_BB[i + 1] - ROB_BB[i];
        const t = span > 1e-9 ? (a - ROB_BB[i]) / span : 0;
        return (i * 5 + t * 5) * Math.sign(yNorm);
      }
    }
    return 90 * Math.sign(yNorm);
  }

  // ---------------------------------------------------------------
  // Flat map
  // ---------------------------------------------------------------
  // Zoom and pan are a plain scale-and-translate laid over the projection -
  // the Robinson maths itself does not depend on either - so the view at one
  // zoom is exactly the view at another, scaled about the centre. That lets
  // the expensive part (a per-pixel reprojection, ~8ms at this window size and
  // worse on a large one) happen once into an offscreen copy that is then
  // simply blitted while the view is moving. The reprojection is redone as
  // soon as the view settles, so what you end up looking at is pixel-exact.

  const MAP_ZOOM_MIN = 0.55, MAP_ZOOM_MAX = 40;
  // How far beyond the viewport the offscreen copy reaches, so a drag has
  // somewhere to go before it runs off the edge of what was rendered.
  const MAP_MARGIN = 0.3;

  const mapBaseScale = (W, H) =>
    Math.min((W / 2) / (0.8487 * Math.PI), (H / 2) / 1.3523) * 0.97;

  // Degrees -> canvas pixels.
  function mapForward(latDeg, lonDeg, W, H, zoom, panX, panY) {
    const scale = mapBaseScale(W, H) * zoom;
    const aa = robLookup(ROB_AA, latDeg);
    const bb = robLookup(ROB_BB, latDeg) * (latDeg < 0 ? -1 : 1);
    return {
      x: W / 2 + panX + (lonDeg / 180) * 0.8487 * aa * Math.PI * scale,
      y: H / 2 + panY - bb * 1.3523 * scale,
    };
  }

  // Canvas pixels -> degrees, or null outside the oval.
  function mapInverse(px, py, W, H, zoom, panX, panY) {
    const scale = mapBaseScale(W, H) * zoom;
    const yWorld = (H / 2 + panY - py) / (scale * 1.3523);
    if (Math.abs(yWorld) > 1) return null;
    const latDeg = robLatFromY(yWorld);
    const rowHalf = 0.8487 * robLookup(ROB_AA, latDeg) * Math.PI * scale;
    const xWorld = px - W / 2 - panX;
    if (Math.abs(xWorld) > rowHalf) return null;
    return { latDeg, lonDeg: (xWorld / rowHalf) * 180 };
  }

  // The per-pixel reprojection. Sizes the loop to the target canvas but does
  // the projection maths in viewport coordinates, offset by (ox, oy) - which
  // is how the offscreen copy covers more ground than the viewport does.
  function paintProjection(canvas, W, H, zoom, panX, panY, ox, oy) {
    const src = S.lastMaps;
    if (!src) return false;
    const BW = canvas.width, BH = canvas.height;
    const ctx = canvas.getContext("2d");
    const out = ctx.createImageData(BW, BH);

    // Territory is blended in here rather than drawn over the top, so it
    // lives under the water compositing and scales with the map like the
    // terrain does.
    const terr = factions().length ? terrMask() : null;
    const terrRGB = [];
    if (terr) {
      const fl = factions();
      for (let i = 0; i < fl.length; i++) {
        terrRGB[i + 1] = fromRGBHex(fl[i].color).map((v) => v * 255);
      }
    }

    const halfW = W / 2, halfH = H / 2;
    // Robinson: x = 0.8487·R·AA·λ and y = 1.3523·R·BB, with λ in radians. The
    // horizontal extent therefore carries a factor of π that the vertical one
    // does not.
    const scale = mapBaseScale(W, H) * zoom;

    for (let py = 0; py < BH; py++) {
      const vy = py - oy;
      const yWorld = (halfH + panY - vy) / (scale * 1.3523);
      if (Math.abs(yWorld) > 1) continue;
      const lat = robLatFromY(yWorld);
      const rowHalf = 0.8487 * robLookup(ROB_AA, lat) * Math.PI * scale;

      // Bilinear rather than nearest. The bake is 1024 across by default and
      // the map zooms to 40x, so nearest sampling turns every coastline into
      // staircases; interpolating costs four texel reads and keeps the map
      // legible right in.
      const fy = (0.5 - lat / 180) * src.height - 0.5;
      const y0 = Math.floor(fy), ty = fy - y0;
      const ya = Math.max(0, Math.min(src.height - 1, y0));
      const yb = Math.max(0, Math.min(src.height - 1, y0 + 1));
      const ra = ya * src.width, rb = yb * src.width;

      for (let px = 0; px < BW; px++) {
        const xWorld = px - ox - halfW - panX;
        if (Math.abs(xWorld) > rowHalf) continue;      // outside the oval
        const lon = (xWorld / rowHalf) * 180;

        const fx = (lon + 180) / 360 * src.width - 0.5;
        const x0 = Math.floor(fx), tx = fx - x0;
        // Longitude wraps; latitude clamps at the poles.
        const xa = ((x0 % src.width) + src.width) % src.width;
        const xb = (xa + 1) % src.width;
        const oaa = (ra + xa) * 4, oab = (ra + xb) * 4;
        const oba = (rb + xa) * 4, obb = (rb + xb) * 4;
        const w00 = (1 - tx) * (1 - ty), w10 = tx * (1 - ty);
        const w01 = (1 - tx) * ty, w11 = tx * ty;
        const o = (py * BW + px) * 4;

        let r = src.color[oaa] * w00 + src.color[oab] * w10 +
                src.color[oba] * w01 + src.color[obb] * w11;
        let g = src.color[oaa + 1] * w00 + src.color[oab + 1] * w10 +
                src.color[oba + 1] * w01 + src.color[obb + 1] * w11;
        let b = src.color[oaa + 2] * w00 + src.color[oab + 2] * w10 +
                src.color[oba + 2] * w01 + src.color[obb + 2] * w11;

        // The surface texture holds the seabed, because in the 3D view water
        // is a separate translucent shell. The flat map has no such shell, so
        // the sea has to be composited here or every ocean renders as bare
        // grey rock. Same Beer-Lambert falloff the water shader uses.
        const h01 = (src.elevation[oaa] * w00 + src.elevation[oab] * w10 +
                     src.elevation[oba] * w01 + src.elevation[obb] * w11) / 255;
        if (h01 < src.oceanCut) {
          const d = clamp01((src.oceanCut - h01) / Math.max(0.001, src.oceanCut));
          const alpha = 1 - Math.exp(-d * src.density);
          const tint = 1 - Math.exp(-d * 4.5);
          const wr = src.shallow[0] + (src.deep[0] - src.shallow[0]) * tint;
          const wg = src.shallow[1] + (src.deep[1] - src.shallow[1]) * tint;
          const wb = src.shallow[2] + (src.deep[2] - src.shallow[2]) * tint;
          r = r * (1 - alpha) + wr * 255 * alpha;
          g = g * (1 - alpha) + wg * 255 * alpha;
          b = b * (1 - alpha) + wb * 255 * alpha;
        }

        if (terr) {
          const ty = Math.min(TERR_H - 1, ((90 - lat) / 180 * TERR_H) | 0);
          const tx = (((((lon + 180) / 360 * TERR_W) | 0) % TERR_W) + TERR_W) % TERR_W;
          const c = terrRGB[terr[ty * TERR_W + tx]];
          if (c) {
            r = r * 0.72 + c[0] * 0.28;
            g = g * 0.72 + c[1] * 0.28;
            b = b * 0.72 + c[2] * 0.28;
          }
        }

        out.data[o] = r;
        out.data[o + 1] = g;
        out.data[o + 2] = b;
        out.data[o + 3] = 255;
      }
    }
    ctx.clearRect(0, 0, BW, BH);
    ctx.putImageData(out, 0, 0);
    return true;
  }

  // Re-render the offscreen copy at the current view.
  function renderMapBase() {
    const mc = $("mapView");
    const W = mc.width, H = mc.height;
    if (!W || !H || !S.lastMaps) return false;
    const mx = Math.round(W * MAP_MARGIN), my = Math.round(H * MAP_MARGIN);
    let base = S.mapBase && S.mapBase.canvas;
    if (!base) base = document.createElement("canvas");
    if (base.width !== W + mx * 2 || base.height !== H + my * 2) {
      base.width = W + mx * 2;
      base.height = H + my * 2;
    }
    if (!paintProjection(base, W, H, S.mapZoom, S.mapPanX, S.mapPanY, mx, my)) return false;
    S.mapBase = { canvas: base, zoom: S.mapZoom, panX: S.mapPanX, panY: S.mapPanY,
                  W, H, mx, my };
    return true;
  }

  // Where the offscreen copy lands on screen at the current view, and whether
  // it still covers the whole viewport.
  function mapBlitTransform(W, H) {
    const b = S.mapBase;
    if (!b || b.W !== W || b.H !== H) return null;
    const k = S.mapZoom / b.zoom;
    const tx = W / 2 + S.mapPanX - k * (b.mx + W / 2 + b.panX);
    const ty = H / 2 + S.mapPanY - k * (b.my + H / 2 + b.panY);
    const covers = tx <= 0.5 && ty <= 0.5 &&
                   tx + k * b.canvas.width >= W - 0.5 &&
                   ty + k * b.canvas.height >= H - 0.5;
    return { k, tx, ty, covers };
  }

  function paintMap() {
    const mc = $("mapView");
    const W = mc.width, H = mc.height;
    if (!W || !H) return false;
    const ctx = mc.getContext("2d");

    let t = mapBlitTransform(W, H);
    // Re-render rather than show a blank edge: either nothing has been drawn
    // yet, the view has moved past what was covered, or it has been zoomed so
    // far that blitting would be visibly soft.
    if (!t || !t.covers || t.k > 2.5 || t.k < 0.4) {
      if (!renderMapBase()) return false;
      t = mapBlitTransform(W, H);
      if (!t) return false;
    }

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.setTransform(t.k, 0, 0, t.k, t.tx, t.ty);
    ctx.drawImage(S.mapBase.canvas, 0, 0);
    ctx.setTransform(1, 0, 0, 1, 0, 0);

    drawTerritoryBorders(ctx, W, H, S.mapZoom, S.mapPanX, S.mapPanY,
                         Math.max(0.8, Math.min(2.4, H / 680)));
    drawStrokePreview(ctx, W, H);
    drawBrushRing(ctx, W, H);
    drawMarkers(ctx, W, H, S.mapZoom, S.mapPanX, S.mapPanY);
    positionMarkerEditor();
    return true;
  }

  // Clamp the pan so the oval can always be found again. Without it a stray
  // drag can throw the whole map off the side of the viewport with nothing on
  // screen to say which way it went.
  function clampMapPan() {
    const mc = $("mapView");
    const W = mc.width || 1, H = mc.height || 1;
    const scale = mapBaseScale(W, H) * S.mapZoom;
    const ovalW = 0.8487 * Math.PI * scale, ovalH = 1.3523 * scale;
    const limX = ovalW + W * 0.35, limY = ovalH + H * 0.35;
    S.mapPanTX = Math.max(-limX, Math.min(limX, S.mapPanTX));
    S.mapPanTY = Math.max(-limY, Math.min(limY, S.mapPanTY));
  }

  // Zoom about a point, so whatever is under the cursor stays under it. Pan is
  // additive and zoom multiplicative in the projection, so the pan that holds
  // a world point fixed can be solved for directly.
  function mapZoomAt(px, py, factor) {
    const mc = $("mapView");
    const W = mc.width, H = mc.height;
    const z0 = S.mapZoomT;
    const z1 = Math.max(MAP_ZOOM_MIN, Math.min(MAP_ZOOM_MAX, z0 * factor));
    if (z1 === z0) return;
    // Offset of the anchor from the projection centre, at zoom 1.
    const ux = (px - W / 2 - S.mapPanTX) / z0;
    const uy = (py - H / 2 - S.mapPanTY) / z0;
    S.mapZoomT = z1;
    S.mapPanTX = px - W / 2 - ux * z1;
    S.mapPanTY = py - H / 2 - uy * z1;
    clampMapPan();
  }

  function mapReset() {
    S.mapZoomT = 1; S.mapPanTX = 0; S.mapPanTY = 0;
  }

  // Centre the view on a place.
  function mapCentreOn(latDeg, lonDeg, zoom) {
    const mc = $("mapView");
    const W = mc.width, H = mc.height;
    if (zoom) S.mapZoomT = Math.max(MAP_ZOOM_MIN, Math.min(MAP_ZOOM_MAX, zoom));
    const at = mapForward(latDeg, lonDeg, W, H, S.mapZoomT, 0, 0);
    S.mapPanTX = W / 2 - at.x;
    S.mapPanTY = H / 2 - at.y;
    clampMapPan();
  }

  // Eased toward the targets from the render loop, so keyboard nudges, wheel
  // steps and double-click zooms all glide rather than snap.
  function stepMap(dt) {
    const k = 1 - Math.pow(0.0016, dt);
    const before = [S.mapZoom, S.mapPanX, S.mapPanY];
    S.mapZoom += (S.mapZoomT - S.mapZoom) * k;
    S.mapPanX += (S.mapPanTX - S.mapPanX) * k;
    S.mapPanY += (S.mapPanTY - S.mapPanY) * k;
    if (Math.abs(S.mapZoomT - S.mapZoom) < 1e-4) S.mapZoom = S.mapZoomT;
    if (Math.abs(S.mapPanTX - S.mapPanX) < 0.05) S.mapPanX = S.mapPanTX;
    if (Math.abs(S.mapPanTY - S.mapPanY) < 0.05) S.mapPanY = S.mapPanTY;

    const moving = before[0] !== S.mapZoom || before[1] !== S.mapPanX || before[2] !== S.mapPanY;
    S.mapClock = (S.mapClock || 0) + dt;

    if (moving || S.mapDirty) {
      S.mapDirty = false;
      S.mapRest = 0;
      S.mapSettled = false;
      paintMap();
      updateMapBadge();
      return;
    }

    // Settled: put the sharp version back if the blit has been standing in.
    if (!S.mapSettled) {
      S.mapRest = (S.mapRest || 0) + dt;
      if (S.mapRest > 0.12) {
        const t = mapBlitTransform($("mapView").width, $("mapView").height);
        if (t && Math.abs(t.k - 1) > 0.004) renderMapBase();
        S.mapSettled = true;
        paintMap();
      }
      return;
    }

    // Nothing is moving, but a "you are here" marker breathes, so the map
    // keeps repainting for it. That is only a blit of the cached copy plus the
    // markers - the expensive reprojection is not touched.
    if (markerList().some((m) => m.kind === "here")) paintMap();
  }

  // The three views have three sets of controls, so the status bar says which
  // ones you are actually holding.
  function updateHint() {
    const el = document.querySelector(".status-hint");
    if (!el) return;
    el.textContent = S.systemView
      ? "drag / WASD orbit · scroll or +− zoom · click a world to open it · Y back"
      : S.mapView
        ? "drag / WASD pan · scroll or +− zoom · shift = fine · double-click to zoom in · V pan · P place · M globe"
        : "drag / WASD / arrows orbit · scroll or +− zoom · space pause · R new seed · ⌘Z undo · M map · Y system";
  }

  function updateMapBadge() {
    const el = $("dimLabel");
    if (!el || !S.mapView) return;
    el.textContent = `map ×${S.mapZoom.toFixed(S.mapZoom < 10 ? 1 : 0)}`;
  }


  // ---------------------------------------------------------------
  // Territory
  // ---------------------------------------------------------------
  // Who holds what, as a grid of owners laid over the same sphere the planet
  // is generated on - one byte per cell, 0 for unclaimed.
  //
  // A raster rather than polygons, because a border that matters follows a
  // coastline or a mountain range, and those already exist as a raster. It
  // also makes the two operations that are otherwise fiddly - claim this whole
  // island, push this border out by ten miles - into a flood fill and a
  // dilation, which are a few lines each.
  // 4096 x 2048 - one cell is 0.088 degrees, about ten kilometres on an
  // Earth-sized world, which is finer than the eye can pick out even at the
  // map's deepest zoom. Eight megabytes as a byte per cell, which is nothing
  // in memory; what it does cost is care in the loops below, since anything
  // that allocates per cell now allocates eight million times.
  const TERR_W = 4096, TERR_H = 2048;

  const terrLat = (y) => 90 - ((y + 0.5) / TERR_H) * 180;
  const terrLon = (x) => -180 + ((x + 0.5) / TERR_W) * 360;
  const terrCell = (latDeg, lonDeg) => {
    const y = Math.max(0, Math.min(TERR_H - 1, Math.floor((90 - latDeg) / 180 * TERR_H)));
    const x = ((Math.floor((lonDeg + 180) / 360 * TERR_W) % TERR_W) + TERR_W) % TERR_W;
    return y * TERR_W + x;
  };

  // Run-length encoded, because a territory map is overwhelmingly one value
  // repeated - storing it raw would put 130KB of mostly-zero into the world
  // for every planet that has one.
  function terrEncode(mask) {
    const parts = [];
    let run = mask[0], n = 1, y0 = TERR_H, y1 = -1;
    if (run) { y0 = 0; y1 = 0; }
    for (let i = 1; i < mask.length; i++) {
      const v = mask[i];
      if (v) {
        const y = (i / TERR_W) | 0;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
      if (v === run && n < 65535) { n++; continue; }
      parts.push(run + "x" + n);
      run = v; n = 1;
    }
    parts.push(run + "x" + n);
    return { text: parts.join(";"), y0, y1 };
  }

  function terrDecode(str) {
    const mask = new Uint8Array(TERR_W * TERR_H);
    if (!str) return mask;
    let i = 0;
    for (const part of str.split(";")) {
      const [v, n] = part.split("x");
      const val = +v | 0, count = +n | 0;
      if (!count) continue;
      if (val) mask.fill(val, i, Math.min(mask.length, i + count));
      i += count;
      if (i >= mask.length) break;
    }
    return mask;
  }

  // Decoded lazily and cached against the world it belongs to, so switching
  // planets cannot leave one world wearing another's borders.
  function terrMask() {
    const p = S.preset;
    if (!p) return null;
    if (S.terrOwner !== p || !S.terr) {
      S.terr = terrDecode(p.territory);
      S.terrOwner = p;
      S.terrEdges = null;
      S.terrBounds = undefined;
    }
    return S.terr;
  }

  const factions = () => (S.preset && S.preset.factions) || [];
  const factionAt = (idx) => factions()[idx - 1] || null;

  function addFaction() {
    if (!S.preset.factions) S.preset.factions = [];
    if (S.preset.factions.length >= 12) { toast("That is enough factions", "err"); return null; }
    const palette = ["#e05a6a", "#4f9dff", "#5fce9a", "#f2b544", "#b07cff",
                     "#ff8bc4", "#4fd6d6", "#c8a06a", "#8fd14f", "#ff7a45",
                     "#7f8cff", "#d1d5e8"];
    const f = {
      id: "f" + Date.now().toString(36) + Math.floor(Math.random() * 4096).toString(36),
      name: "Faction " + (S.preset.factions.length + 1),
      color: palette[S.preset.factions.length % palette.length],
    };
    S.preset.factions.push(f);
    S.terrFaction = S.preset.factions.length;   // 1-based, matches the mask
    return f;
  }

  // Removing a faction has to clear its claim too, and everything above it
  // shifts down a slot.
  function removeFaction(i) {
    const mask = terrMask();
    const gone = i + 1;
    for (let k = 0; k < mask.length; k++) {
      if (mask[k] === gone) mask[k] = 0;
      else if (mask[k] > gone) mask[k]--;
    }
    S.preset.factions.splice(i, 1);
    if (S.terrFaction > factions().length) S.terrFaction = factions().length;
    commitTerritory();
  }

  // Anything that changes the mask ends here: the encoded copy on the world,
  // the cached border segments, and the projected image all go stale together.
  function commitTerritory() {
    if (!S.preset) return;
    const mask = terrMask();
    // Encoding already walks every cell, so the band of rows that hold
    // anything is picked up on the way through rather than in a second pass.
    // Everything downstream - border extraction, grow, shrink - scans only
    // that band, which on a world where one power holds one continent is a
    // small fraction of the grid.
    const enc = terrEncode(mask);
    S.terrBounds = enc.y1 < 0 ? null
      : { y0: Math.max(0, enc.y0 - 2), y1: Math.min(TERR_H - 1, enc.y1 + 2) };
    S.preset.territory = enc.y1 < 0 ? "" : enc.text;
    S.terrEdges = null;
    S.mapBase = null;      // the tint is baked into the projection
    S.mapDirty = true;
  }

  function terrBand() {
    if (S.terrBounds === undefined) {
      const mask = terrMask();
      let y0 = TERR_H, y1 = -1;
      for (let y = 0; y < TERR_H; y++) {
        const row = y * TERR_W;
        for (let x = 0; x < TERR_W; x++) {
          if (mask[row + x]) { if (y < y0) y0 = y; y1 = y; break; }
        }
      }
      S.terrBounds = y1 < 0 ? null : { y0: Math.max(0, y0 - 2), y1: Math.min(TERR_H - 1, y1 + 2) };
    }
    return S.terrBounds;
  }

  // Is this cell land? Read from the bake, which is the only thing that knows
  // where the coast actually is.
  // Where the land is, at territory resolution, built once per bake. The
  // flood fill asks this about four times per cell it visits - a couple of
  // million calls for a continent - so doing the interpolation on every one of
  // them is the difference between a claim taking a second and taking no time
  // at all.
  function terrLandMask() {
    const src = S.lastMaps;
    if (!src) return null;
    if (S.terrLandFor === src && S.terrLand) return S.terrLand;
    const m = new Uint8Array(TERR_W * TERR_H);
    for (let y = 0; y < TERR_H; y++) {
      const row = y * TERR_W;
      for (let x = 0; x < TERR_W; x++) m[row + x] = terrSampleLand(x, y) ? 1 : 0;
    }
    S.terrLand = m;
    S.terrLandFor = src;
    return m;
  }

  const terrIsLand = (x, y) => {
    const m = terrLandMask();
    return m ? m[y * TERR_W + x] === 1 : false;
  };

  function terrSampleLand(x, y) {
    const src = S.lastMaps;
    if (!src) return false;
    // Interpolated rather than nearest: the territory grid is finer than the
    // bake it reads from, so a nearest sample would staircase every claimed
    // coast at the bake's resolution instead of the grid's.
    const fx = (x + 0.5) / TERR_W * src.width - 0.5;
    const fy = (y + 0.5) / TERR_H * src.height - 0.5;
    const x0 = Math.floor(fx), y0 = Math.floor(fy);
    const tx = fx - x0, ty = fy - y0;
    const xa = ((x0 % src.width) + src.width) % src.width;
    const xb = (xa + 1) % src.width;
    const ya = Math.max(0, Math.min(src.height - 1, y0));
    const yb = Math.max(0, Math.min(src.height - 1, y0 + 1));
    const e = src.elevation;
    const h = e[(ya * src.width + xa) * 4] * (1 - tx) * (1 - ty)
            + e[(ya * src.width + xb) * 4] * tx * (1 - ty)
            + e[(yb * src.width + xa) * 4] * (1 - tx) * ty
            + e[(yb * src.width + xb) * 4] * tx * ty;
    return h / 255 >= src.oceanCut;
  }


  // One click claims a whole island. The border it produces is the coastline,
  // exactly, which is the thing that would take a hundred clicks to trace.
  function terrClaimLandmass(latDeg, lonDeg, faction) {
    const mask = terrMask();
    const start = terrCell(latDeg, lonDeg);
    const sy = (start / TERR_W) | 0, sx = start - sy * TERR_W;
    if (!terrIsLand(sx, sy)) return false;
    const held = mask[start];
    if (held !== 0 && held !== faction) return -1;   // someone else's ground

    // An Int32Array stack with its own pointer, and neighbours computed
    // inline. A plain array of millions of entries, plus a fresh four-element
    // array per cell, is what turns a flood fill of a continent from
    // instant into a stall.
    const seen = new Uint8Array(mask.length);
    const stack = new Int32Array(mask.length);
    let sp = 0, n = 0;
    stack[sp++] = start;
    seen[start] = 1;

    const land = terrLandMask();
    if (!land) return false;
    // Stop at ground someone else already holds. A fill that ran straight
    // through a neighbour would erase them with one click, silently - which is
    // exactly what happened the first time this was tested with three powers
    // on one continent. Taking someone's land is now something you do
    // deliberately, with the brush.
    const push = (j) => {
      if (seen[j] || !land[j]) return;
      const own = mask[j];
      if (own !== 0 && own !== faction) return;
      seen[j] = 1;
      stack[sp++] = j;
    };

    while (sp > 0) {
      const i = stack[--sp];
      mask[i] = faction; n++;
      const y = (i / TERR_W) | 0, x = i - y * TERR_W;
      const xr = x + 1 < TERR_W ? x + 1 : 0;
      const xl = x > 0 ? x - 1 : TERR_W - 1;
      push(y * TERR_W + xr);
      push(y * TERR_W + xl);
      if (y > 0) push((y - 1) * TERR_W + x);
      if (y < TERR_H - 1) push((y + 1) * TERR_W + x);
    }
    commitTerritory();
    return n;
  }

  // Joins one stamp to the next. A mouse is polled far more slowly than it
  // moves, so painting only where the pointer was seen leaves a dotted line
  // across the map on any brisk stroke.
  function paintStrokeTo(latDeg, lonDeg, radiusDeg, faction) {
    const prev = S.terrLast;
    const stroke = (S.terrStroke = S.terrStroke || []);
    if (prev) {
      const gap = Math.max(0.02, radiusDeg * 0.45);
      const steps = Math.min(400, Math.ceil(arcDegrees(prev[0], prev[1], latDeg, lonDeg) / gap));
      let dlon = lonDeg - prev[1];
      if (dlon > 180) dlon -= 360;
      if (dlon < -180) dlon += 360;
      for (let i = 1; i < steps; i++) {
        const t = i / steps;
        // Straight interpolation: over a gap of about a brush width the
        // difference from a great circle is far below one cell.
        const la = prev[0] + (latDeg - prev[0]) * t;
        const lo = ((prev[1] + dlon * t + 540) % 360) - 180;
        terrPaint(la, lo, radiusDeg, faction);
        stroke.push([la, lo, radiusDeg]);
      }
    }
    terrPaint(latDeg, lonDeg, radiusDeg, faction);
    stroke.push([latDeg, lonDeg, radiusDeg]);
    S.terrLast = [latDeg, lonDeg];
  }

  // Free-hand painting, for splitting a continent between two powers.
  function terrPaint(latDeg, lonDeg, radiusDeg, faction) {
    const mask = terrMask();
    const cy = (90 - latDeg) / 180 * TERR_H;
    const rows = Math.ceil(radiusDeg / 180 * TERR_H) + 1;
    const y0 = Math.max(0, Math.floor(cy - rows)), y1 = Math.min(TERR_H - 1, Math.ceil(cy + rows));
    for (let y = y0; y <= y1; y++) {
      const lat = terrLat(y);
      // Longitude spans more ground per degree near the equator, so the brush
      // has to widen toward the poles to stay round on the sphere.
      const cosLat = Math.max(0.02, Math.cos(lat * Math.PI / 180));
      const halfCols = Math.ceil((radiusDeg / cosLat) / 360 * TERR_W) + 1;
      const cx = (lonDeg + 180) / 360 * TERR_W;
      for (let d = -halfCols; d <= halfCols; d++) {
        const x = ((Math.round(cx + d) % TERR_W) + TERR_W) % TERR_W;
        if (arcDegrees(latDeg, lonDeg, lat, terrLon(x)) <= radiusDeg) {
          mask[y * TERR_W + x] = faction;
        }
      }
    }
  }

  // Widen or narrow a faction's holdings by one cell all the way round. Grow
  // takes unclaimed ground only, so pushing a border out never silently eats a
  // neighbour; shrink gives ground back to no one.
  function terrExpand(faction, grow) {
    const mask = terrMask();
    const next = mask.slice();
    const band = terrBand();
    const yA = band ? Math.max(0, band.y0 - 2) : 0;
    const yB = band ? Math.min(TERR_H - 1, band.y1 + 2) : TERR_H - 1;
    for (let y = yA; y <= yB; y++) {
      const row = y * TERR_W;
      const up = y > 0 ? row - TERR_W : -1;
      const down = y < TERR_H - 1 ? row + TERR_W : -1;
      for (let x = 0; x < TERR_W; x++) {
        const i = row + x;
        const cur = mask[i];
        if (grow ? cur !== 0 : cur !== faction) continue;
        const xr = x + 1 < TERR_W ? x + 1 : 0;
        const xl = x > 0 ? x - 1 : TERR_W - 1;
        const a = mask[row + xr], b = mask[row + xl];
        // The poles are the edge of the world, not a neighbour, so a territory
        // touching one is not eroded from that side.
        const c = up >= 0 ? mask[up + x] : (grow ? -1 : faction);
        const d = down >= 0 ? mask[down + x] : (grow ? -1 : faction);
        if (grow) {
          if (a === faction || b === faction || c === faction || d === faction) {
            next[i] = faction;
          }
        } else if (a !== faction || b !== faction || c !== faction || d !== faction) {
          next[i] = 0;
        }
      }
    }
    S.terr = next;
    commitTerritory();
  }

  // Every edge between two different owners, in degrees. Built once per change
  // and then only projected each frame, which is what keeps the borders a
  // constant width on screen however far the map is zoomed.
  function terrEdges() {
    if (S.terrEdges) return S.terrEdges;
    const mask = terrMask();
    const segs = [];
    const band = terrBand();
    if (!mask || !band) return (S.terrEdges = segs);
    const { y0, y1 } = band;

    // Collinear edges are merged into single runs. Emitting one segment per
    // cell boundary would be roughly a hundred thousand of them for a
    // continent at this resolution, all re-projected every frame; merged, a
    // straight stretch of coast is one line however long it is.
    for (let x = 0; x < TERR_W; x++) {
      const xr = x + 1 < TERR_W ? x + 1 : 0;
      const lon = -180 + ((x + 1) / TERR_W) * 360;
      let owner = 0, startY = y0;
      for (let y = y0; y <= y1 + 1; y++) {
        let own = 0;
        if (y <= y1) {
          const a = mask[y * TERR_W + x], b = mask[y * TERR_W + xr];
          if (a !== b) own = a || b;
        }
        if (own !== owner) {
          if (owner) {
            segs.push([90 - (startY / TERR_H) * 180, lon,
                       90 - (y / TERR_H) * 180, lon, owner]);
          }
          owner = own; startY = y;
        }
      }
    }

    for (let y = y0; y < y1; y++) {
      const lat = 90 - ((y + 1) / TERR_H) * 180;
      const rowA = y * TERR_W, rowB = (y + 1) * TERR_W;
      let owner = 0, startX = 0;
      for (let x = 0; x <= TERR_W; x++) {
        let own = 0;
        if (x < TERR_W) {
          const a = mask[rowA + x], b = mask[rowB + x];
          if (a !== b) own = a || b;
        }
        if (own !== owner) {
          if (owner) {
            segs.push([lat, -180 + (startX / TERR_W) * 360,
                       lat, -180 + (x / TERR_W) * 360, owner]);
          }
          owner = own; startX = x;
        }
      }
    }
    return (S.terrEdges = segs);
  }

  // What the brush has laid down since the button went down. Only needed
  // until the stroke ends and the map is rebuilt properly.
  function drawStrokePreview(ctx, W, H) {
    const stroke = S.terrStroke;
    if (!stroke || !stroke.length) return;
    const f = S.terrErase ? null : factionAt(S.terrFaction);
    const perDeg = mapPxPerDegree(W, H);
    ctx.save();
    ctx.fillStyle = f ? f.color : "rgba(255,255,255,0.6)";
    ctx.globalAlpha = 0.45;
    for (const [lat, lon, rad] of stroke) {
      const at = mapForward(lat, lon, W, H, S.mapZoom, S.mapPanX, S.mapPanY);
      ctx.beginPath();
      ctx.arc(at.x, at.y, Math.max(1.5, rad * perDeg), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  // The brush, shown where the cursor is. Without it the size is a number in
  // a toolbar and you find out how big it was by painting with it.
  function drawBrushRing(ctx, W, H) {
    if (S.mapTool !== "claim" || !S.mapCursor || !factions().length) return;
    const f = S.terrErase ? null : factionAt(S.terrFaction);
    const r = Math.max(2, S.terrBrushPx);
    ctx.save();
    ctx.beginPath();
    ctx.arc(S.mapCursor.x, S.mapCursor.y, r, 0, Math.PI * 2);
    ctx.strokeStyle = "rgba(4,6,16,0.65)";
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.strokeStyle = S.terrErase ? "rgba(255,255,255,0.95)" : (f ? f.color : "#fff");
    ctx.lineWidth = 1.4;
    ctx.setLineDash(S.terrErase ? [5, 4] : []);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();
  }

  function drawTerritoryBorders(ctx, W, H, zoom, panX, panY, scale) {
    const segs = terrEdges();
    if (!segs.length) return;
    const byOwner = new Map();
    for (const s of segs) {
      if (!byOwner.has(s[4])) byOwner.set(s[4], []);
      byOwner.get(s[4]).push(s);
    }
    ctx.save();
    ctx.lineCap = "butt";
    ctx.lineJoin = "round";
    for (const [owner, list] of byOwner) {
      const f = factionAt(owner);
      if (!f) continue;
      // Projected once into a path that is then stroked twice - a dark
      // under-stroke so the border survives crossing snow, then the colour.
      // Building the path per stroke would double the projection work.
      const path = new Path2D();
      for (const s of list) {
        const a = mapForward(s[0], s[1], W, H, zoom, panX, panY);
        if (a.x < -40 || a.x > W + 40 || a.y < -40 || a.y > H + 40) {
          const b0 = mapForward(s[2], s[3], W, H, zoom, panX, panY);
          if (b0.x < -40 || b0.x > W + 40 || b0.y < -40 || b0.y > H + 40) continue;
          if (Math.abs(a.x - b0.x) > W * 0.5) continue;
          path.moveTo(a.x, a.y); path.lineTo(b0.x, b0.y);
          continue;
        }
        const b = mapForward(s[2], s[3], W, H, zoom, panX, panY);
        if (Math.abs(a.x - b.x) > W * 0.5) continue;   // across the seam
        path.moveTo(a.x, a.y); path.lineTo(b.x, b.y);
      }
      ctx.strokeStyle = "rgba(4,6,16,0.55)";
      ctx.lineWidth = 3.2 * scale;
      ctx.stroke(path);
      ctx.strokeStyle = f.color;
      ctx.lineWidth = 1.6 * scale;
      ctx.stroke(path);
    }
    ctx.restore();
  }

  // ---------------------------------------------------------------
  // Places
  // ---------------------------------------------------------------
  // Markers live on the preset, so they save with the world, come back with
  // it, and travel in the exported planet.json without any extra plumbing.

  const MARKER_KINDS = [
    ["capital", "Capital"], ["city", "City"], ["town", "Town"],
    ["port", "Port"], ["ruin", "Ruin"], ["peak", "Peak"],
    ["site", "Site"], ["hazard", "Hazard"], ["region", "Region"], ["here", "Here"],
  ];
  const MARKER_STYLE = {
    capital: { r: 5.0, fill: "#ffe1a8", ring: true, weight: 700, size: 12 },
    city:    { r: 4.0, fill: "#ffffff", weight: 600, size: 11.5 },
    town:    { r: 2.8, fill: "#c8d0ea", weight: 500, size: 10.5 },
    port:    { r: 3.8, fill: "#8fd6a8", weight: 500, size: 10.5, glyph: "anchor" },
    ruin:    { r: 3.6, fill: "#cbb68d", weight: 500, size: 10.5, glyph: "square" },
    peak:    { r: 4.2, fill: "#e2e8f4", weight: 500, size: 10.5, glyph: "triangle" },
    site:    { r: 3.8, fill: "#7fe3ff", weight: 500, size: 10.5, glyph: "diamond" },
    // An area rather than a point: dangerous water is a stretch of sea, not a
    // spot on it, so this one carries an angular radius and is drawn as a zone.
    hazard:  { r: 4.6, fill: "#ff9f45", weight: 600, size: 11, glyph: "warn", area: true },
    region:  { r: 0,   fill: "#ffffff", weight: 700, size: 13 },
    // The one marker meant to be found at a glance rather than read in
    // sequence with the others, so it is the only one that moves.
    here:    { r: 4.6, fill: "#ff3b6b", weight: 700, size: 12, pulse: true },
  };
  const MAP_FONT = 'system-ui, -apple-system, "Helvetica Neue", sans-serif';

  const markerList = () => (S.preset && S.preset.markers) || [];
  // One rule for what an unnamed marker is called, so the map and the side
  // panel never disagree about it.
  const markerLabel = (m) =>
    m.name || (m.kind === "region" ? "Untitled region"
             : m.kind === "here" ? "You are here" : "Unnamed");
  const findMarker = (id) => markerList().find((m) => m.id === id) || null;

  const HAZARD_MIN = 1.5, HAZARD_MAX = 60;
  const BRUSH_MIN = 3, BRUSH_MAX = 190;

  // Pixels per degree of latitude at the current view. A brush set in pixels
  // stays the same size on screen whatever the zoom, which is the whole point
  // of zooming in to do fine work - measured in degrees it grew as you zoomed,
  // so the closer you looked the clumsier it got.
  function mapPxPerDegree(W, H) {
    return 1.3523 * mapBaseScale(W, H) * S.mapZoom / 90;
  }

  const brushDegrees = (W, H) =>
    Math.max(0.02, S.terrBrushPx / Math.max(1e-6, mapPxPerDegree(W, H)));

  function addMarker(latDeg, lonDeg, kind) {
    if (!S.preset.markers) S.preset.markers = [];
    const m = {
      id: "m" + Date.now().toString(36) + Math.floor(Math.random() * 4096).toString(36),
      lat: latDeg, lon: lonDeg, kind: kind || "city", name: "",
    };
    // Degrees of arc on the sphere, so a zone keeps its true size and shape
    // wherever it sits and however the projection stretches it. The default is
    // scaled by the current zoom, so a zone dropped on the whole world is
    // big enough to see and one dropped on a strait is the size of the strait
    // - both land at roughly the same size on screen.
    if (m.kind === "hazard") {
      m.radius = Math.max(HAZARD_MIN, Math.min(30, 17 / S.mapZoom));
    }
    if (m.kind === "here") m.heading = 0;   // due north until aimed
    S.preset.markers.push(m);
    return m;
  }

  // A point `dist` degrees away along a compass bearing. The same relation
  // the zone outline is walked with, named so the heading arrow can use it.
  function spherePoint(latDeg, lonDeg, bearingDeg, distDeg) {
    const d2r = Math.PI / 180, r2d = 180 / Math.PI;
    const lat0 = latDeg * d2r, lon0 = lonDeg * d2r;
    const rho = distDeg * d2r, th = bearingDeg * d2r;
    const lat = Math.asin(Math.sin(lat0) * Math.cos(rho) +
                          Math.cos(lat0) * Math.sin(rho) * Math.cos(th));
    const lon = lon0 + Math.atan2(Math.sin(th) * Math.sin(rho) * Math.cos(lat0),
                                  Math.cos(rho) - Math.sin(lat0) * Math.sin(lat));
    return { lat: lat * r2d, lon: ((lon * r2d + 540) % 360) - 180 };
  }

  // Initial bearing from one point to another, in degrees clockwise from north.
  function bearingDegrees(lat1, lon1, lat2, lon2) {
    const d2r = Math.PI / 180;
    const a = lat1 * d2r, b = lat2 * d2r, dl = (lon2 - lon1) * d2r;
    const y = Math.sin(dl) * Math.cos(b);
    const x = Math.cos(a) * Math.sin(b) - Math.sin(a) * Math.cos(b) * Math.cos(dl);
    return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  }

  const COMPASS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE",
                   "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
  const compassName = (deg) => COMPASS[Math.round(((deg % 360) + 360) % 360 / 22.5) % 16];

  // Where the heading arrow's tip lands on screen, and which way it points.
  // The direction is taken from a real point along the bearing rather than
  // from the angle alone, so on a projection where north is not straight up
  // the arrow leans the way it actually should.
  const HERE_ARROW = 33;

  function hereArrowTip(m, W, H, zoom, panX, panY, s) {
    const at = mapForward(m.lat, m.lon, W, H, zoom, panX, panY);
    const ahead = spherePoint(m.lat, m.lon, m.heading || 0, 0.25);
    const to = mapForward(ahead.lat, ahead.lon, W, H, zoom, panX, panY);
    let dx = to.x - at.x, dy = to.y - at.y;
    const len = Math.hypot(dx, dy);
    if (!len || Math.abs(dx) > W * 0.5) { dx = 0; dy = -1; }
    else { dx /= len; dy /= len; }
    const L = HERE_ARROW * s;
    return { at, dx, dy, x: at.x + dx * L, y: at.y + dy * L, L };
  }

  // Great-circle distance between two points, in degrees.
  function arcDegrees(lat1, lon1, lat2, lon2) {
    const d2r = Math.PI / 180;
    const a = lat1 * d2r, b = lat2 * d2r, dl = (lon2 - lon1) * d2r;
    const c = Math.sin(a) * Math.sin(b) + Math.cos(a) * Math.cos(b) * Math.cos(dl);
    return Math.acos(Math.max(-1, Math.min(1, c))) / d2r;
  }

  // The outline of a zone, as screen points. A circle on a sphere is not a
  // circle on the map - the projection stretches it, and near the seam it has
  // to be cut - so it is walked as real bearings from the centre rather than
  // drawn as an ellipse.
  function hazardRing(m, W, H, zoom, panX, panY) {
    const d2r = Math.PI / 180, r2d = 180 / Math.PI;
    const lat0 = m.lat * d2r, lon0 = m.lon * d2r;
    const rho = (m.radius || 8) * d2r;
    const sinLat0 = Math.sin(lat0), cosLat0 = Math.cos(lat0);
    const sinRho = Math.sin(rho), cosRho = Math.cos(rho);

    const runs = [];
    let run = [];
    let prevX = null;
    for (let i = 0; i <= 96; i++) {
      const th = (i / 96) * Math.PI * 2;
      const lat = Math.asin(sinLat0 * cosRho + cosLat0 * sinRho * Math.cos(th));
      const lon = lon0 + Math.atan2(Math.sin(th) * sinRho * cosLat0,
                                    cosRho - sinLat0 * Math.sin(lat));
      let lonDeg = ((lon * r2d + 540) % 360) - 180;
      const pt = mapForward(lat * r2d, lonDeg, W, H, zoom, panX, panY);
      // A jump most of the way across means the outline crossed the seam.
      if (prevX !== null && Math.abs(pt.x - prevX) > W * 0.5) {
        if (run.length > 1) runs.push(run);
        run = [];
      }
      run.push(pt);
      prevX = pt.x;
    }
    if (run.length > 1) runs.push(run);
    return runs;
  }

  function drawGlyph(ctx, glyph, x, y, r) {
    ctx.beginPath();
    if (glyph === "diamond") {
      ctx.moveTo(x, y - r); ctx.lineTo(x + r, y);
      ctx.lineTo(x, y + r); ctx.lineTo(x - r, y);
      ctx.closePath();
    } else if (glyph === "triangle") {
      ctx.moveTo(x, y - r * 1.15); ctx.lineTo(x + r, y + r * 0.75);
      ctx.lineTo(x - r, y + r * 0.75);
      ctx.closePath();
    } else if (glyph === "warn") {
      ctx.moveTo(x, y - r * 1.2); ctx.lineTo(x + r * 1.1, y + r * 0.8);
      ctx.lineTo(x - r * 1.1, y + r * 0.8);
      ctx.closePath();
    } else if (glyph === "square") {
      ctx.rect(x - r * 0.85, y - r * 0.85, r * 1.7, r * 1.7);
    } else if (glyph === "anchor") {
      // A ring on a stem: the chart symbol for an anchorage, abstracted down
      // to something that still reads at eight pixels across.
      ctx.arc(x, y - r * 0.45, r * 0.55, 0, Math.PI * 2);
      ctx.moveTo(x, y - r * 0.45); ctx.lineTo(x, y + r);
      ctx.moveTo(x - r * 0.8, y + r * 0.45); ctx.lineTo(x + r * 0.8, y + r * 0.45);
    } else {
      ctx.arc(x, y, r, 0, Math.PI * 2);
    }
  }

  function removeMarker(id) {
    const list = markerList();
    const i = list.findIndex((m) => m.id === id);
    if (i >= 0) list.splice(i, 1);
    if (S.mapSel === id) { S.mapSel = null; $("markerEditor").classList.remove("on"); }
  }

  // Canvas has no letter-spacing on this engine, and a region title wants it,
  // so those are drawn a character at a time.
  function drawSpaced(ctx, text, cx, y, spacing) {
    let w = -spacing;
    for (const ch of text) w += ctx.measureText(ch).width + spacing;
    let x = cx - w / 2;
    ctx.textAlign = "left";
    for (const ch of text) {
      ctx.strokeText(ch, x, y);
      ctx.fillText(ch, x, y);
      x += ctx.measureText(ch).width + spacing;
    }
  }

  function drawMarkers(ctx, W, H, zoom, panX, panY, selId, clockArg) {
    const selected = selId === undefined ? S.mapSel : selId;
    // An export wants a fixed, tidy phase rather than whatever the animation
    // happened to be doing at the moment the button was pressed.
    const clock = clockArg === undefined ? (S.mapClock || 0) : clockArg;
    const list = markerList();
    if (!list.length) return;
    // Sized against the canvas rather than in fixed pixels, so a 2048-wide
    // export carries labels at the same visual weight they have on screen.
    const s = Math.max(0.8, Math.min(2.4, H / 680));
    ctx.save();
    ctx.textBaseline = "middle";
    ctx.lineJoin = "round";
    ctx.miterLimit = 2;

    // Areas at the bottom, then region titles, then anything with a dot - so a
    // settlement's label always sits on top of the zone and the area title it
    // falls inside rather than fighting them.
    for (const pass of ["zone", "region", "point"]) {
      for (const m of list) {
        const isRegion = m.kind === "region";
        if (pass === "zone" && m.kind !== "hazard") continue;
        if (pass === "region" && !isRegion) continue;
        if (pass === "point" && isRegion) continue;

        const at = mapForward(m.lat, m.lon, W, H, zoom, panX, panY);
        if (at.x < -200 || at.x > W + 200 || at.y < -60 || at.y > H + 60) continue;
        const base = MARKER_STYLE[m.kind] || MARKER_STYLE.city;
        const st = { ...base, r: base.r * s, size: base.size * s };
        const sel = m.id === selected;
        const label = markerLabel(m);

        // The zone itself: a wash of colour with a dashed edge, the way a
        // chart hatches water you should not sail into.
        if (pass === "zone") {
          const runs = hazardRing(m, W, H, zoom, panX, panY);
          const whole = runs.length === 1;
          for (const run of runs) {
            ctx.beginPath();
            ctx.moveTo(run[0].x, run[0].y);
            for (let i = 1; i < run.length; i++) ctx.lineTo(run[i].x, run[i].y);
            // Only fill an outline that did not have to be cut at the seam;
            // filling the halves separately closes them across the map.
            if (whole) {
              ctx.closePath();
              ctx.fillStyle = sel ? "rgba(255,120,70,0.24)" : "rgba(255,105,60,0.17)";
              ctx.fill();
            }
            ctx.setLineDash([7 * s, 5 * s]);
            ctx.strokeStyle = sel ? "rgba(255,190,120,0.95)" : "rgba(255,159,69,0.8)";
            ctx.lineWidth = 1.8 * s;
            ctx.stroke();
            ctx.setLineDash([]);
          }
          continue;
        }

        ctx.strokeStyle = "rgba(4,6,16,0.88)";
        ctx.fillStyle = sel ? "#bfe9ff" : "rgba(255,255,255,0.95)";

        if (isRegion) {
          ctx.font = `${st.weight} ${st.size}px ${MAP_FONT}`;
          ctx.lineWidth = 3.5 * s;
          ctx.globalAlpha = sel ? 1 : 0.88;
          drawSpaced(ctx, label.toUpperCase(), at.x, at.y, st.size * 0.34);
          ctx.globalAlpha = 1;
          if (sel) {
            ctx.beginPath();
            ctx.arc(at.x, at.y, 9 * s, 0, Math.PI * 2);
            ctx.strokeStyle = "#2cd3e1";
            ctx.lineWidth = 1.6 * s;
            ctx.stroke();
          }
          continue;
        }

        let labelSide = 1;
        if (st.pulse) {
          // Which way you are facing. Drawn before the rings so the pulse
          // washes over it rather than the other way round.
          const a = hereArrowTip(m, W, H, zoom, panX, panY, s);
          if (a.dx > 0.25) labelSide = -1;
          const hx = -a.dy, hy = a.dx;             // perpendicular, for the head
          const headLen = 9 * s, headHalf = 5 * s;
          const baseX = a.x - a.dx * headLen, baseY = a.y - a.dy * headLen;
          for (const [wd, col] of [[4.6 * s, "rgba(4,6,16,0.7)"], [2.2 * s, st.fill]]) {
            ctx.beginPath();
            ctx.moveTo(at.x + a.dx * (st.r + 2 * s), at.y + a.dy * (st.r + 2 * s));
            ctx.lineTo(baseX, baseY);
            ctx.strokeStyle = col;
            ctx.lineWidth = wd;
            ctx.lineCap = "round";
            ctx.stroke();
          }
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(baseX + hx * headHalf, baseY + hy * headHalf);
          ctx.lineTo(baseX - hx * headHalf, baseY - hy * headHalf);
          ctx.closePath();
          ctx.strokeStyle = "rgba(4,6,16,0.7)";
          ctx.lineWidth = 2.6 * s;
          ctx.stroke();
          ctx.fillStyle = st.fill;
          ctx.fill();
          if (sel) {
            ctx.beginPath();
            ctx.arc(a.x, a.y, 4.5 * s, 0, Math.PI * 2);
            ctx.strokeStyle = "#2cd3e1";
            ctx.lineWidth = 1.6 * s;
            ctx.stroke();
          }
        }

        // Two rings expanding out of the marker and fading, half a cycle
        // apart so there is always one on its way out. Drawn under the dot so
        // the dot itself stays crisp.
        if (st.pulse) {
          const ph = (clock * 0.75) % 1;
          for (const off of [0, 0.5]) {
            const t2 = (ph + off) % 1;
            ctx.beginPath();
            ctx.arc(at.x, at.y, st.r + (2 + t2 * 26) * s, 0, Math.PI * 2);
            ctx.strokeStyle = `rgba(255,59,107,${(0.5 * (1 - t2)).toFixed(3)})`;
            ctx.lineWidth = 2.2 * s;
            ctx.stroke();
          }
          // A white collar, so the red core holds up over red desert as well
          // as over green and blue.
          ctx.beginPath();
          ctx.arc(at.x, at.y, st.r + 4.5 * s, 0, Math.PI * 2);
          ctx.strokeStyle = "rgba(255,255,255,0.92)";
          ctx.lineWidth = 1.8 * s;
          ctx.stroke();
        }

        drawGlyph(ctx, st.glyph, at.x, at.y, st.r);
        ctx.lineWidth = 2.2 * s;
        ctx.stroke();
        ctx.fillStyle = st.fill;
        // The anchor is strokes, not an outline round a filled shape, so
        // filling it would blot it into a disc.
        if (st.glyph !== "anchor") ctx.fill();
        else { ctx.strokeStyle = st.fill; ctx.lineWidth = 1.6 * s; ctx.stroke(); }

        // A capital gets a second ring rather than just being bigger, so it
        // still reads as a capital when the map is zoomed out.
        if (st.ring) {
          ctx.beginPath();
          ctx.arc(at.x, at.y, st.r + 3.4 * s, 0, Math.PI * 2);
          ctx.strokeStyle = st.fill;
          ctx.lineWidth = 1.4 * s;
          ctx.stroke();
        }
        if (sel) {
          ctx.beginPath();
          ctx.arc(at.x, at.y, st.r + 7 * s, 0, Math.PI * 2);
          ctx.strokeStyle = "#2cd3e1";
          ctx.lineWidth = 2 * s;
          ctx.stroke();
        }

        ctx.font = `${st.weight} ${st.size}px ${MAP_FONT}`;
        ctx.textAlign = labelSide < 0 ? "right" : "left";
        const lx = at.x + labelSide * (st.r + 5 * s);
        ctx.strokeStyle = "rgba(4,6,16,0.88)";
        ctx.lineWidth = 3.5 * s;
        ctx.strokeText(label, lx, at.y + 0.5);
        ctx.fillStyle = sel ? "#bfe9ff" : "rgba(255,255,255,0.95)";
        ctx.fillText(label, lx, at.y + 0.5);
      }
    }
    ctx.restore();
  }

  // Topmost marker within grabbing distance of a point.
  function markerAt(px, py, W, H) {
    const list = markerList();
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      const at = mapForward(m.lat, m.lon, W, H, S.mapZoom, S.mapPanX, S.mapPanY);
      if (m.kind === "region") {
        if (Math.abs(px - at.x) <= 70 && Math.abs(py - at.y) <= 11) return m;
      } else {
        const st = MARKER_STYLE[m.kind] || MARKER_STYLE.city;
        const g = st.r + 7;
        if (Math.abs(px - at.x) <= g && Math.abs(py - at.y) <= g) return m;
      }
    }
    return null;
  }

  // Is the cursor on a heading arrow's tip? That is the handle that aims it.
  function hereArrowAt(px, py, W, H) {
    const list = markerList();
    const s = Math.max(0.8, Math.min(2.4, H / 680));
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (m.kind !== "here") continue;
      const a = hereArrowTip(m, W, H, S.mapZoom, S.mapPanX, S.mapPanY, s);
      if (Math.hypot(px - a.x, py - a.y) <= 11 * s) return m;
    }
    return null;
  }

  // Is the cursor on a zone's edge? That is the handle that resizes it.
  function hazardEdgeAt(px, py, W, H) {
    const list = markerList();
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (m.kind !== "hazard") continue;
      for (const run of hazardRing(m, W, H, S.mapZoom, S.mapPanX, S.mapPanY)) {
        for (const pt of run) {
          if (Math.abs(px - pt.x) < 9 && Math.abs(py - pt.y) < 9) return m;
        }
      }
    }
    return null;
  }

  function openMarkerEditor(m) {
    S.mapSel = m.id;
    const box = $("markerEditor");
    box.innerHTML =
      `<input class="mk-name" placeholder="Name this place" spellcheck="false" maxlength="42">
       <div class="seg mk-kinds"></div>
       <div class="mk-actions">
         <button class="btn btn-sm btn-ghost mk-del">Delete</button>
         <button class="btn btn-sm btn-primary mk-done">Done</button>
       </div>
       <p class="mk-hint">Drag the marker itself to move it.</p>`;

    const name = box.querySelector(".mk-name");
    name.value = m.name;
    name.addEventListener("input", () => { m.name = name.value; S.mapDirty = true; });
    name.addEventListener("keydown", (e) => {
      // The map's own shortcuts must not fire while a name is being typed.
      e.stopPropagation();
      if (e.key === "Enter" || e.key === "Escape") { e.preventDefault(); closeMarkerEditor(); }
    });

    const kinds = box.querySelector(".mk-kinds");
    for (const [val, label] of MARKER_KINDS) {
      const b = document.createElement("button");
      b.className = "seg-btn" + (m.kind === val ? " on" : "");
      b.textContent = label;
      b.onclick = () => {
        m.kind = val;
        S.mapKind = val;
        S.mapDirty = true;
        openMarkerEditor(m);
        renderMapTools();
        renderSide();
      };
      kinds.appendChild(b);
    }

    if (m.kind === "here") {
      const row = document.createElement("div");
      row.className = "field";
      row.innerHTML = `<div class="field-head"><span>Heading</span><span class="val"></span></div>
                       <input type="range" min="0" max="359" step="1">`;
      const inp = row.querySelector("input");
      const val = row.querySelector(".val");
      const show = () => {
        const h = ((m.heading || 0) % 360 + 360) % 360;
        val.textContent = String(Math.round(h)).padStart(3, "0") + "° " + compassName(h);
      };
      inp.value = ((m.heading || 0) % 360 + 360) % 360;
      show();
      inp.addEventListener("input", () => {
        m.heading = parseFloat(inp.value);
        show();
        S.mapDirty = true;
      });
      box.insertBefore(row, box.querySelector(".mk-actions"));
      const hint = document.createElement("p");
      hint.className = "mk-hint";
      hint.textContent = "Or grab the arrow head and swing it round.";
      box.insertBefore(hint, box.querySelector(".mk-actions"));
    }

    if (m.kind === "hazard") {
      const row = document.createElement("div");
      row.className = "field";
      row.innerHTML = `<div class="field-head"><span>Radius</span><span class="val"></span></div>
                       <input type="range" min="${HAZARD_MIN}" max="${HAZARD_MAX}" step="0.5">`;
      const inp = row.querySelector("input");
      const val = row.querySelector(".val");
      const show = () => { val.textContent = (m.radius || 8).toFixed(0) + "°"; };
      inp.value = m.radius || 8;
      show();
      inp.addEventListener("input", () => {
        m.radius = parseFloat(inp.value);
        show();
        S.mapDirty = true;
      });
      box.insertBefore(row, box.querySelector(".mk-actions"));
    }

    box.querySelector(".mk-del").onclick = () => {
      pushHistory();
      removeMarker(m.id);
      S.mapDirty = true;
      renderSide();
    };
    box.querySelector(".mk-done").onclick = () => closeMarkerEditor();

    box.classList.add("on");
    positionMarkerEditor();
    name.focus();
    name.select();
  }

  function closeMarkerEditor() {
    const box = $("markerEditor");
    if (!box.classList.contains("on")) return;
    box.classList.remove("on");
    S.mapSel = null;
    S.mapDirty = true;
    renderSide();
  }

  function positionMarkerEditor() {
    const box = $("markerEditor");
    if (!box.classList.contains("on")) return;
    const m = findMarker(S.mapSel);
    if (!m) { box.classList.remove("on"); return; }
    const mc = $("mapView");
    const at = mapForward(m.lat, m.lon, mc.width, mc.height, S.mapZoom, S.mapPanX, S.mapPanY);
    const w = box.offsetWidth || 210, h = box.offsetHeight || 120;
    let x = at.x + 16;
    if (x + w > mc.width - 8) x = at.x - w - 16;
    const y = at.y - h / 2;
    box.style.transform =
      `translate(${Math.max(8, Math.min(mc.width - w - 8, x))}px, ` +
      `${Math.max(8, Math.min(mc.height - h - 8, y))}px)`;
  }

  function renderMapTools() {
    $("btnMapPan").classList.toggle("on", S.mapTool === "pan");
    $("btnMapPlace").classList.toggle("on", S.mapTool === "place");
    $("btnMapClaim").classList.toggle("on", S.mapTool === "claim");

    const box = $("mapKinds");
    box.innerHTML = "";
    box.style.display = S.mapTool === "place" ? "flex" : "none";
    for (const [val, label] of MARKER_KINDS) {
      const b = document.createElement("button");
      b.className = "hud-btn" + (S.mapKind === val ? " on" : "");
      b.textContent = label;
      b.onclick = () => { S.mapKind = val; renderMapTools(); };
      box.appendChild(b);
    }

    const cl = $("mapClaim");
    cl.innerHTML = "";
    cl.style.display = S.mapTool === "claim" ? "flex" : "none";
    if (S.mapTool !== "claim") return;

    const fl = factions();
    if (!fl.length) {
      const b = document.createElement("button");
      b.className = "hud-btn on";
      b.textContent = "＋ First faction";
      b.onclick = () => { pushHistory(); addFaction(); renderMapTools(); renderSide(); };
      cl.appendChild(b);
      return;
    }

    fl.forEach((f, i) => {
      const b = document.createElement("button");
      b.className = "hud-btn faction-chip" + (S.terrFaction === i + 1 ? " on" : "");
      b.innerHTML = `<span class="fac-dot"></span><span></span>`;
      b.querySelector(".fac-dot").style.background = f.color;
      b.querySelectorAll("span")[1].textContent = f.name;
      b.onclick = () => { S.terrFaction = i + 1; S.terrErase = false; renderMapTools(); };
      cl.appendChild(b);
    });

    const tool = (label, title, fn, on) => {
      const b = document.createElement("button");
      b.className = "hud-btn" + (on ? " on" : "");
      b.textContent = label;
      b.title = title;
      b.onclick = fn;
      cl.appendChild(b);
    };
    tool("−", "Smaller brush", () => {
      S.terrBrushPx = Math.max(BRUSH_MIN, Math.round(S.terrBrushPx / 1.35));
      renderMapTools();
      S.mapDirty = true;
    });
    tool(S.terrBrushPx + "px", "Brush size, on screen — zoom in for finer work", () => {});
    tool("+", "Bigger brush", () => {
      S.terrBrushPx = Math.min(BRUSH_MAX, Math.max(BRUSH_MIN + 1, Math.round(S.terrBrushPx * 1.35)));
      renderMapTools();
      S.mapDirty = true;
    });
    tool("Grow", "Push this faction's border out by one step", () => {
      pushHistory(); terrExpand(S.terrFaction, true); renderSide();
    });
    tool("Shrink", "Pull this faction's border in by one step", () => {
      pushHistory(); terrExpand(S.terrFaction, false); renderSide();
    });
    tool("Erase", "Paint back to unclaimed", () => {
      S.terrErase = !S.terrErase; renderMapTools();
    }, S.terrErase);
  }

  function setMapTool(tool) {
    S.mapTool = tool;
    $("mapView").classList.toggle("placing", tool === "place" || tool === "claim");
    renderMapTools();
  }

  function factionsPanel() {
    const wrap = document.createElement("div");
    wrap.className = "panel-stack";
    const fl = factions();

    if (!fl.length) {
      const empty = document.createElement("div");
      empty.className = "sys-empty";
      empty.textContent = "No factions yet. Add one, then use Claim on the flat map: tap an island to take it whole, drag to paint a border through a continent.";
      wrap.appendChild(empty);
    }

    fl.forEach((f, i) => {
      const row = document.createElement("div");
      row.className = "fac-row" + (S.terrFaction === i + 1 ? " on" : "");
      row.innerHTML = `<input type="color"><input class="fac-name" spellcheck="false" maxlength="28">
                       <span class="sys-del" title="Remove this faction">×</span>`;
      const col = row.querySelector("input[type=color]");
      col.value = f.color;
      col.addEventListener("pointerdown", pushHistory);
      col.addEventListener("input", () => {
        f.color = col.value;
        S.terrEdges = null;
        S.mapBase = null;
        S.mapDirty = true;
      });
      const nm = row.querySelector(".fac-name");
      nm.value = f.name;
      nm.addEventListener("change", () => { f.name = nm.value.trim() || f.name; renderMapTools(); });
      row.querySelector(".sys-del").onclick = (ev) => {
        ev.stopPropagation();
        if (!confirm(`Remove ${f.name} and everything it holds?`)) return;
        pushHistory();
        removeFaction(i);
        renderMapTools();
        renderSide();
      };
      row.onclick = () => { S.terrFaction = i + 1; renderMapTools(); renderSide(); };
      wrap.appendChild(row);
    });

    const seg = document.createElement("div");
    seg.className = "seg";
    const add = document.createElement("button");
    add.className = "seg-btn";
    add.textContent = "Add faction";
    add.onclick = () => { pushHistory(); addFaction(); renderMapTools(); renderSide(); };
    seg.appendChild(add);

    if (fl.length) {
      const grow = document.createElement("button");
      grow.className = "seg-btn";
      grow.textContent = "Grow";
      grow.title = "Push the selected faction's border out by one step";
      grow.onclick = () => { pushHistory(); terrExpand(S.terrFaction, true); renderSide(); };
      seg.appendChild(grow);
      const shrink = document.createElement("button");
      shrink.className = "seg-btn";
      shrink.textContent = "Shrink";
      shrink.title = "Pull it back in by one step";
      shrink.onclick = () => { pushHistory(); terrExpand(S.terrFaction, false); renderSide(); };
      seg.appendChild(shrink);
    }
    wrap.appendChild(seg);

    if (fl.length) {
      wrap.appendChild(note("Grow only takes unclaimed ground, so pushing a border out never quietly swallows a neighbour. Borders follow the coast because they are painted onto the world, not drawn over it."));
    }
    return wrap;
  }

  function placesPanel() {
    const wrap = document.createElement("div");
    wrap.className = "panel-stack";
    const list = markerList();

    if (!S.mapView) {
      wrap.appendChild(note("Open the flat map (M) to place and name them. Click a place below to fly to it."));
    }

    if (!list.length) {
      const empty = document.createElement("div");
      empty.className = "sys-empty";
      empty.textContent = "Nothing marked yet. In the flat map, choose Place and click where a settlement, landmark or region belongs. Drag one to move it, click it to rename it.";
      wrap.appendChild(empty);
      return wrap;
    }

    for (const m of list) {
      const row = document.createElement("div");
      row.className = "sys-row" + (m.id === S.mapSel ? " on" : "");
      row.innerHTML = `<span class="place-kind"></span><span class="sys-name"></span>
                       <span class="sys-del" title="Remove">×</span>`;
      row.querySelector(".place-kind").textContent =
        ({ capital: "★", city: "●", town: "•", port: "⚓", ruin: "▨", peak: "▲",
           site: "◆", hazard: "⚠", region: "▭", here: "◉" })[m.kind] || "●";
      row.querySelector(".sys-name").textContent = markerLabel(m);
      row.querySelector(".sys-del").onclick = (ev) => {
        ev.stopPropagation();
        pushHistory();
        removeMarker(m.id);
        S.mapDirty = true;
        renderSide();
      };
      row.onclick = () => {
        if (!S.mapView) setMapView(true);
        // Wait for the canvas to have a size before centring on anything.
        requestAnimationFrame(() => {
          mapCentreOn(m.lat, m.lon, Math.max(S.mapZoomT, 3));
          openMarkerEditor(m);
        });
      };
      wrap.appendChild(row);
    }

    const counts = list.reduce((a, m) => (a[m.kind] = (a[m.kind] || 0) + 1, a), {});
    wrap.appendChild(note(
      MARKER_KINDS.filter(([k]) => counts[k])
        .map(([k, label]) => `${counts[k]} ${label.toLowerCase()}${counts[k] > 1 ? "s" : ""}`)
        .join(" · ")
    ));
    return wrap;
  }

  function setMapView(on) {
    // The two alternate views share the one canvas, so entering either has to
    // leave the other.
    if (on && S.systemView) setSystemView(false);
    S.mapView = on;
    const mc = $("mapView"), gl = $("view");
    mc.style.display = on ? "block" : "none";
    gl.style.display = on ? "none" : "block";
    $("btnMap").classList.toggle("on", on);
    $("mapTools").classList.toggle("on", on);
    updateHint();

    if (!on) {
      closeMarkerEditor();
      if (S.lastBake) $("dimLabel").textContent = `${S.lastBake.width}×${S.lastBake.height}`;
      renderSide();
      return;
    }

    setMapTool(S.mapTool || "pan");
    renderSide();

    // Layout can report zero while the window is hidden or occluded, which
    // would bake the map at a couple of pixels and leave it broken until the
    // next resize. Retry on later frames until the stage has a real size.
    let tries = 0;
    const paint = () => {
      const r = mc.parentElement.getBoundingClientRect();
      if (r.width < 10 || r.height < 10) {
        if (++tries < 60 && S.mapView) requestAnimationFrame(paint);
        return;
      }
      mc.width = Math.round(r.width);
      mc.height = Math.round(r.height);
      S.mapBase = null;
      if (!paintMap()) toast("Generate a world first", "err");
      updateMapBadge();
    };
    paint();
  }

  function wireMapView() {
    const mc = $("mapView");
    let mode = null;             // "pan" | "marker" | "resize" | "claim"
    let lx = 0, ly = 0, moved = 0, dragging = null, claimFrom = null;

    const local = (e) => {
      const r = mc.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };

    mc.addEventListener("mousedown", (e) => {
      if (!S.mapView) return;
      const p = local(e);
      moved = 0; lx = e.clientX; ly = e.clientY;

      // Handles first, since they sit on top of whatever they belong to.
      const aim = hereArrowAt(p.x, p.y, mc.width, mc.height);
      if (aim) {
        mode = "aim"; dragging = aim;
        openMarkerEditor(aim);
        return;
      }

      // The edge of a zone comes first: it is the only way to resize one by
      // hand, and it sits over whatever the zone is drawn on top of.
      const edge = hazardEdgeAt(p.x, p.y, mc.width, mc.height);
      if (edge) {
        mode = "resize"; dragging = edge;
        openMarkerEditor(edge);
        return;
      }

      // A marker under the cursor is grabbed whichever tool is active, so a
      // place you just dropped can be nudged without switching tools.
      const hit = markerAt(p.x, p.y, mc.width, mc.height);
      if (hit) {
        mode = "marker"; dragging = hit;
        openMarkerEditor(hit);
        return;
      }

      if (S.mapTool === "claim") {
        if (!factions().length) { toast("Add a faction first", "err"); return; }
        const at = mapInverse(p.x, p.y, mc.width, mc.height, S.mapZoom, S.mapPanX, S.mapPanY);
        if (!at) return;
        pushHistory();
        mode = "claim";
        claimFrom = at;
        S.terrLast = null;
        return;
      }

      if (S.mapTool === "place") {
        const at = mapInverse(p.x, p.y, mc.width, mc.height, S.mapZoom, S.mapPanX, S.mapPanY);
        if (!at) { toast("Place markers on the map itself", "err"); return; }
        pushHistory();
        const m = addMarker(at.latDeg, at.lonDeg, S.mapKind);
        mode = "marker"; dragging = m;
        S.mapDirty = true;
        openMarkerEditor(m);
        renderSide();
        return;
      }
      mode = "pan";
      mc.classList.add("grabbing");
    });

    // Hovering a marker offers the move cursor. Without it, dragging one is a
    // thing you can do but would never think to try.
    mc.addEventListener("mousemove", (e) => {
      if (!S.mapView) return;
      const p = local(e);
      // Kept whatever the pointer is doing, so the brush ring tracks it during
      // a stroke as well as before one.
      S.mapCursor = p;
      if (S.mapTool === "claim") S.mapDirty = true;
      if (mode) return;
      const onHandle = !!hereArrowAt(p.x, p.y, mc.width, mc.height)
                    || !!hazardEdgeAt(p.x, p.y, mc.width, mc.height);
      mc.classList.toggle("over-edge", onHandle);
      mc.classList.toggle("over-marker",
        !onHandle && !!markerAt(p.x, p.y, mc.width, mc.height));
    });
    mc.addEventListener("mouseleave", () => {
      mc.classList.remove("over-marker");
      mc.classList.remove("over-edge");
      S.mapCursor = null;
      if (S.mapTool === "claim") S.mapDirty = true;
    });

    window.addEventListener("mousemove", (e) => {
      if (!S.mapView || !mode) return;
      const dx = e.clientX - lx, dy = e.clientY - ly;
      moved += Math.abs(dx) + Math.abs(dy);
      lx = e.clientX; ly = e.clientY;

      if (mode === "pan") {
        // Panning tracks the cursor exactly rather than easing behind it -
        // easing a drag feels like the map is on elastic.
        S.mapPanTX += dx; S.mapPanTY += dy;
        clampMapPan();
        S.mapPanX = S.mapPanTX; S.mapPanY = S.mapPanTY;
        S.mapDirty = true;
      } else if (mode === "claim") {
        // Dragging paints; a click that never moved is handled on mouseup as
        // "claim the whole landmass I clicked".
        if (moved > 3) {
          const p = local(e);
          const at = mapInverse(p.x, p.y, mc.width, mc.height, S.mapZoom, S.mapPanX, S.mapPanY);
          if (at) {
            claimFrom = null;
            // Shown as a live preview over the cached image; the real tint and
            // borders are built once, on release.
            paintStrokeTo(at.latDeg, at.lonDeg, brushDegrees(mc.width, mc.height),
                          S.terrErase ? 0 : S.terrFaction);
            S.mapDirty = true;
          }
        }
      } else if (mode === "aim" && dragging) {
        const p = local(e);
        const at = mapInverse(p.x, p.y, mc.width, mc.height, S.mapZoom, S.mapPanX, S.mapPanY);
        if (at) {
          dragging.heading = Math.round(
            bearingDegrees(dragging.lat, dragging.lon, at.latDeg, at.lonDeg));
          S.mapDirty = true;
        }
      } else if (mode === "resize" && dragging) {
        const p = local(e);
        const at = mapInverse(p.x, p.y, mc.width, mc.height, S.mapZoom, S.mapPanX, S.mapPanY);
        if (at) {
          dragging.radius = Math.max(HAZARD_MIN, Math.min(HAZARD_MAX,
            arcDegrees(dragging.lat, dragging.lon, at.latDeg, at.lonDeg)));
          S.mapDirty = true;
        }
      } else if (mode === "marker" && dragging && moved > 3) {
        const p = local(e);
        const at = mapInverse(p.x, p.y, mc.width, mc.height, S.mapZoom, S.mapPanX, S.mapPanY);
        if (at) { dragging.lat = at.latDeg; dragging.lon = at.lonDeg; S.mapDirty = true; }
      }
    });

    window.addEventListener("mouseup", () => {
      if (!mode) return;
      // A click on bare map with nothing grabbed means "never mind".
      if (mode === "pan" && moved < 3) closeMarkerEditor();
      if (mode === "claim") {
        S.terrLast = null;
        if (S.terrStroke && S.terrStroke.length) {
          S.terrStroke = null;
          commitTerritory();
        }
        if (claimFrom && moved < 3) {
          // One tap takes the island, coastline and all.
          const n = terrClaimLandmass(claimFrom.latDeg, claimFrom.lonDeg,
                                      S.terrErase ? 0 : S.terrFaction);
          if (n === -1) toast("Another faction holds that — paint over it to take it", "err");
          else if (!n) toast("Nothing to claim there — click on land", "err");
        }
        claimFrom = null;
        renderSide();
      }
      if ((mode === "marker" || mode === "resize" || mode === "aim") && moved > 3) renderSide();
      // Put the radius and heading controls back in step with the drag.
      if ((mode === "resize" || mode === "aim") && dragging) openMarkerEditor(dragging);
      mode = null; dragging = null;
      mc.classList.remove("grabbing");
    });

    mc.addEventListener("wheel", (e) => {
      e.preventDefault();
      const p = local(e);
      // Anchored on the cursor: whatever is under it stays under it, so
      // zooming in on a coastline no longer means zoom-then-pan-then-zoom.
      mapZoomAt(p.x, p.y, e.deltaY < 0 ? 1.18 : 1 / 1.18);
    }, { passive: false });

    mc.addEventListener("dblclick", (e) => {
      const p = local(e);
      mapZoomAt(p.x, p.y, 2);
    });

    $("btnMapPan").onclick = () => setMapTool("pan");
    $("btnMapPlace").onclick = () => setMapTool("place");
    $("btnMapClaim").onclick = () => setMapTool("claim");
  }

  // ---------------------------------------------------------------
  // Sky
  // ---------------------------------------------------------------
  // An equirectangular backdrop behind the crisp point stars. Points alone
  // give clean pinpricks but no depth; a baked nebula gives the depth but
  // aliases into mush when used for stars. Doing both plays to each.
  const SKY_STYLES = {
    deep:     { neb: 0.10, warm: [0.10, 0.10, 0.22], cool: [0.02, 0.03, 0.08], dust: 0.35, galaxies: 0 },
    nebula:   { neb: 1.00, warm: [0.55, 0.20, 0.62], cool: [0.06, 0.16, 0.42], dust: 0.85, galaxies: 0 },
    aurora:   { neb: 0.80, warm: [0.12, 0.72, 0.52], cool: [0.06, 0.22, 0.40], dust: 0.55, galaxies: 0 },
    ember:    { neb: 0.90, warm: [0.70, 0.26, 0.12], cool: [0.16, 0.05, 0.22], dust: 0.75, galaxies: 0 },
    galaxies: { neb: 0.35, warm: [0.30, 0.24, 0.50], cool: [0.03, 0.04, 0.12], dust: 0.40, galaxies: 3 },
  };

  function makeSkyTexture(seed, style) {
    const P = SKY_STYLES[style] || SKY_STYLES.nebula;
    // Deliberately low res: this is a soft out-of-focus backdrop, and at
    // 1024x512 the bake was a visible hitch every time the style changed.
    const w = 512, h = 256;
    const data = new Uint8ClampedArray(w * h * 4);

    for (let y = 0; y < h; y++) {
      const lat = (0.5 - y / h) * Math.PI;
      const cl = Math.cos(lat), sl = Math.sin(lat);
      for (let x = 0; x < w; x++) {
        const lon = (x / w) * Math.PI * 2 - Math.PI;
        // Sampled on the sphere so the backdrop is seamless and does not
        // pinch at the poles the way a flat 2D noise field would.
        const px = cl * Math.cos(lon), py = sl, pz = cl * Math.sin(lon);

        let cloud = fbm3(px * 1.6, py * 1.6, pz * 1.6, seed + 4400, 5);
        const wisp = fbm3(px * 4.2 + 11, py * 4.2 + 11, pz * 4.2 + 11, seed + 4410, 4);
        cloud = clamp01((cloud - 0.42) * 1.9) * (0.55 + wisp * 0.75);

        // Aurora wants banded curtains rather than blobs, so fold the field
        // through latitude.
        if (style === "aurora") {
          cloud *= clamp01(0.35 + Math.abs(Math.sin(lat * 3.0 + wisp * 2.2)) * 1.1);
        }

        let r = P.cool[0] + (P.warm[0] - P.cool[0]) * cloud;
        let g = P.cool[1] + (P.warm[1] - P.cool[1]) * cloud;
        let b = P.cool[2] + (P.warm[2] - P.cool[2]) * cloud;
        const amt = cloud * P.neb;
        r *= amt; g *= amt; b *= amt;

        // Faint dust so the empty regions are not pure flat black.
        const dust = fbm3(px * 9 + 40, py * 9 + 40, pz * 9 + 40, seed + 4420, 3) * 0.05 * P.dust;
        r += dust; g += dust; b += dust * 1.2;

        const o = (y * w + x) * 4;
        data[o] = clamp01(r) * 255;
        data[o + 1] = clamp01(g) * 255;
        data[o + 2] = clamp01(b) * 255;
        data[o + 3] = 255;
      }
    }

    // Background galaxies: a few logarithmic spirals stamped in, which reads
    // as deep field far better than more noise does.
    for (let gi = 0; gi < P.galaxies; gi++) {
      const rnd = (k) => {
        const v = Math.sin((seed + gi * 131 + k * 57.3) * 12.9898) * 43758.5453;
        return v - Math.floor(v);
      };
      const gx = rnd(1) * w, gy = h * (0.25 + rnd(2) * 0.5);
      const rad = 26 + rnd(3) * 40;
      const tilt = rnd(4) * Math.PI;
      const tint = [0.6 + rnd(5) * 0.4, 0.55 + rnd(6) * 0.3, 0.85];
      for (let a = 0; a < 620; a++) {
        const t = a / 620;
        const arm = (a % 2) * Math.PI;
        const th = t * Math.PI * 3.1 + arm + tilt;
        const rr = Math.pow(t, 0.62) * rad;
        for (let s = 0; s < 5; s++) {
          const jx = (Math.random() - 0.5) * rad * 0.16;
          const jy = (Math.random() - 0.5) * rad * 0.16;
          const sx = Math.round(gx + Math.cos(th) * rr + jx);
          const sy = Math.round(gy + Math.sin(th) * rr * 0.42 + jy);
          if (sy < 0 || sy >= h) continue;
          const o = (sy * w + ((sx % w) + w) % w) * 4;
          const fall = (1 - t) * 0.5;
          data[o] = Math.min(255, data[o] + tint[0] * 90 * fall);
          data[o + 1] = Math.min(255, data[o + 1] + tint[1] * 90 * fall);
          data[o + 2] = Math.min(255, data[o + 2] + tint[2] * 90 * fall);
        }
      }
    }

    const t = texFromRGBA(data, w, h, true);
    t.mapping = THREE.EquirectangularReflectionMapping;
    return t;
  }

  function applySky() {
    if (V.scene.background && V.scene.background.isTexture) V.scene.background.dispose();
    if (S.customBg) {
      // Treated as an equirectangular panorama, same as the generated skies.
      S.customBg.mapping = THREE.EquirectangularReflectionMapping;
      S.customBg.encoding = THREE.sRGBEncoding;
      V.scene.background = S.customBg;
      return;
    }
    if (S.sky === "starfield") {
      // Points only, on a plain dark ground.
      V.scene.background = new THREE.Color(0x03050e);
    } else {
      V.scene.background = makeSkyTexture(S.seed, S.sky);
    }
  }

  function makeStarfield() {
    const n = 2600, pos = new Float32Array(n * 3), col = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      // Even shell placement, then pushed far out so it reads as a backdrop.
      const u = Math.random() * 2 - 1, th = Math.random() * Math.PI * 2;
      const r = Math.sqrt(1 - u * u), d = 60 + Math.random() * 60;
      pos[i * 3] = r * Math.cos(th) * d;
      pos[i * 3 + 1] = u * d;
      pos[i * 3 + 2] = r * Math.sin(th) * d;
      const warm = Math.random();
      const b = 0.55 + Math.random() * 0.45;
      col[i * 3] = b; col[i * 3 + 1] = b * (0.85 + warm * 0.15); col[i * 3 + 2] = b * (0.9 + (1 - warm) * 0.1);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    g.setAttribute("color", new THREE.BufferAttribute(col, 3));
    return new THREE.Points(g, new THREE.PointsMaterial({ size: 0.42, vertexColors: true, sizeAttenuation: true }));
  }

  // Minimal orbit control. r128 ships OrbitControls as a separate file that
  // would need vendoring too; this is drag/scroll/keyboard orbit and nothing
  // else, so it is cheaper to just do it.
  //
  // Position is split into a target and a current value that eases toward it,
  // so keyboard nudges and scroll steps glide instead of snapping.
  const RING_INNER = 1.35, RING_OUTER = 2.25;
  const PHI_MIN = 0.12, PHI_MAX = Math.PI - 0.12;
  const DIST_MIN = 1.35, DIST_MAX = 14;
  const cam = {
    theta: 0.5, phi: 1.35, dist: 3.4,
    tTheta: 0.5, tPhi: 1.35, tDist: 3.4,
  };
  // The system view is two orders of magnitude further out and looks down on
  // the orbital plane rather than side-on, so it keeps its own camera state -
  // sharing one would mean every trip between the views started with the
  // camera in the wrong place.
  const sysCam = {
    theta: 0.6, phi: 0.95, dist: 16,
    tTheta: 0.6, tPhi: 0.95, tDist: 16,
  };
  const activeCam = () => (S.systemView ? sysCam : cam);
  const camLimits = () => (S.systemView ? [3.5, 90] : [DIST_MIN, DIST_MAX]);
  const held = new Set();

  function camReset() {
    if (S.systemView) {
      sysCam.tTheta = 0.6; sysCam.tPhi = 0.95; sysCam.tDist = 16;
      return;
    }
    cam.tTheta = 0.5; cam.tPhi = 1.35; cam.tDist = 3.4;
  }

  function wireOrbit(canvas) {
    let dragging = false, lx = 0, ly = 0;
    canvas.addEventListener("mousedown", (e) => { dragging = true; lx = e.clientX; ly = e.clientY; });
    window.addEventListener("mouseup", () => { dragging = false; });
    window.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      const C = activeCam();
      C.tTheta -= (e.clientX - lx) * 0.006;
      C.tPhi = Math.max(PHI_MIN, Math.min(PHI_MAX, C.tPhi - (e.clientY - ly) * 0.006));
      // Dragging should track the cursor exactly rather than lag behind it.
      C.theta = C.tTheta; C.phi = C.tPhi;
      lx = e.clientX; ly = e.clientY;
    });
    canvas.addEventListener("wheel", (e) => {
      e.preventDefault();
      const C = activeCam();
      const [lo, hi] = camLimits();
      C.tDist = Math.max(lo, Math.min(hi, C.tDist * (1 + Math.sign(e.deltaY) * 0.09)));
    }, { passive: false });

    // Held keys drive continuous motion from the render loop; handling them on
    // keydown alone would step once and then wait for the OS repeat delay.
    window.addEventListener("keydown", (e) => {
      shiftHeld = e.shiftKey;
      if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT"
          || e.target.tagName === "TEXTAREA") return;
      if (CAM_CODES.has(e.code)) { held.add(e.code); e.preventDefault(); }
    });
    window.addEventListener("keyup", (e) => { shiftHeld = e.shiftKey; held.delete(e.code); });
    // A window that loses focus mid-press never sees the keyup, which would
    // otherwise leave the camera moving by itself.
    window.addEventListener("blur", () => { held.clear(); shiftHeld = false; });
  }

  const CAM_CODES = new Set([
    "KeyW", "KeyA", "KeyS", "KeyD",
    "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
    "Equal", "Minus", "NumpadAdd", "NumpadSubtract",
  ]);
  let shiftHeld = false;

  function applyCamKeys(dt) {
    if (!held.size) return;
    const on = (...k) => k.some((x) => held.has(x));
    // Hold shift for fine movement. Worth having on the map, where lining a
    // marker up on a river mouth at high zoom is a different job from getting
    // across an ocean.
    const fine = shiftHeld ? 0.22 : 1;

    // The same keys pan and zoom the flat map as orbit the globe.
    if (S.mapView) {
      const step = 460 * dt * fine;
      if (on("KeyA", "ArrowLeft")) S.mapPanTX += step;
      if (on("KeyD", "ArrowRight")) S.mapPanTX -= step;
      if (on("KeyW", "ArrowUp")) S.mapPanTY += step;
      if (on("KeyS", "ArrowDown")) S.mapPanTY -= step;
      const mc = $("mapView");
      const rate = 1.45 * dt * fine;
      // Zoom about the middle of the view, which is what the keys should do -
      // the wheel is the one that works off the cursor.
      if (on("Equal", "NumpadAdd")) mapZoomAt(mc.width / 2, mc.height / 2, 1 + rate);
      if (on("Minus", "NumpadSubtract")) mapZoomAt(mc.width / 2, mc.height / 2, 1 / (1 + rate));
      clampMapPan();
      return;
    }

    const orbit = 1.7 * dt * fine;      // radians/sec
    const zoom = 1.5 * dt * fine;
    const C = activeCam();
    const [lo, hi] = camLimits();

    if (on("KeyA", "ArrowLeft")) C.tTheta -= orbit;
    if (on("KeyD", "ArrowRight")) C.tTheta += orbit;
    if (on("KeyW", "ArrowUp")) C.tPhi = Math.max(PHI_MIN, C.tPhi - orbit);
    if (on("KeyS", "ArrowDown")) C.tPhi = Math.min(PHI_MAX, C.tPhi + orbit);
    if (on("Equal", "NumpadAdd")) C.tDist = Math.max(lo, C.tDist * (1 - zoom));
    if (on("Minus", "NumpadSubtract")) C.tDist = Math.min(hi, C.tDist * (1 + zoom));
  }

  function resize() {
    const el = $("view").parentElement;
    const w = el.clientWidth, h = el.clientHeight;
    if (!w || !h) return;
    V.renderer.setSize(w, h, false);
    if (S.mapView) {
      const mc = $("mapView");
      mc.width = w; mc.height = h;
      S.mapBase = null;
      paintMap();
    }
    V.camera.aspect = w / h;
    V.camera.updateProjectionMatrix();
    if (SYS.camera) {
      SYS.camera.aspect = w / h;
      SYS.camera.updateProjectionMatrix();
    }
  }

  let lastT = 0;
  function tick(now) {
    requestAnimationFrame(tick);
    // Seconds since the previous frame, clamped so a stall (or a backgrounded
    // window resuming) cannot teleport the camera on the next frame.
    const dt = lastT ? Math.min((now - lastT) / 1000, 0.05) : 0.016;
    lastT = now;

    // In map view the 3D canvas is hidden, so rendering it is pure waste.
    if (S.mapView) {
      applyCamKeys(dt);
      stepMap(dt);
      return;
    }

    if (S.spin) {
      V.planet.rotation.y += 0.07 * dt;
      // Water is locked to the surface - it is the same body of water sitting
      // in the same basins, so any drift between them shears the coastlines.
      V.water.rotation.y = V.planet.rotation.y;
      V.clouds.rotation.y += 0.10 * dt;   // slight lead, so weather drifts over the ground
    }

    // Moons orbit their own inclined pivots and tide-lock slowly.
    if (V.moons) {
      for (const m of V.moons) {
        m.phase += m.speed * dt;
        m.mesh.position.set(Math.cos(m.phase) * m.dist, 0, Math.sin(m.phase) * m.dist);
        m.mesh.rotation.y += m.spin * dt;
      }
    }

    applyCamKeys(dt);
    // Exponential ease toward the target, frame-rate independent.
    const k = 1 - Math.pow(0.0015, dt);
    const C = activeCam();
    C.theta += (C.tTheta - C.theta) * k;
    C.phi += (C.tPhi - C.phi) * k;
    C.dist += (C.tDist - C.dist) * k;

    if (S.systemView) {
      stepSystem(dt);
      SYS.camera.position.set(
        Math.sin(C.phi) * Math.cos(C.theta) * C.dist,
        Math.cos(C.phi) * C.dist,
        Math.sin(C.phi) * Math.sin(C.theta) * C.dist
      );
      SYS.camera.lookAt(0, 0, 0);
      V.renderer.render(SYS.scene, SYS.camera);
      return;
    }

    V.camera.position.set(
      Math.sin(C.phi) * Math.cos(C.theta) * C.dist,
      Math.cos(C.phi) * C.dist,
      Math.sin(C.phi) * Math.sin(C.theta) * C.dist
    );
    V.camera.lookAt(0, 0, 0);
    V.atmoMat.uniforms.uSun.value.copy(V.sun.position).normalize();
    V.ringMat.uniforms.uSun.value.copy(V.sun.position).normalize();
    V.waterMat.uniforms.uSun.value.copy(V.sun.position).normalize();
    V.waterMat.uniforms.uNightLift.value = S.nightLift;
    V.cloudMat.uniforms.uSun.value.copy(V.sun.position).normalize();
    V.cloudMat.uniforms.uNightLift.value = S.nightLift;
    if (V.cloudMat.uniforms.uHur.value > 0) V.cloudMat.uniforms.uHurSpin.value += dt * 0.85;

    // The shadow march works in the planet's own frame, so the sun vector has
    // to be pulled back through the planet's rotation each frame - otherwise
    // shadows stay locked to the mesh and spin with the terrain.
    const psh = V.planet.material.userData.shader;
    if (psh) {
      _sunObj.copy(V.sun.position).normalize();
      _invM.copy(V.planet.matrixWorld).invert();
      _sunObj.transformDirection(_invM);
      psh.uniforms.uSunObj.value.copy(_sunObj);
    }
    V.renderer.render(V.scene, V.camera);
  }

  // ---------------------------------------------------------------
  // Texture helpers
  // ---------------------------------------------------------------
  function texFromRGBA(data, w, h, srgb) {
    const t = new THREE.DataTexture(data, w, h, THREE.RGBAFormat);
    t.wrapS = THREE.RepeatWrapping;
    t.wrapT = THREE.ClampToEdgeWrapping;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.magFilter = THREE.LinearFilter;
    t.generateMipmaps = true;   // without mipmaps the poles alias into white fizz
    if (srgb) t.encoding = THREE.sRGBEncoding;
    t.needsUpdate = true;
    return t;
  }

  function makeCloudTexture(seed, coverage, tint, weather) {
    const w = 512, h = 256;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      const lat = (0.5 - y / h) * Math.PI;
      const cl = Math.cos(lat), sl = Math.sin(lat);
      for (let x = 0; x < w; x++) {
        const lon = (x / w) * Math.PI * 2 - Math.PI;
        const px = cl * Math.cos(lon), py = sl, pz = cl * Math.sin(lon);
        let v = fbm3(px * 2.6, py * 2.6, pz * 2.6, seed + 3300, 5);
        // Banding: real weather organises into latitude belts.
        v *= 0.75 + 0.25 * Math.abs(Math.cos(lat * 3.0));
        if (weather === "stormy") {
          // Discrete convective cells rather than a uniformly thicker haze -
          // simply raising coverage just greys the whole planet out.
          const cell = 1 - smoothstep(0, 0.30, NS.noise.worley3(px * 6, py * 6, pz * 6, seed + 3350, 0));
          v = clamp01(v + cell * 0.55);
        }
        const a = clamp01((v - (1 - coverage) * 0.85) * 3.2);
        const o = (y * w + x) * 4;
        data[o] = tint[0] * 255; data[o + 1] = tint[1] * 255; data[o + 2] = tint[2] * 255;
        data[o + 3] = a * 255;
      }
    }
    return texFromRGBA(data, w, h, true);
  }

  // Ring systems are not a smooth gradient - they are thousands of narrow
  // ringlets at wildly different densities, punctuated by a few hard gaps
  // swept clean by shepherd moons. A single low-frequency noise band (the
  // first attempt here) just reads as a muddy smear, so this stacks several
  // octaves of *sharpened* noise to get discrete ringlets, then cuts real
  // divisions through them.
  const RING_STYLES = {
    classic: { warm: [0.86, 0.78, 0.62], cool: [0.62, 0.55, 0.44], density: 1.0, sharp: 1.0 },
    icy:     { warm: [0.93, 0.97, 1.00], cool: [0.66, 0.79, 0.92], density: 0.85, sharp: 1.25 },
    crystal: { warm: [0.88, 0.80, 1.00], cool: [0.55, 0.48, 0.88], density: 0.8, sharp: 1.5 },
    debris:  { warm: [0.62, 0.57, 0.50], cool: [0.34, 0.31, 0.28], density: 1.15, sharp: 0.7 },
  };

  function makeRingTexture(seed, style) {
    const w = 2048;                       // fine ringlets need the resolution
    const data = new Uint8ClampedArray(w * 4);
    const P = RING_STYLES[style] || RING_STYLES.classic;

    // Divisions as [centre, halfWidth]. The wide one stands in for Cassini.
    const gaps = [[0.09, 0.012], [0.31, 0.030], [0.44, 0.008], [0.62, 0.017], [0.83, 0.010]];

    for (let i = 0; i < w; i++) {
      const t = i / (w - 1);

      // Layered ringlet structure, fine detail dominating.
      let d = fbm3(t * 34, 0.5, 0.5, seed + 7700, 3) * 0.45
            + fbm3(t * 155, 1.5, 0.5, seed + 7711, 2) * 0.33
            + fbm3(t * 620, 2.5, 0.5, seed + 7722, 2) * 0.22;

      // Sharpen: push the midtones apart so bands separate instead of blur.
      d = clamp01((d - 0.5) * (1.7 * P.sharp) + 0.5);
      d = smoothstep(0.18, 0.86, d);

      // Broad radial envelope - denser through the middle of the system.
      const envelope = Math.pow(Math.sin(Math.PI * clamp01(t)), 0.42);
      let a = d * envelope * P.density;

      // Hard-edged divisions.
      for (const [g, hw] of gaps) {
        a *= smoothstep(0, 1, clamp01((Math.abs(t - g) - hw * 0.35) / (hw * 0.65)));
      }

      // Crisp inner edge, softer outer - matches how real systems terminate.
      a *= smoothstep(0.0, 0.035, t) * (1 - smoothstep(0.93, 1.0, t));

      // Denser ringlets read brighter and warmer; sparse ones are dusty.
      const c = [
        P.cool[0] + (P.warm[0] - P.cool[0]) * d,
        P.cool[1] + (P.warm[1] - P.cool[1]) * d,
        P.cool[2] + (P.warm[2] - P.cool[2]) * d,
      ];

      const o = i * 4;
      data[o] = c[0] * 255;
      data[o + 1] = c[1] * 255;
      data[o + 2] = c[2] * 255;
      data[o + 3] = clamp01(a) * 255;
    }
    const t = texFromRGBA(data, w, 1, true);
    t.anisotropy = V.maxAniso || 1;   // rings are viewed at extreme grazing angles
    return t;
  }

  // ---------------------------------------------------------------
  // Generation
  // ---------------------------------------------------------------
  async function regenerate(reason) {
    if (S.busy) return;
    S.busy = true;
    const p = S.preset;
    setStatus(`Generating ${p.display_name}…`, true);
    setProgress(0);
    $("subtitle").textContent = `${p.display_name} · generating…`;

    const t0 = performance.now();
    const isGas = NS.GAS_FAMILIES.has(p.base_key);
    const res = await NS.bake({
      preset: p, seed: S.seed,
      width: S.detail, height: S.detail / 2,
      onProgress: (f) => setProgress(Math.round(f * 100)),
    });

    const w = res.width, h = res.height;
    const mat = V.planet.material;
    for (const k of ["map", "normalMap", "roughnessMap", "emissiveMap", "displacementMap"]) {
      if (mat[k]) mat[k].dispose();
    }
    mat.map = texFromRGBA(res.color, w, h, true);
    mat.normalMap = texFromRGBA(res.normal, w, h, false);
    mat.roughnessMap = texFromRGBA(res.roughness, w, h, false);
    mat.emissiveMap = texFromRGBA(res.emissive, w, h, true);
    mat.displacementMap = texFromRGBA(res.elevation, w, h, false);
    mat.emissive = new THREE.Color(0xffffff);
    mat.emissiveIntensity = 1.0;
    // A gas giant is a cloud deck, not a landscape: displacing the sphere by
    // the band pattern would emboss weather into the planet's silhouette. All
    // of its relief lives in the normal map instead.
    mat.displacementScale = isGas ? 0 : 0.092;
    // Sea level should sit at radius 1.0, so bias the displacement by the
    // resolved ocean cut rather than an arbitrary constant.
    mat.displacementBias = isGas ? 0 : -res.oceanCut * 0.092;
    // Pushed up so the per-biome micro-relief actually catches light - it is
    // only in the normal map, so this is the only place it can show. Cloud
    // bands want a gentler hand; at terrain strength they read as corrugation.
    mat.normalScale = new THREE.Vector2(isGas ? 0.85 : 1.45, isGas ? 0.85 : 1.45);
    mat.roughness = 1.0;
    mat.metalness = p.base_key === "metallic" ? 0.55 : 0.0;
    mat.needsUpdate = true;

    const psh0 = mat.userData.shader;
    if (psh0) {
      psh0.uniforms.uElevMap.value = mat.displacementMap;
      psh0.uniforms.uDisp.value = mat.displacementScale;
    }

    // Water shell shares the planet's elevation map so it knows exactly how
    // deep the seabed is beneath every point of its surface.
    V.waterMat.uniforms.uElev.value = mat.displacementMap;
    V.waterMat.uniforms.uSea.value = res.oceanCut;
    V.waterMat.uniforms.uDeep.value.setRGB(...p.ocean_color);
    // Shallows are the same water, just far less of it in the way.
    V.waterMat.uniforms.uShallow.value.setRGB(
      Math.min(1, p.ocean_color[0] * 1.9 + 0.16),
      Math.min(1, p.ocean_color[1] * 1.7 + 0.34),
      Math.min(1, p.ocean_color[2] * 1.3 + 0.30)
    );
    V.waterMat.uniforms.uDensity.value = S.waterDensity;
    V.waterMat.uniforms.uRipple.value = S.waves;
    V.water.visible = !isGas && p.ocean_pct > 0.5;
    buildMoons();
    applySky();   // the backdrop is seeded too, so it follows a new world

    const prevCloud = V.cloudMat.uniforms.uMap.value;
    if (prevCloud) prevCloud.dispose();
    // Stormy weather thickens and roughens the deck; hurricane keeps a normal
    // deck and adds the live spiral on top of it.
    const wx = { clear: 0.35, scattered: 0.85, stormy: 1.35, hurricane: 1.0 }[S.weather] ?? 1.0;
    const cov = clamp01(S.clouds * wx);
    // The banded deck *is* the visible surface of a gas giant, so a second
    // cloud shell over the top of it just fogs the bands it is meant to be.
    V.clouds.visible = !isGas && (cov > 0.01 || S.weather === "hurricane");
    V.cloudMat.uniforms.uMap.value = makeCloudTexture(S.seed, cov, p.cloud_color, S.weather);
    V.cloudMat.uniforms.uTint.value.setRGB(...p.cloud_color);
    V.cloudMat.uniforms.uHur.value = S.weather === "hurricane" ? 1.0 : 0.0;
    if (S.weather === "hurricane") {
      // Park it at a plausible tropical latitude rather than dead centre.
      const rnd = Math.abs(Math.sin(S.seed * 0.7913));
      V.cloudMat.uniforms.uHurCentre.value.set(rnd, 0.5 + (rnd - 0.5) * 0.45);
    }

    V.atmo.visible = !p.no_atmo;
    V.atmoMat.uniforms.uInner.value.setRGB(...p.atm_inner);
    V.atmoMat.uniforms.uOuter.value.setRGB(...p.atm_outer);
    V.sun.intensity = p.sun_intensity;

    // Kept so the flat map can be drawn without touching the GPU.
    S.lastMaps = {
      color: res.color, elevation: res.elevation, width: w, height: h,
      oceanCut: res.oceanCut, density: S.waterDensity,
      shallow: [
        Math.min(1, p.ocean_color[0] * 1.9 + 0.16),
        Math.min(1, p.ocean_color[1] * 1.7 + 0.34),
        Math.min(1, p.ocean_color[2] * 1.3 + 0.30),
      ],
      deep: p.ocean_color.slice(),
    };
    S.stats = res.stats;
    // No extra memory: the DataTextures uploaded above hold references to
    // these same arrays, so keeping the result is a pointer, not a copy. It is
    // what lets the map set be exported without re-baking the planet.
    S.lastBake = res;
    S.opts = res.opts;
    S.th = res.th;
    // Seed lives on the stage badge only - repeating it in the subtitle was
    // redundant, so the subtitle carries the readout that actually changes.
    const summary = isGas
      ? `${p.display_name} · ${p.band_count || 9} bands · ${res.stats.tempC}°C cloud tops`
      : `${p.display_name} · ${res.stats.oceanPct}% ocean · ${res.stats.icePct}% ice · ${res.stats.tempC}°C`;
    $("subtitle").textContent = summary;
    $("seedInput").value = String(S.seed);
    $("dimLabel").textContent = `${w}×${h}`;
    // Draw the finished planet immediately instead of waiting on the next
    // animation frame: rAF is suspended while the window is hidden or
    // occluded, which would otherwise leave a stale untextured sphere on
    // screen until the user happened to focus the window again.
    V.renderer.render(V.scene, V.camera);
    hideProgress();
    const info = NS.bakeInfo();
    setStatus(`${p.display_name} · ${((performance.now() - t0) / 1000).toFixed(1)}s`
              + (info.parallel ? ` · ${info.workers} threads` : ""));
    S.busy = false;
    renderSide();   // refresh the readout tiles with the new stats
    Backend.setState({ preset: p.key, seed: S.seed, detail: S.detail, spin: S.spin, system: S.system });
  }

  // Sliders fire continuously; a full bake per event would queue for minutes.
  function scheduleRegen() {
    clearTimeout(S.dirty);
    S.dirty = setTimeout(() => regenerate("param"), 260);
  }

  // ---------------------------------------------------------------
  // UI
  // ---------------------------------------------------------------
  // Built-ins plus anything the user has saved. Custom worlds are ordinary
  // presets with `custom: true`, so every code path that handles a built-in
  // handles them too.
  function allPresets() {
    return NS.PRESETS.concat(Object.values(S.custom || {}));
  }
  function presetByKey(key) {
    return (S.custom && S.custom[key]) || NS.PRESET_BY_KEY[key];
  }

  // ---------------------------------------------------------------
  // Undo
  // ---------------------------------------------------------------
  // Sliders write straight onto the working preset, so until now one drag on a
  // built-in world was unrecoverable: the only way back was to re-pick it from
  // the rail and lose every other change with it. A snapshot is one preset
  // object and a dozen scene numbers, so the stack is cheap enough to keep
  // deep and to compare whole.
  const HISTORY_MAX = 50;

  function snapshot() {
    return {
      preset: JSON.parse(JSON.stringify(S.preset)),
      seed: S.seed, detail: S.detail, clouds: S.clouds, weather: S.weather,
      rings: S.rings, ringStyle: S.ringStyle || "classic", sky: S.sky,
      sunAngle: S.sunAngle, nightLift: S.nightLift, exposure: S.exposure,
      waterDensity: S.waterDensity, waves: S.waves,
    };
  }

  // Everything the generator actually reads. Two states with the same
  // signature look identical to the bake, so restoring between them is a
  // matter of moving lights and uniforms rather than re-baking the planet.
  function bakeSig(sn) {
    return JSON.stringify([sn.preset, sn.seed, sn.detail, sn.clouds, sn.weather]);
  }

  function pushHistory() {
    if (!S.preset) return;
    const sn = snapshot();
    const top = S.history[S.history.length - 1];
    // A click that changed nothing, or a slider returned to where it started,
    // would otherwise need two undos to get past.
    if (top && JSON.stringify(top) === JSON.stringify(sn)) return;
    S.history.push(sn);
    if (S.history.length > HISTORY_MAX) S.history.shift();
  }

  // Push everything that is not baked into the scene. Called after an undo and
  // whenever a snapshot is restored wholesale.
  function applyLive() {
    setSunAngle(S.sunAngle);
    V.ambient.intensity = 0.02 + S.nightLift * 0.5;
    V.renderer.toneMappingExposure = S.exposure;
    V.waterMat.uniforms.uDensity.value = S.waterDensity;
    V.waterMat.uniforms.uRipple.value = S.waves;
    V.sun.intensity = S.preset.sun_intensity;
    V.atmo.visible = !S.preset.no_atmo;
    applyTilt();
    applyRings();
    applySky();
  }

  function applySnapshot(sn) {
    const before = bakeSig(snapshot());
    S.preset = JSON.parse(JSON.stringify(sn.preset));
    S.seed = sn.seed;
    S.detail = sn.detail;
    S.clouds = sn.clouds;
    S.weather = sn.weather;
    S.rings = sn.rings;
    S.ringStyle = sn.ringStyle;
    S.sky = sn.sky;
    S.sunAngle = sn.sunAngle;
    S.nightLift = sn.nightLift;
    S.exposure = sn.exposure;
    S.waterDensity = sn.waterDensity;
    S.waves = sn.waves;
    $("detail").value = String(S.detail);
    $("seedInput").value = String(S.seed);
    applyLive();
    buildMoons();
    renderRail();
    renderSide();
    // Only rebake when something the generator reads actually moved. Undoing a
    // sun-angle drag should cost nothing but a redraw.
    if (bakeSig(sn) !== before) regenerate("undo");
  }

  function undo() {
    if (S.busy) return;
    const sn = S.history.pop();
    if (!sn) { toast("Nothing to undo", "err"); return; }
    applySnapshot(sn);
    toast("Undone");
  }

  // ---------------------------------------------------------------
  // Categories
  // ---------------------------------------------------------------
  // Every world carries one, and any of them can be reassigned - built-ins
  // included - because the override map is what the rail actually reads. That
  // is what makes a category you invent behave exactly like one that shipped.
  const BUILTIN_CATEGORIES = ["Terrestrial", "Arid", "Frozen", "Hostile", "Airless", "Gas giant"];
  const UNCATEGORISED = "Uncategorised";

  function presetCategory(p) {
    return (S.categories && S.categories[p.key]) || p.category || UNCATEGORISED;
  }

  // Shipped categories first, in a deliberate order, then anything the user
  // has invented, alphabetically, so new ones do not shuffle the familiar ones
  // around every time one is added.
  function allCategories() {
    const counts = new Map();
    for (const p of allPresets()) {
      const c = presetCategory(p);
      counts.set(c, (counts.get(c) || 0) + 1);
    }
    const ordered = [];
    for (const c of BUILTIN_CATEGORIES) if (counts.has(c)) ordered.push(c);
    const rest = [...counts.keys()].filter((c) => !BUILTIN_CATEGORIES.includes(c)).sort();
    return { list: ordered.concat(rest), counts };
  }

  function setWorldCategory(key, name) {
    const clean = String(name || "").trim().slice(0, 32);
    if (clean) S.categories[key] = clean;
    else delete S.categories[key];
    // Open wherever the world just went, so it does not appear to vanish.
    S.openCats[clean || UNCATEGORISED] = true;
    Backend.setState({ categories: S.categories, openCats: S.openCats });
    renderRail();
    renderSide();
  }

  // A group with no explicit state follows the selection: the one holding the
  // world you are looking at is open and the rest are shut, which is the only
  // default that does not just reproduce the old flat list.
  function isCatOpen(cat) {
    if (S.openCats && Object.prototype.hasOwnProperty.call(S.openCats, cat)) {
      return !!S.openCats[cat];
    }
    return S.preset ? presetCategory(S.preset) === cat : false;
  }

  function toggleCat(cat) {
    S.openCats[cat] = !isCatOpen(cat);
    Backend.setState({ openCats: S.openCats });
    renderRail();
  }

  function categoryRow(p) {
    const wrap = document.createElement("div");
    wrap.className = "field";
    wrap.innerHTML = `<div class="field-head"><span>Category</span></div>
                      <input class="cat-input" list="catList" spellcheck="false"
                             placeholder="${UNCATEGORISED}">
                      <datalist id="catList"></datalist>`;
    const input = wrap.querySelector(".cat-input");
    input.value = presetCategory(p);
    const dl = wrap.querySelector("#catList");
    for (const c of allCategories().list) {
      const o = document.createElement("option");
      o.value = c;
      dl.appendChild(o);
    }
    const commit = () => {
      if (input.value.trim() === presetCategory(p)) return;
      setWorldCategory(p.key, input.value);
      toast(input.value.trim() ? `Filed under “${input.value.trim()}”` : "Category cleared");
    };
    input.addEventListener("change", commit);
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") input.blur(); });
    return wrap;
  }

  const CAT_COLOR = (key) => {
    const p = presetByKey(key);
    return toRGBHex(p ? p.plains_color : [0.5, 0.5, 0.5]);
  };

  const caretSvg = (cls) =>
    `<svg class="${cls}" viewBox="0 0 8 10" fill="currentColor"><path d="M0 0l8 5-8 5z"/></svg>`;

  function renderRail() {
    const rail = $("presetRail");
    const { list, counts } = allCategories();

    // Group the worlds once rather than filtering the whole list per category.
    const byCat = new Map();
    for (const p of allPresets()) {
      const c = presetCategory(p);
      if (!byCat.has(c)) byCat.set(c, []);
      byCat.get(c).push(p);
    }

    rail.innerHTML = "";
    for (const cat of list) {
      const open = isCatOpen(cat);
      const head = document.createElement("button");
      head.className = "cat-head" + (open ? " open" : "");
      head.type = "button";
      head.setAttribute("aria-expanded", open ? "true" : "false");
      head.innerHTML = caretSvg("cat-caret") +
        `<span class="cat-name"></span><span class="count"></span>`;
      head.querySelector(".cat-name").textContent = cat;
      head.querySelector(".count").textContent = counts.get(cat);
      head.onclick = () => toggleCat(cat);
      rail.appendChild(head);
      if (!open) continue;

      const group = document.createElement("div");
      group.className = "cat-group";
      for (const p of byCat.get(cat)) group.appendChild(railItem(p));
      rail.appendChild(group);
    }
  }

  function railItem(p) {
    const b = document.createElement("button");
    b.className = "rail-item" + (S.preset && S.preset.key === p.key ? " on" : "");
    b.innerHTML = `<span class="rail-dot" style="background:${CAT_COLOR(p.key)}"></span><span></span>` +
      (p.custom ? `<span class="rail-del" title="Delete this world">×</span>` : "");
    b.querySelectorAll("span")[1].textContent = p.display_name;
    b.onclick = (ev) => {
      if (ev.target.closest(".rail-del")) {
        if (!confirm(`Delete “${p.display_name}”?`)) return;
        Backend.deletePreset(p.key).then((r) => {
          S.custom = (r && r.custom) || {};
          if (S.preset.key === p.key) S.preset = JSON.parse(JSON.stringify(NS.PRESET_BY_KEY.earth));
          renderRail(); renderSide(); regenerate("delete");
          toast("World deleted");
        });
        return;
      }
      pushHistory();
      // Copy so slider edits never mutate the shared preset table.
      S.preset = JSON.parse(JSON.stringify(presetByKey(p.key)));
      S.clouds = S.preset.cloud_coverage;
      // A saved world carries the seed it was saved with, so it comes back as
      // the planet you saved. The built-ins carry none - they are recipes
      // rather than places, and keeping the current seed lets you compare two
      // of them on the same terrain.
      if (S.preset.seed !== undefined) S.seed = S.preset.seed;
      // A world can bring its own ring system, which is how a gas giant
      // arrives already wearing the rings it ought to have.
      if (S.preset.rings !== undefined) {
        S.rings = S.preset.rings;
        S.ringStyle = S.preset.ring_style || "classic";
      }
      applyTilt(); applyRings(); renderRail(); renderSide(); regenerate("preset");
    };
    return b;
  }

  function slider(label, value, min, max, unit, onInput) {
    const wrap = document.createElement("div");
    wrap.className = "field";
    wrap.innerHTML = `<div class="field-head"><span></span><span class="val"></span></div>
                      <input type="range" min="${min}" max="${max}" step="1">`;
    wrap.querySelector("span").textContent = label;
    const val = wrap.querySelector(".val");
    const input = wrap.querySelector("input");
    input.value = value;
    val.textContent = Math.round(value) + unit;
    // Captured on the way in, not on the way out: by the time a range input
    // fires `change` the old value is already gone, so the snapshot has to be
    // taken as the drag begins.
    input.addEventListener("pointerdown", pushHistory);
    input.addEventListener("keydown", (e) => {
      if (e.key.startsWith("Arrow") || e.key === "Home" || e.key === "End") pushHistory();
    });
    input.addEventListener("input", () => {
      val.textContent = input.value + unit;
      onInput(parseFloat(input.value));
    });
    return wrap;
  }

  function swatch(label, key) {
    const row = document.createElement("div");
    row.className = "swatch-row";
    row.innerHTML = `<span></span><input type="color">`;
    row.querySelector("span").textContent = label;
    const input = row.querySelector("input");
    input.value = toRGBHex(S.preset[key] || [0.5, 0.5, 0.5]);
    input.addEventListener("pointerdown", pushHistory);
    input.addEventListener("input", () => {
      S.preset[key] = fromRGBHex(input.value);
      scheduleRegen();
    });
    return row;
  }

  function toggle(label, value, onChange) {
    const row = document.createElement("div");
    row.className = "toggle-row" + (value ? " on" : "");
    row.innerHTML = `<span></span><span class="toggle-pip"></span>`;
    row.querySelector("span").textContent = label;
    row.onclick = () => { pushHistory(); onChange(!value); };
    return row;
  }

  function segmented(label, options, current, onPick) {
    const wrap = document.createElement("div");
    wrap.className = "field";
    wrap.innerHTML = `<div class="field-head"><span></span></div><div class="seg"></div>`;
    wrap.querySelector("span").textContent = label;
    const seg = wrap.querySelector(".seg");
    for (const [val, txt] of options) {
      const b = document.createElement("button");
      b.className = "seg-btn" + (current === val ? " on" : "");
      b.textContent = txt;
      b.onclick = () => { if (val !== current) pushHistory(); onPick(val); };
      seg.appendChild(b);
    }
    return wrap;
  }

  // ---------------------------------------------------------------
  // Share codes
  // ---------------------------------------------------------------
  // A whole planet is just its preset, seed and the handful of numbers the
  // sliders drive, so a code carrying those reproduces it exactly on another
  // machine. Base64 of a compact field list, matching the spirit of the Godot
  // version's share tab.
  //
  // Fields are append-only and readers take whatever is present, so a code
  // written by an older build still loads and simply leaves the parameters it
  // never knew about at the base preset's values.
  const CODE_FIELDS = ["ocean_pct", "ice_pct", "mountain_pct", "snow_pct",
                       "temp_bias", "moist_bias", "axial_tilt_deg",
                       "band_count", "spot_lat", "sun_intensity"];
  const CODE_MIN_FIELDS = 7;
  // The booleans, packed into one trailing number rather than four more
  // colon-separated slots.
  const CODE_FLAGS = [
    ["city_lights", 1, false],
    ["lava_glow", 2, false],
    ["no_atmo", 4, false],
    // Stored inverted: great_spot defaults to on, so the bit means "off" and
    // an absent flags field leaves it on, which is what an old code wants.
    ["great_spot", 8, true],
  ];

  function makeShareCode() {
    const p = S.preset;
    const nums = CODE_FIELDS.map((k) => Math.round((p[k] ?? 0) * 100) / 100);
    let flags = 0;
    for (const [key, bit, inverted] of CODE_FLAGS) {
      const on = inverted ? p[key] === false : !!p[key];
      if (on) flags |= bit;
    }
    const payload = [p.key, S.seed, Math.round(S.clouds * 100), ...nums, flags].join(":");
    // btoa is latin1-only; preset keys are ascii so this is safe here.
    return btoa(payload).replace(/=+$/, "");
  }

  function applyShareCode(raw) {
    const code = (raw || "").trim();
    if (!code) return false;
    let parts;
    try {
      parts = atob(code + "===".slice((code.length + 3) % 4)).split(":");
    } catch {
      return false;
    }
    if (parts.length < 3 + CODE_MIN_FIELDS) return false;
    const base = presetByKey(parts[0]);
    if (!base) return false;

    const seed = parseInt(parts[1], 10);
    const clouds = parseFloat(parts[2]);
    if (!Number.isFinite(seed) || !Number.isFinite(clouds)) return false;

    const p = JSON.parse(JSON.stringify(base));
    // The original layout ended at the seventh numeric field. Everything since
    // appends fields and carries a flags word as the last element, so a code
    // no longer than the original has no flags to read - reading one anyway
    // would take its axial tilt for a bitfield and set three booleans from it.
    const hasFlags = parts.length > 3 + CODE_MIN_FIELDS;
    const numCount = Math.min(CODE_FIELDS.length, parts.length - 3 - (hasFlags ? 1 : 0));
    for (let i = 0; i < numCount; i++) {
      const v = parseFloat(parts[3 + i]);
      if (Number.isFinite(v)) p[CODE_FIELDS[i]] = v;
    }
    if (hasFlags) {
      const flags = parseInt(parts[parts.length - 1], 10);
      if (Number.isFinite(flags)) {
        for (const [key, bit, inverted] of CODE_FLAGS) {
          p[key] = inverted ? !(flags & bit) : !!(flags & bit);
        }
      }
    }
    if (p.rings !== undefined) {
      S.rings = p.rings;
      S.ringStyle = p.ring_style || "classic";
    }
    S.preset = p;
    S.seed = seed;
    S.clouds = clamp01(clouds / 100);
    return true;
  }

  function shareRow() {
    const wrap = document.createElement("div");
    wrap.className = "field";
    wrap.innerHTML = `
      <div class="field-head"><span>This planet's code</span></div>
      <input class="code-input" id="codeOut" readonly spellcheck="false">
      <div class="seg" style="margin-top:2px">
        <button class="seg-btn" id="codeCopy">Copy</button>
        <button class="seg-btn" id="codePaste">Load from clipboard</button>
      </div>`;
    const out = wrap.querySelector("#codeOut");
    out.value = makeShareCode();
    out.onclick = () => out.select();

    wrap.querySelector("#codeCopy").onclick = async () => {
      out.select();
      try {
        await navigator.clipboard.writeText(out.value);
        toast("Code copied");
      } catch {
        // Clipboard API is unavailable over file:// in some webviews; the
        // text is selected either way so ⌘C still works.
        toast("Press ⌘C to copy", "err");
      }
    };
    wrap.querySelector("#codePaste").onclick = async () => {
      let text = "";
      try { text = await navigator.clipboard.readText(); } catch { /* fall through */ }
      if (!text) { toast("Clipboard unavailable — paste into the box", "err"); out.readOnly = false; out.focus(); return; }
      if (applyShareCode(text)) { renderRail(); renderSide(); regenerate("code"); toast("Planet loaded"); }
      else toast("That code is not valid", "err");
    };
    // Typing/pasting directly into the field and pressing Enter also works.
    out.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      if (applyShareCode(out.value)) { renderRail(); renderSide(); regenerate("code"); toast("Planet loaded"); }
      else toast("That code is not valid", "err");
    });
    out.addEventListener("dblclick", () => { out.readOnly = false; out.value = ""; out.focus(); });
    return wrap;
  }

  async function saveWorld(update) {
    const p = S.preset;
    const name = (prompt(update ? "Rename this world" : "Name this world",
                         update ? p.display_name : p.display_name + " variant") || "").trim();
    if (!name) return;
    const copy = JSON.parse(JSON.stringify(p));
    copy.display_name = name;
    copy.custom = true;
    // Reuse the key when updating so the entry is replaced rather than
    // duplicated; otherwise mint one that cannot collide with a built-in.
    copy.key = update && p.key.startsWith("user_")
      ? p.key
      : "user_" + name.toLowerCase().replace(/[^a-z0-9]+/g, "_") + "_" + Date.now().toString(36);
    // The saved world keeps its cloud cover too, which lives outside the
    // preset in normal use.
    copy.cloud_coverage = S.clouds;
    // And its seed. Without this a saved world stored every slider and colour
    // but not the one number that decides where the continents actually are,
    // so reopening it gave a different planet wearing the same settings.
    copy.seed = S.seed;
    // And its category, so a copy shared or exported carries its own filing
    // rather than depending on this machine's override map.
    copy.category = update ? presetCategory(p) : "My worlds";

    const r = await Backend.savePreset(copy.key, copy);
    if (!r || !r.ok) { toast((r && r.error) || "Could not save", "err"); return; }
    S.custom = r.custom || {};
    S.preset = copy;
    S.categories[copy.key] = copy.category;
    Backend.setState({ categories: S.categories });
    renderRail(); renderSide();
    toast(update ? "World updated" : `Saved “${name}”`);
  }

  // ---------------------------------------------------------------
  // Side panel
  // ---------------------------------------------------------------
  // Fourteen sections is more than anyone wants to scroll past to reach the
  // one they want, so each is a card that opens and shuts and remembers which
  // it was - the same idiom as the preset rail, so both columns behave alike.
  //
  // The order runs: what this world is, what it is made of, what it looks
  // like, how it is lit, the system around it, and finally keeping it.
  const PANEL_DEFAULT_OPEN = { world: true, terrain: true };

  function panelOpen(key) {
    if (S.openPanels && Object.prototype.hasOwnProperty.call(S.openPanels, key)) {
      return !!S.openPanels[key];
    }
    return !!PANEL_DEFAULT_OPEN[key];
  }

  function togglePanel(key) {
    S.openPanels[key] = !panelOpen(key);
    Backend.setState({ openPanels: S.openPanels });
    renderSide();
  }

  // `hint` says whether the controls inside rebuild the planet or take effect
  // immediately. It is the one thing about this app you cannot tell by looking
  // at a control, and it explains why some sliders pause and others do not.
  function panelSection(box, key, title, hint, build) {
    const open = panelOpen(key);
    const card = document.createElement("section");
    card.className = "panel-sec" + (open ? " open" : "");

    const head = document.createElement("button");
    head.type = "button";
    head.className = "panel-head";
    head.setAttribute("aria-expanded", open ? "true" : "false");
    head.innerHTML = caretSvg("panel-caret") +
      `<span class="panel-name"></span><span class="panel-hint"></span>`;
    head.querySelector(".panel-name").textContent = title;
    head.querySelector(".panel-hint").textContent = hint || "";
    head.onclick = () => togglePanel(key);
    card.appendChild(head);

    if (open) {
      const body = document.createElement("div");
      body.className = "panel-body";
      build(body);
      card.appendChild(body);
    }
    box.appendChild(card);
  }

  function note(text) {
    const el = document.createElement("p");
    el.className = "side-note";
    el.textContent = text;
    return el;
  }

  function caption(text) {
    const el = document.createElement("p");
    el.className = "panel-caption";
    el.textContent = text;
    return el;
  }

  function statTile(label, value) {
    const d = document.createElement("div");
    d.className = "stat";
    d.innerHTML = `<span class="stat-label"></span><span class="stat-value"></span>`;
    d.querySelector(".stat-label").textContent = label;
    d.querySelector(".stat-value").textContent = value;
    return d;
  }

  function factTile(p, label, key, unit, step) {
    const d = document.createElement("div");
    d.className = "stat stat-edit";
    d.innerHTML = `<span class="stat-label"></span>
                   <span class="stat-field"><input class="stat-input" type="number" step="${step}"><span class="stat-unit"></span></span>`;
    d.querySelector(".stat-label").textContent = label;
    d.querySelector(".stat-unit").textContent = unit;
    const inp = d.querySelector(".stat-input");
    inp.value = p[key];
    inp.addEventListener("change", () => {
      const v = parseFloat(inp.value);
      if (!Number.isFinite(v)) { inp.value = p[key]; return; }
      p[key] = key === "moons_count" ? Math.max(0, Math.min(6, Math.round(v))) : v;
      inp.value = p[key];
      if (key === "moons_count") buildMoons();   // live: no rebake needed
    });
    return d;
  }

  function renderSide() {
    const box = $("sideBody");
    // Preserve scroll position: several of these controls re-render the panel,
    // and jumping back to the top mid-adjustment is maddening.
    const scroll = box.scrollTop;
    box.innerHTML = "";
    if (!S.preset) return;
    const p = S.preset;
    const isGas = NS.GAS_FAMILIES.has(p.base_key);
    const hasOcean = !isGas && p.ocean_pct > 0.5;

    // ---- What this world is -------------------------------------------
    panelSection(box, "world", "This world", "", (b) => {
      const s = S.stats || {};
      b.appendChild(caption("Measured from the terrain"));
      const measured = document.createElement("div");
      measured.className = "stat-grid";
      for (const [label, value] of (isGas ? [
        ["Bands", String(p.band_count || 9)],
        ["Bright deck", (s.humidityPct ?? "—") + "%"],
        ["Cloud top", (s.tempC ?? "—") + "°C"],
        ["Rotation", (p.day_length_hours ?? "—") + "h"],
      ] : [
        ["Ocean", (s.oceanPct ?? "—") + "%"],
        ["Ice", (s.icePct ?? "—") + "%"],
        ["Humidity", (s.humidityPct ?? "—") + "%"],
        ["Mean temp", (s.tempC ?? "—") + "°C"],
      ])) measured.appendChild(statTile(label, value));
      b.appendChild(measured);

      // The numbers above are outputs of the terrain and cannot be typed into.
      // These are the world's own character, and they can.
      b.appendChild(caption("Fact sheet"));
      const facts = document.createElement("div");
      facts.className = "stat-grid";
      for (const [label, key, unit, step] of [
        ["Gravity", "gravity_g", "g", 0.1],
        ["Atmosphere", "atmosphere_atm", "atm", 0.1],
        ["Day", "day_length_hours", "h", 1],
        ["Mag field", "mag_field_g", "G", 0.1],
      ]) facts.appendChild(factTile(p, label, key, unit, step));
      b.appendChild(facts);
    });

    // ---- What it is made of -------------------------------------------
    if (isGas) {
      // A gas giant has no ocean, no ice line and no mountains, so the terrain
      // controls would all be dead knobs. These are what actually shape one.
      panelSection(box, "terrain", "Cloud deck", "rebakes", (b) => {
        b.appendChild(slider("Bands", p.band_count || 9, 4, 20, "", (v) => {
          p.band_count = Math.round(v); scheduleRegen();
        }));
        b.appendChild(toggle("Great spot", p.great_spot !== false, (v) => {
          p.great_spot = v; renderSide(); scheduleRegen();
        }));
        if (p.great_spot !== false) {
          b.appendChild(slider("Spot latitude",
            Math.round((p.spot_lat === undefined ? -0.34 : p.spot_lat) * 90),
            -90, 90, "°", (v) => { p.spot_lat = v / 90; scheduleRegen(); }));
        }
        b.appendChild(note("Bands narrow toward the poles, as the real jets do. The spot is a vortex sheared by the same winds that draw the belts out."));
      });
    } else {
      panelSection(box, "terrain", "Terrain", "rebakes", (b) => {
        b.appendChild(slider("Ocean", p.ocean_pct, 0, 100, "%", (v) => { p.ocean_pct = v; scheduleRegen(); }));
        b.appendChild(slider("Ice caps", p.ice_pct, 0, 100, "%", (v) => { p.ice_pct = v; scheduleRegen(); }));
        b.appendChild(slider("Mountains", p.mountain_pct, 0, 100, "%", (v) => { p.mountain_pct = v; scheduleRegen(); }));
        b.appendChild(slider("Snow line", p.snow_pct, 0, 100, "%", (v) => { p.snow_pct = v; scheduleRegen(); }));
        b.appendChild(note("True surface coverage — solved against the terrain, not guessed."));
      });
    }

    panelSection(box, "climate", "Climate", "rebakes", (b) => {
      // Quoted in degrees rather than as an abstract bias because that is the
      // unit it lands in - the readout above converts temperature on exactly
      // this scale.
      b.appendChild(slider("Temperature", Math.round(p.temp_bias * 45), -45, 45, "°", (v) => {
        p.temp_bias = v / 45; scheduleRegen();
      }));
      b.appendChild(slider("Moisture", Math.round(p.moist_bias * 100), -100, 100, "%", (v) => {
        p.moist_bias = v / 100; scheduleRegen();
      }));
      b.appendChild(note(isGas
        ? "Shifts cloud-top temperature and how much of the deck is bright zone rather than dark belt."
        : "Shifts the whole world at once: temperature moves the ice line and the snow it feeds, moisture moves the desert-to-jungle banding."));
    });

    panelSection(box, "surface", "Surface", "rebakes", (b) => {
      if (!isGas) {
        b.appendChild(toggle("City lights", !!p.city_lights, (v) => {
          p.city_lights = v; renderSide(); scheduleRegen();
        }));
      }
      b.appendChild(toggle(isGas ? "Internal heat" : "Lava glow", !!p.lava_glow, (v) => {
        p.lava_glow = v; renderSide(); scheduleRegen();
      }));
      b.appendChild(note(isGas
        ? "Heat leaking from below, brightest through the thin deep belts."
        : "City lights cluster on habitable lowland and only show on the night side. Lava glow fills the cracks and the lowest ground."));
    });

    panelSection(box, "colours", "Colours", "rebakes", (b) => {
      for (const [label, key] of (isGas ? [
        ["Zone", "plains_color"], ["Belt", "arid_color"], ["Deep cloud", "forest_color"],
        ["Polar haze", "snow_color"], ["Great spot", "spot_color"], ["Atmosphere", "atm_inner"],
      ] : [
        ["Ocean", "ocean_color"], ["Plains", "plains_color"], ["Forest", "forest_color"],
        ["Arid", "arid_color"], ["Rock", "rock_color"], ["Snow", "snow_color"],
        ["Cloud", "cloud_color"], ["Atmosphere", "atm_inner"],
      ])) b.appendChild(swatch(label, key));
    });

    // The water shell reads its depth from the elevation map already on the
    // GPU, so both of these cost nothing to change - and neither means
    // anything on a world without a sea.
    if (hasOcean) {
      panelSection(box, "water", "Water", "live", (b) => {
        b.appendChild(slider("Clarity", (12 - S.waterDensity) * 10, 0, 100, "%", (v) => {
          S.waterDensity = 12 - v / 10;
          V.waterMat.uniforms.uDensity.value = S.waterDensity;
        }));
        b.appendChild(slider("Waves", S.waves * 1000, 0, 120, "%", (v) => {
          S.waves = v / 1000;
          V.waterMat.uniforms.uRipple.value = S.waves;
        }));
        b.appendChild(note("Clear water lets the seabed show through the shallows; deep water swallows it either way."));
      });
    }

    // Skipped for gas giants: the banded deck is the surface, so there is no
    // separate cloud shell for any of this to act on.
    if (!isGas) {
      panelSection(box, "weather", "Weather", "rebakes", (b) => {
        b.appendChild(slider("Cloud cover", S.clouds * 100, 0, 100, "%", (v) => {
          S.clouds = v / 100; scheduleRegen();
        }));
        b.appendChild(segmented("Conditions", [
          ["clear", "Clear"], ["scattered", "Scattered"],
          ["stormy", "Stormy"], ["hurricane", "Hurricane"],
        ], S.weather, (v) => { S.weather = v; renderSide(); scheduleRegen(); }));
      });
    }

    // ---- How it is lit and presented ----------------------------------
    panelSection(box, "lighting", "Lighting", "live", (b) => {
      b.appendChild(slider("Sun angle", S.sunAngle, 0, 360, "°", (v) => {
        S.sunAngle = v; setSunAngle(v);
      }));
      b.appendChild(slider("Sun brightness", Math.round(p.sun_intensity * 100), 0, 300, "%", (v) => {
        p.sun_intensity = v / 100;
        V.sun.intensity = p.sun_intensity;
      }));
      b.appendChild(slider("Night side", S.nightLift * 100, 0, 100, "%", (v) => {
        S.nightLift = v / 100;
        // Ambient is the only thing lighting the umbra, so this is literally
        // how far from black the unlit hemisphere sits.
        V.ambient.intensity = 0.02 + S.nightLift * 0.5;
      }));
      b.appendChild(slider("Exposure", S.exposure * 100, 40, 200, "%", (v) => {
        S.exposure = v / 100;
        V.renderer.toneMappingExposure = S.exposure;
      }));
      b.appendChild(slider("Axial tilt", p.axial_tilt_deg, 0, 90, "°", (v) => {
        p.axial_tilt_deg = v; applyTilt();
      }));
      b.appendChild(toggle("Atmosphere", !p.no_atmo, (v) => {
        p.no_atmo = !v;
        V.atmo.visible = v;
        renderSide();
      }));
      b.appendChild(note("Axial tilt leans the whole world — the ice caps, the ring plane and the moons that orbit in it."));
    });

    panelSection(box, "rings", "Rings & moons", "live", (b) => {
      b.appendChild(segmented("Ring plane", [
        ["none", "None"], ["equatorial", "Flat"], ["tilted", "Tilted"], ["polar", "Polar"],
      ], S.rings, (v) => {
        S.rings = v;
        applyRings();
        // The moons move with the plane, and their innermost orbit depends on
        // whether there is now a ring system for them to clear.
        buildMoons();
        renderSide();
      }));
      if (S.rings !== "none") {
        b.appendChild(segmented("Style", [
          ["classic", "Classic"], ["icy", "Icy"], ["crystal", "Crystal"], ["debris", "Debris"],
        ], S.ringStyle || "classic", (v) => { S.ringStyle = v; applyRings(); renderSide(); }));
      }
      b.appendChild(slider("Moons", p.moons_count || 0, 0, 6, "", (v) => {
        p.moons_count = Math.round(v);
        buildMoons();
      }));
      b.appendChild(note("Moons orbit in the ring plane and outside the rings, which is where regular moons actually are."));
    });

    panelSection(box, "sky", "Sky", "live", (b) => {
      b.appendChild(segmented("Backdrop", [
        ["nebula", "Nebula"], ["starfield", "Stars"], ["aurora", "Aurora"],
        ["ember", "Ember"], ["galaxies", "Galaxies"], ["deep", "Deep"],
      ], S.sky, (v) => { S.sky = v; applySky(); renderSide(); }));
      const bgWrap = document.createElement("div");
      bgWrap.className = "seg";
      const bgBtn = document.createElement("button");
      bgBtn.className = "seg-btn" + (S.customBg ? " on" : "");
      bgBtn.textContent = S.customBg ? "Custom image ✓" : "Use an image…";
      bgBtn.onclick = () => $("bgFile").click();
      bgWrap.appendChild(bgBtn);
      if (S.customBg) {
        const clr = document.createElement("button");
        clr.className = "seg-btn";
        clr.textContent = "Clear";
        clr.onclick = () => { S.customBg = null; applySky(); renderSide(); };
        bgWrap.appendChild(clr);
      }
      b.appendChild(bgWrap);
    });

    // ---- The system around it -----------------------------------------
    panelSection(box, "system", "System", "", (b) => {
      b.appendChild(systemPanel());
    });

    // Only in the system view: every one of these is a change you can only
    // judge by looking at the star while you make it.
    if (S.systemView) {
      panelSection(box, "star", "Star", "live", (b) => {
        b.appendChild(starPanel());
      });
    }

    // ---- What is on it ------------------------------------------------
    panelSection(box, "places", "Places", "", (b) => {
      b.appendChild(placesPanel());
    });

    panelSection(box, "factions", "Factions", "", (b) => {
      b.appendChild(factionsPanel());
    });

    // ---- Keeping it ---------------------------------------------------
    panelSection(box, "notes", "Notes", "", (b) => {
      const lore = document.createElement("textarea");
      lore.className = "lore-box";
      lore.placeholder = "Notes on this world — history, inhabitants, why it is the way it is.";
      lore.value = p.lore || "";
      // Written straight onto the preset, so saving the world keeps the text
      // with it. No autosave to disk: an unsaved built-in should stay pristine.
      lore.addEventListener("input", () => { p.lore = lore.value; });
      b.appendChild(lore);
    });

    panelSection(box, "save", "Save & share", "", (b) => {
      b.appendChild(categoryRow(p));

      const saveBtn = document.createElement("button");
      saveBtn.className = "btn btn-sm btn-primary btn-wide";
      saveBtn.textContent = p.custom ? "Update this world" : "Save as a new world";
      saveBtn.onclick = () => saveWorld(p.custom);
      b.appendChild(saveBtn);

      const row = document.createElement("div");
      row.className = "btn-row";

      // One drag on a built-in used to be unrecoverable without re-picking the
      // world from the rail and losing everything else with it.
      const undoBtn = document.createElement("button");
      undoBtn.className = "btn btn-sm btn-ghost";
      undoBtn.textContent = "Undo";
      undoBtn.title = "Step back one change (⌘Z)";
      undoBtn.onclick = undo;
      row.appendChild(undoBtn);

      const revertBtn = document.createElement("button");
      revertBtn.className = "btn btn-sm btn-ghost";
      revertBtn.textContent = "Revert";
      revertBtn.title = "Back to this world as it ships, or as you last saved it";
      revertBtn.onclick = () => {
        const base = presetByKey(p.key);
        if (!base) { toast("No stored version of this world", "err"); return; }
        pushHistory();
        S.preset = JSON.parse(JSON.stringify(base));
        S.clouds = S.preset.cloud_coverage;
        if (S.preset.seed !== undefined) S.seed = S.preset.seed;
        if (S.preset.rings !== undefined) {
          S.rings = S.preset.rings;
          S.ringStyle = S.preset.ring_style || "classic";
        }
        applyTilt(); applyRings(); buildMoons();
        renderRail(); renderSide(); regenerate("revert");
        toast("Reverted");
      };
      row.appendChild(revertBtn);
      b.appendChild(row);

      b.appendChild(shareRow());
    });

    box.scrollTop = scroll;
  }

  function applyRings() {
    const on = S.rings !== "none";
    V.rings.visible = on;

    // The tilt of the ring plane away from the equator. Kept outside the
    // visibility check because the moons orbit in this plane too, and they are
    // there whether or not the planet has rings to show for it.
    const tilt = { equatorial: 0, tilted: 0.42, polar: Math.PI / 2 }[S.rings] ?? 0;

    // Euler order here is XYZ, so the Y rotation is applied first and the X
    // rotation second: the disc is swung by `tilt` and then laid over into the
    // equatorial plane, leaving its normal at (sin tilt, -cos tilt, 0).
    V.rings.rotation.set(Math.PI / 2, 0, 0);
    V.rings.rotation.y = tilt;

    // The same plane, expressed for a group whose orbits run in its local XZ:
    // a Z rotation of `tilt` puts its up-axis antiparallel to the ring normal,
    // which is the same plane.
    V.moonFrame.rotation.set(0, 0, tilt);

    if (!on) return;
    const prev = V.ringMat.uniforms.uMap.value;
    if (prev) prev.dispose();
    V.ringMat.uniforms.uMap.value = makeRingTexture(S.seed, S.ringStyle || "classic");
  }

  // ---------------------------------------------------------------
  // Hover probe
  // ---------------------------------------------------------------
  // What is under the cursor. Rather than storing a per-texel biome map -
  // tens of megabytes at Ultra to answer a question about one pixel - this
  // re-runs the classification for the single sample being pointed at, against
  // the same solved thresholds the visible bake used.
  const _ray = new THREE.Raycaster();
  const _ndc = new THREE.Vector2();
  let probeQueued = false;

  function hideProbe() {
    $("probeTip").classList.remove("on");
  }

  function showProbe(px, py, lat, lon) {
    if (!S.preset || !S.opts || !S.th) return hideProbe();
    const info = NS.probeAt(lat, lon, S.preset, S.seed, S.opts, S.th);
    const latDeg = lat * 180 / Math.PI, lonDeg = lon * 180 / Math.PI;
    const ns = latDeg >= 0 ? "N" : "S", ew = lonDeg >= 0 ? "E" : "W";
    const tip = $("probeTip");
    const rows = [
      `${Math.abs(latDeg).toFixed(1)}°${ns}  ${Math.abs(lonDeg).toFixed(1)}°${ew}`,
      info.elevKm === null
        ? `<b>${info.tempC}°C</b> · ${info.moistPct}% bright`
        : `<b>${info.elevKm >= 0 ? "+" : ""}${info.elevKm.toFixed(1)} km</b> · ${info.tempC}°C · ${info.moistPct}% moisture`,
    ];
    tip.innerHTML = `<span class="probe-biome"></span>${rows.join("<br>")}`;
    tip.querySelector(".probe-biome").textContent = info.biome;

    // Flip to the other side of the cursor near the right or bottom edge so
    // the readout never hangs off the viewport.
    const stage = tip.parentElement.getBoundingClientRect();
    const w = tip.offsetWidth, h = tip.offsetHeight;
    const dx = px + w + 24 > stage.width ? -(w + 12) : 12;
    const dy = py + h + 24 > stage.height ? -(h + 12) : 12;
    tip.style.transform = `translate(${px + dx}px, ${py + dy}px)`;
    tip.classList.add("on");
  }

  // Cursor -> latitude/longitude on the globe. Goes through the raycast hit's
  // own UV rather than reconstructing it from the hit position: the UV is what
  // the shader samples the maps with, so reading it back is right regardless
  // of how the sphere geometry happens to lay its texture out.
  function probeGlobe(e, rect) {
    _ndc.set(((e.clientX - rect.left) / rect.width) * 2 - 1,
             -((e.clientY - rect.top) / rect.height) * 2 + 1);
    _ray.setFromCamera(_ndc, V.camera);
    const hit = _ray.intersectObject(V.planet, false)[0];
    if (!hit || !hit.uv) return null;
    return { lat: (0.5 - hit.uv.y) * Math.PI, lon: hit.uv.x * Math.PI * 2 - Math.PI };
  }

  // Same inverse the flat map is drawn through, run backwards.
  function probeMap(e, rect) {
    const mc = $("mapView");
    const at = mapInverse(e.clientX - rect.left, e.clientY - rect.top,
                          mc.width, mc.height, S.mapZoom, S.mapPanX, S.mapPanY);
    if (!at) return null;
    return { lat: at.latDeg * Math.PI / 180, lon: at.lonDeg * Math.PI / 180 };
  }

  function wireProbe() {
    const stage = document.querySelector(".stage");
    stage.addEventListener("mousemove", (e) => {
      if (S.systemView || S.busy) return hideProbe();
      if (probeQueued) return;
      probeQueued = true;
      // One probe per frame at most: an elevation evaluation is cheap but
      // mousemove fires far faster than anything needs to be redrawn.
      requestAnimationFrame(() => {
        probeQueued = false;
        const rect = stage.getBoundingClientRect();
        const at = S.mapView ? probeMap(e, rect) : probeGlobe(e, rect);
        if (!at) return hideProbe();
        showProbe(e.clientX - rect.left, e.clientY - rect.top, at.lat, at.lon);
      });
    });
    stage.addEventListener("mouseleave", hideProbe);
    stage.addEventListener("mousedown", hideProbe);
  }

  // ---------------------------------------------------------------
  // Export
  // ---------------------------------------------------------------
  // A map is already a block of RGBA bytes at a known size, so the shortest
  // path to a PNG is to put it straight into a canvas and ask for one.
  function mapToDataUrl(arr, w, h) {
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    const ctx = c.getContext("2d");
    const img = ctx.createImageData(w, h);
    img.data.set(arr);
    ctx.putImageData(img, 0, 0);
    return c.toDataURL("image/png");
  }

  async function exportPng() {
    let dataUrl;
    if (S.mapView) {
      // The flat map lives on its own 2D canvas. Reading the WebGL canvas here
      // exported the globe instead - the thing that was explicitly not on
      // screen at the time.
      dataUrl = $("mapView").toDataURL("image/png");
    } else {
      V.renderer.render(S.systemView ? SYS.scene : V.scene, S.systemView ? SYS.camera : V.camera);
      dataUrl = $("view").toDataURL("image/png");
    }
    const r = await Backend.exportPng(dataUrl, S.preset.key, S.seed);
    if (r && r.ok) toast("Exported PNG");
    else toast((r && r.error) || "Export failed", "err");
  }

  // The whole texture set, as a folder a game engine can be pointed at. The
  // generator has always produced these - they were uploaded to the GPU and
  // then dropped on the floor.
  async function exportMaps() {
    const res = S.lastBake;
    if (!res) { toast("Generate a world first", "err"); return; }
    const p = S.preset, w = res.width, h = res.height;

    const begun = await Backend.beginMapExport(p.key, S.seed);
    if (!begun || !begun.ok) { toast((begun && begun.error) || "Could not start export", "err"); return; }
    const dir = begun.dir;

    const sheets = [
      ["color", res.color, "albedo, sRGB"],
      ["normal", res.normal, "tangent-space normal"],
      ["roughness", res.roughness, "linear roughness"],
      ["emissive", res.emissive, "city lights / lava / internal heat"],
      ["height", res.elevation, "elevation, linear 0-1"],
    ];

    setStatus("Exporting maps…", true);
    try {
      for (let i = 0; i < sheets.length; i++) {
        const [name, arr] = sheets[i];
        setProgress(Math.round((i / (sheets.length + 1)) * 100));
        // Yield between sheets: encoding a 4096 PNG is not a quick call, and
        // five back to back with no gap freezes the window.
        await new Promise((r) => setTimeout(r, 0));
        const out = await Backend.writeMapFile(dir, name + ".png", mapToDataUrl(arr, w, h));
        if (!out || !out.ok) throw new Error((out && out.error) || "write failed");
      }

      // The flat map too, at a fixed size and whole, whatever pan and zoom the
      // map view happens to be sitting at - with the places marked on it.
      const flat = document.createElement("canvas");
      flat.width = 2048; flat.height = 1024;
      if (paintProjection(flat, 2048, 1024, 1, 0, 0, 0, 0)) {
        const fctx = flat.getContext("2d");
        drawTerritoryBorders(fctx, 2048, 1024, 1, 0, 0, 1024 / 680);
        drawMarkers(fctx, 2048, 1024, 1, 0, 0, null, 0);
        await Backend.writeMapFile(dir, "robinson.png", flat.toDataURL("image/png"));
      }

      const meta = {
        app: "Orrery",
        exported: new Date().toISOString(),
        world: p.display_name,
        key: p.key,
        seed: S.seed,
        size: { width: w, height: h },
        projection: "equirectangular, row 0 = +90° latitude, column 0 = -180° longitude",
        maps: Object.fromEntries(sheets.map(([n, , what]) => [n + ".png", what])),
        stats: res.stats,
        scene: {
          clouds: S.clouds, weather: S.weather, rings: S.rings,
          ringStyle: S.ringStyle || "classic", sky: S.sky,
          sunAngle: S.sunAngle, exposure: S.exposure,
        },
        preset: p,
      };
      await Backend.writeTextFile(dir, "planet.json", JSON.stringify(meta, null, 2));

      hideProgress();
      setStatus("Ready");
      toast("Map set exported");
      Backend.revealPath(dir);
    } catch (err) {
      hideProgress();
      setStatus("Ready");
      toast(String((err && err.message) || err), "err");
    }
  }

  // ---------------------------------------------------------------
  // The star
  // ---------------------------------------------------------------
  // Everything here is driven from one number - the surface temperature - the
  // way a real star is. Colour, spectral class, the tint of the light it casts
  // and the colour of its own corona all follow from it, so moving the
  // temperature slider moves the whole system's palette at once.

  // Planck's law, via Tanner Helland's fit. Accurate enough between about
  // 1000K and 40000K, which covers everything from a dim red dwarf to an
  // O-type blue giant.
  function blackbodyRGB(kelvin) {
    const t = Math.max(1000, Math.min(40000, kelvin)) / 100;
    let r, g, b;
    if (t <= 66) r = 255;
    else r = 329.698727446 * Math.pow(t - 60, -0.1332047592);
    if (t <= 66) g = 99.4708025861 * Math.log(t) - 161.1195681661;
    else g = 288.1221695283 * Math.pow(t - 60, -0.0755148492);
    if (t >= 66) b = 255;
    else if (t <= 19) b = 0;
    else b = 138.5177312231 * Math.log(t - 10) - 305.0447927307;
    return [clamp01(r / 255), clamp01(g / 255), clamp01(b / 255)];
  }

  // Harvard classification, plus the size class the radius implies.
  function spectralClass(k, radius) {
    const seq = [
      [30000, "O", "blue"], [10000, "B", "blue-white"], [7500, "A", "white"],
      [6000, "F", "yellow-white"], [5200, "G", "yellow"], [3700, "K", "orange"],
      [0, "M", "red"],
    ];
    let cls = "M", hue = "red";
    for (const [floor, c, h] of seq) if (k >= floor) { cls = c; hue = h; break; }
    // Sub-class 0-9 across the band, hotter is lower, as the real scheme runs.
    const idx = seq.findIndex((s) => s[1] === cls);
    const hi = idx > 0 ? seq[idx - 1][0] : 45000;
    const lo = seq[idx][0];
    const sub = Math.max(0, Math.min(9, Math.round(9 - ((k - lo) / Math.max(1, hi - lo)) * 9)));
    const size = radius < 0.45 ? "dwarf" : radius > 1.8 ? "giant" : radius > 1.15 ? "subgiant" : "dwarf";
    return { code: `${cls}${sub}`, label: `${cls}${sub} · ${hue} ${size}` };
  }

  const STAR_TYPES = [
    ["red", "Red dwarf", { tempK: 3200, radius: 0.42, luminosity: 0.35, activity: 0.85, corona: 0.7 }],
    ["orange", "Orange", { tempK: 4600, radius: 0.66, luminosity: 0.7, activity: 0.5, corona: 0.85 }],
    ["sun", "Sun-like", { tempK: 5772, radius: 0.85, luminosity: 1.0, activity: 0.42, corona: 1.0 }],
    ["white", "White", { tempK: 8600, radius: 1.15, luminosity: 1.7, activity: 0.2, corona: 1.15 }],
    ["blue", "Blue giant", { tempK: 21000, radius: 1.9, luminosity: 3.0, activity: 0.12, corona: 1.5 }],
  ];

  const STAR_DEFAULT = { tempK: 5772, radius: 0.85, luminosity: 1.0, activity: 0.42, corona: 1.0, granulation: 1.0 };

  // Shared GLSL. Value noise for the soft fields, Worley for anything that
  // needs cells with walls between them - which on a star is the granulation,
  // the single feature that separates a photosphere from an orange lamp.
  const STAR_NOISE = `
    float hash13(vec3 p){
      p = fract(p * 0.1031);
      p += dot(p, p.yzx + 33.33);
      return fract((p.x + p.y) * p.z);
    }
    float vnoise(vec3 x){
      vec3 i = floor(x), f = fract(x);
      f = f * f * (3.0 - 2.0 * f);
      return mix(mix(mix(hash13(i), hash13(i + vec3(1,0,0)), f.x),
                     mix(hash13(i + vec3(0,1,0)), hash13(i + vec3(1,1,0)), f.x), f.y),
                 mix(mix(hash13(i + vec3(0,0,1)), hash13(i + vec3(1,0,1)), f.x),
                     mix(hash13(i + vec3(0,1,1)), hash13(i + vec3(1,1,1)), f.x), f.y), f.z);
    }
    float fbm(vec3 p){
      float a = 0.5, s = 0.0;
      for (int i = 0; i < 5; i++) { s += a * vnoise(p); p *= 2.07; a *= 0.5; }
      return s;
    }
    // Returns (F1, F2, id). The gap between F1 and F2 is near zero exactly on
    // the wall between two cells, which is what draws the intergranular lanes;
    // the id is a per-cell random, so no two granules need be alike.
    vec3 worley(vec3 p){
      vec3 i = floor(p), f = fract(p);
      float f1 = 9.0, f2 = 9.0, id = 0.0;
      for (int z = -1; z <= 1; z++)
      for (int y = -1; y <= 1; y++)
      for (int x = -1; x <= 1; x++) {
        vec3 g = vec3(float(x), float(y), float(z));
        vec3 o = vec3(hash13(i + g), hash13(i + g + 31.7), hash13(i + g + 57.3));
        float d = length(g + o - f);
        if (d < f1) { f2 = f1; f1 = d; id = hash13(i + g + 91.3); }
        else if (d < f2) { f2 = d; }
      }
      return vec3(f1, f2, id);
    }`;

  function buildStar() {
    // --- photosphere ---
    SYS.starMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uColor: { value: new THREE.Color(1, 0.95, 0.85) },
        uGran: { value: 1.0 },
        uSpots: { value: 0.42 },
        uBright: { value: 3.4 },
      },
      vertexShader: `
        varying vec3 vObj; varying vec3 vNv; varying vec3 vVp;
        void main(){
          vObj = position;
          vNv = normalize(normalMatrix * normal);
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          vVp = mv.xyz;
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: `
        uniform float uTime; uniform vec3 uColor;
        uniform float uGran; uniform float uSpots; uniform float uBright;
        varying vec3 vObj; varying vec3 vNv; varying vec3 vVp;
        ${STAR_NOISE}

        void main(){
          vec3 n = normalize(vObj);
          // cos of the angle between the surface normal and the line of sight.
          float mu = clamp(dot(normalize(vNv), normalize(-vVp)), 0.0, 1.0);

          // --- limb darkening ---------------------------------------------
          // The strongest single cue that this is a star and not a lamp. Near
          // the edge you look through the photosphere at a shallow angle and
          // see higher, cooler gas, so the disc dims and reddens toward its
          // rim. Eddington's two-term law.
          float om = 1.0 - mu;
          float limb = 1.0 - 0.62 * om - 0.20 * om * om;

          // --- granulation -------------------------------------------------
          // Convection cells: bright upwelling tops with narrow dark lanes
          // between them where the gas sinks. Cells, not clouds - plain noise
          // here is what makes a fake sun read as polished marble.
          float t = uTime * 0.05;
          // Supergranulation: a far broader convective pattern the small cells
          // ride on. It also decides, from place to place, which of the two
          // granule scales dominates - a single Worley frequency tiles the
          // whole star with identical polygons and reads as a golf ball.
          float sup = fbm(n * 3.4 + vec3(0.0, t * 0.3, 0.0));
          vec3 gA = worley(n * 17.0 + vec3(0.0, t, 0.0));
          vec3 gB = worley(n * 31.0 + vec3(0.0, t * 1.2, 0.0));
          vec3 gC = worley(n * 66.0 + vec3(t * 1.6, 0.0, 0.0));
          float cellA = smoothstep(0.02, 0.17, gA.y - gA.x);
          float cellB = smoothstep(0.02, 0.17, gB.y - gB.x);
          float blend = smoothstep(0.34, 0.66, sup);
          // Narrow lanes and gentle contrast. Wide dark walls turn the surface
          // into crackle glaze; on a real photosphere the lanes are thin and
          // the cells only a little brighter than the walls between them.
          float cells = mix(cellA, cellB, blend);
          float fine = smoothstep(0.03, 0.24, gC.y - gC.x);
          // Each granule carries its own brightness, so neighbours differ.
          float own = 0.93 + mix(gA.z, gB.z, blend) * 0.15;
          float gran = mix(0.84, 1.06, cells) * mix(0.96, 1.03, fine) * own;
          gran *= 0.94 + sup * 0.13;
          gran = mix(1.0, gran, uGran);

          // --- starspots ---------------------------------------------------
          // Magnetic, so they cluster into two latitude belts rather than
          // scattering evenly, and each is a very dark umbra inside a
          // filamentary penumbra.
          float belt = exp(-pow((abs(n.y) - 0.32) / 0.17, 2.0));
          // High enough frequency, and gated hard enough, that the belts come
          // out as scattered groups rather than as two painted-on stripes.
          float sf = smoothstep(0.58, 0.76, fbm(n * 7.5 + vec3(17.0, 0.0, 5.0))) * belt;
          float pen = smoothstep(0.04, 0.55, sf);
          float umb = smoothstep(0.42, 0.92, sf);
          // Penumbral filaments run radially out of the spot.
          float fil = 0.82 + fbm(n * 46.0) * 0.36;
          float spot = 1.0 - uSpots * (umb * 0.82 + pen * 0.30 * fil);

          // --- faculae -----------------------------------------------------
          // Bright magnetic network around the spots, visible mostly near the
          // limb where you see down the sides of the granules.
          float fac = pen * om * fbm(n * 34.0) * uSpots * 1.5;

          // Limb reddening: the cooler gas at the edge is genuinely a different
          // colour, not just darker.
          vec3 cool = mix(uColor, vec3(1.0, 0.42, 0.16), 0.55);
          vec3 col = mix(cool, uColor, pow(mu, 0.55));

          col *= limb * gran * spot * uBright;
          // A real star does blow out at the centre, but the tone mapper gets
          // there on its own from a value near 1; pushing far past it flattens
          // the entire disc to paper white.
          col += uColor * fac * 0.5;
          gl_FragColor = vec4(col, 1.0);
        }`,
    });
    SYS.star = new THREE.Mesh(new THREE.SphereGeometry(1, 96, 64), SYS.starMat);
    SYS.scene.add(SYS.star);

    // --- chromosphere, prominences and corona ---
    // All three live on one camera-facing quad rather than on shells. They are
    // radial phenomena around the limb, so working in polar coordinates gives
    // exact control over how far each one reaches - a shell can only ever be
    // the one height it was built at.
    SYS.glowMat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      uniforms: {
        uTime: { value: 0 },
        uColor: { value: new THREE.Color(1, 0.95, 0.85) },
        uCorona: { value: 1.0 },
        uProm: { value: 0.6 },
        uDisk: { value: 2.0 / 9.0 },
      },
      vertexShader: `
        varying vec2 vUv;
        void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: `
        uniform float uTime; uniform vec3 uColor;
        uniform float uCorona; uniform float uProm; uniform float uDisk;
        varying vec2 vUv;
        ${STAR_NOISE}

        void main(){
          vec2 p = (vUv - 0.5) * 2.0;
          float r = length(p);
          // Inside the disc the photosphere is what you should be seeing.
          if (r > 1.0 || r < uDisk) discard;

          float ang = atan(p.y, p.x);
          vec3 dir = vec3(cos(ang), sin(ang), 0.0);
          float h = (r - uDisk) / (1.0 - uDisk);      // 0 at the limb, 1 far out

          // Chromosphere: a thin, intensely hot layer right at the edge.
          float chromo = exp(-h * 46.0);

          // Prominences: sparse loops of cooler gas held up by the magnetic
          // field, anchored at the limb and falling off fast with height.
          float pn = fbm(dir * 5.5 + vec3(0.0, uTime * 0.05, 0.0)) * 0.8
                   + fbm(dir * 15.0 - vec3(uTime * 0.03, 0.0, 0.0)) * 0.2;
          float prom = smoothstep(0.56, 0.86, pn) * exp(-h * 14.0) * uProm;

          // Corona: streamers drawn out into broad fans, over a smooth halo
          // that reaches much further than either of the above.
          float sn = fbm(dir * 1.35 + vec3(0.0, 0.0, uTime * 0.012)) * 0.7
                   + fbm(dir * 3.1 + vec3(5.0, 0.0, uTime * 0.02)) * 0.3;
          float streamer = pow(smoothstep(0.42, 0.88, sn), 1.6);
          float halo = exp(-h * 5.2) * 0.36 + exp(-h * 2.3) * 0.13;
          // A far slower radial falloff for the streamers themselves, so they
          // reach out into the field as broad fans instead of short spikes.
          float fans = exp(-h * 1.9) * streamer * 0.5;
          float corona = (halo + fans) * uCorona;

          // H-alpha: the chromosphere and its prominences are emphatically red
          // whatever colour the photosphere underneath happens to be.
          vec3 c = uColor * (corona + chromo * 0.8)
                 + vec3(1.0, 0.26, 0.12) * (prom * 1.7 + chromo * 0.7);
          // Fade out before the quad's own edge so it never shows as a square.
          c *= smoothstep(1.0, 0.78, r);
          gl_FragColor = vec4(c, 1.0);
        }`,
    });
    SYS.glow = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), SYS.glowMat);
    SYS.glow.renderOrder = 3;
    SYS.scene.add(SYS.glow);
  }

  // Push the star's parameters into the scene. Called whenever a control
  // moves, so everything it drives stays in step.
  function applyStar() {
    if (!SYS.starMat) return;
    const st = S.star;
    const rgb = blackbodyRGB(st.tempK);
    const col = new THREE.Color(rgb[0], rgb[1], rgb[2]).convertSRGBToLinear();

    SYS.starMat.uniforms.uColor.value.copy(col);
    SYS.starMat.uniforms.uGran.value = st.granulation;
    SYS.starMat.uniforms.uSpots.value = st.activity;
    // Hotter stars are genuinely brighter per unit area - Stefan-Boltzmann
    // goes as the fourth power, which is far too steep to look at, so this is
    // a heavily compressed version of the same idea.
    SYS.starMat.uniforms.uBright.value = 1.02 + Math.pow(st.tempK / 5772, 0.6) * 0.55;

    SYS.glowMat.uniforms.uColor.value.copy(col);
    SYS.glowMat.uniforms.uCorona.value = st.corona;
    // Cool stars are the ones with the violent chromospheres; a blue giant has
    // no prominences worth drawing.
    SYS.glowMat.uniforms.uProm.value = st.activity * 1.4 * (st.tempK < 8000 ? 1 : 0.25);

    SYS.star.scale.setScalar(st.radius);
    SYS.glow.scale.setScalar(st.radius * 9);

    // --- what the rest of the system is lit by --------------------------
    // The one light in the scene carries the star's own colour, so a red dwarf
    // really does leave its planets rust-coloured and a blue giant really does
    // wash them out cold. Nothing else in here has a light of its own.
    SYS.light.color.copy(col);
    SYS.light.intensity = st.luminosity * 13.0;
    SYS.light.decay = 2;      // inverse square, so the outer worlds go dim
    SYS.light.distance = 0;   // no artificial cutoff

    // A trace of fill so night sides are not pure black, tinted by the star
    // for the same reason - the only light in the system came from it.
    SYS.ambient.color.copy(col);
    SYS.ambient.intensity = 0.095;
  }

  function setStarType(key) {
    const found = STAR_TYPES.find((t) => t[0] === key);
    if (!found) return;
    Object.assign(S.star, found[2]);
    S.star.type = key;
    applyStar();
    Backend.setState({ star: S.star });
    renderSide();
  }

  // Which preset the star currently matches, if any - so the segmented control
  // shows nothing selected once you have tuned it away from one.
  function currentStarType() {
    for (const [key, , vals] of STAR_TYPES) {
      if (Object.keys(vals).every((k) => Math.abs(S.star[k] - vals[k]) < 1e-6)) return key;
    }
    return null;
  }

  function starPanel() {
    const wrap = document.createElement("div");
    wrap.className = "panel-stack";
    const st = S.star;
    const rgb = blackbodyRGB(st.tempK);
    const info = spectralClass(st.tempK, st.radius);

    wrap.appendChild(segmented("Class", STAR_TYPES.map(([k, label]) => [k, label]),
      currentStarType(), setStarType));

    const commit = () => { applyStar(); Backend.setState({ star: S.star }); };

    wrap.appendChild(slider("Temperature", Math.round(st.tempK), 2000, 30000, "K", (v) => {
      st.tempK = v;
      commit();
      // The readout below is derived from this, so it has to follow it live.
      const tile = wrap.querySelector(".star-readout");
      if (tile) paintStarReadout(tile);
    }));
    wrap.appendChild(slider("Radius", Math.round(st.radius * 100), 20, 300, "%", (v) => {
      st.radius = v / 100; commit();
      const tile = wrap.querySelector(".star-readout");
      if (tile) paintStarReadout(tile);
    }));
    wrap.appendChild(slider("Luminosity", Math.round(st.luminosity * 100), 10, 400, "%", (v) => {
      st.luminosity = v / 100; commit();
    }));
    wrap.appendChild(slider("Activity", Math.round(st.activity * 100), 0, 100, "%", (v) => {
      st.activity = v / 100; commit();
    }));
    wrap.appendChild(slider("Granulation", Math.round(st.granulation * 100), 0, 150, "%", (v) => {
      st.granulation = v / 100; commit();
    }));
    wrap.appendChild(slider("Corona", Math.round(st.corona * 100), 0, 250, "%", (v) => {
      st.corona = v / 100; commit();
    }));

    const tile = document.createElement("div");
    tile.className = "star-readout";
    paintStarReadout(tile);
    wrap.appendChild(tile);

    const note = document.createElement("p");
    note.className = "side-note";
    note.textContent = "Colour, class and the light every world in the system is lit by all follow from the temperature, the way they do on a real star. Brightness falls off with the square of the distance, so the outer worlds are genuinely dimmer.";
    wrap.appendChild(note);
    return wrap;
  }

  function paintStarReadout(tile) {
    const st = S.star;
    const rgb = blackbodyRGB(st.tempK);
    const info = spectralClass(st.tempK, st.radius);
    tile.innerHTML = `<span class="star-chip"></span><span class="star-class"></span>`;
    tile.querySelector(".star-chip").style.background = toRGBHex(rgb);
    tile.querySelector(".star-class").textContent = info.label;
  }

  // ---------------------------------------------------------------
  // System view
  // ---------------------------------------------------------------
  // The app is named for a model of a system and has only ever shown one
  // planet. Worlds placed here get an orbit around a star and are lit by it,
  // so they show real phases - and clicking one opens it in the main view.
  const SYS = {};

  function initSystem() {
    if (SYS.scene) return;
    SYS.scene = new THREE.Scene();
    SYS.scene.background = new THREE.Color(0x03050e);
    SYS.camera = new THREE.PerspectiveCamera(42, 1, 0.1, 4000);

    // The star lights everything from the centre, which is the entire point:
    // a body's lit side always faces inward, so the phases are correct without
    // anything having to compute them.
    SYS.light = new THREE.PointLight(0xfff2dc, 13, 0, 2);
    SYS.scene.add(SYS.light);
    SYS.ambient = new THREE.AmbientLight(0xfff2dc, 0.055);
    SYS.scene.add(SYS.ambient);

    buildStar();
    applyStar();

    SYS.scene.add(makeStarfield());

    SYS.bodies = [];
    SYS.group = new THREE.Group();
    SYS.scene.add(SYS.group);
  }

  // Rough physical size. Gravity is the only size-ish number a world carries,
  // and a gas giant is simply in a different class.
  function bodyRadius(preset) {
    if (NS.GAS_FAMILIES.has(preset.base_key)) return 0.55;
    if (preset.base_key === "moon") return 0.17;
    return 0.24 * Math.cbrt(Math.max(0.2, preset.gravity_g || 1));
  }

  function syncSystem() {
    initSystem();
    for (const b of SYS.bodies) {
      SYS.group.remove(b.pivot);
      b.mesh.geometry.dispose();
      for (const k of ["map", "normalMap", "emissiveMap"]) {
        if (b.mesh.material[k]) b.mesh.material[k].dispose();
      }
      b.mesh.material.dispose();
      if (b.orbit) { b.orbit.geometry.dispose(); b.orbit.material.dispose(); SYS.group.remove(b.orbit); }
      if (b.rings) {
        b.rings.geometry.dispose();
        if (b.ringTex) b.ringTex.dispose();
        b.rings.material.dispose();
      }
    }
    SYS.bodies = [];

    S.system.forEach((entry, i) => {
      const r = bodyRadius(entry.preset);
      const mesh = new THREE.Mesh(
        new THREE.SphereGeometry(r, 48, 32),
        new THREE.MeshStandardMaterial({
          color: 0x8a8f9e, roughness: 0.95, metalness: 0,
          normalScale: new THREE.Vector2(1.1, 1.1),
        })
      );
      const pivot = new THREE.Group();
      SYS.group.add(pivot);

      // The world and its rings share a frame that carries the axial tilt and
      // does *not* spin. Hanging the rings off the planet itself - which is
      // what this did first - swings a tilted ring plane around once per day,
      // because the planet's rotation drags it with it.
      const holder = new THREE.Group();
      holder.rotation.z = (entry.preset.axial_tilt_deg || 0) * Math.PI / 180;
      pivot.add(holder);
      holder.add(mesh);

      // A faint circle on the orbital plane. Without them the bodies read as
      // scattered rather than as a system.
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(entry.dist - 0.012, entry.dist + 0.012, 160),
        new THREE.MeshBasicMaterial({
          color: 0x6f7ba8, transparent: true, opacity: 0.22,
          side: THREE.DoubleSide, depthWrite: false,
        })
      );
      ring.rotation.x = Math.PI / 2;
      SYS.group.add(ring);

      // Rings travel with the world that carries them, and get the same
      // treatment they get in the planet view: thousands of ringlets from the
      // radial texture, real divisions, and the planet's shadow lying across
      // them. A flat tinted disc - which is what this was - reads as a plastic
      // hoop from any angle.
      let rings = null, ringTex = null, ringN = null;
      const ringIn = 1.42 * r, ringOut = 2.45 * r;
      if (entry.preset.rings && entry.preset.rings !== "none") {
        ringTex = makeRingTexture(entry.seed, entry.preset.ring_style || "classic");
        const ringGroup = new THREE.Group();
        if (entry.preset.rings === "tilted") ringGroup.rotation.z = 0.42;
        else if (entry.preset.rings === "polar") ringGroup.rotation.z = Math.PI / 2;
        // RingGeometry is built in the XY plane; the equator is XZ.
        const ringTilt = new THREE.Euler(-Math.PI / 2, 0, 0);
        // The one rotation that takes a ring vertex all the way into the
        // holder's frame, composed once here rather than rebuilt per frame.
        const toH4 = new THREE.Matrix4()
          .makeRotationFromEuler(ringGroup.rotation)
          .multiply(new THREE.Matrix4().makeRotationFromEuler(ringTilt));
        const toH = new THREE.Matrix3().setFromMatrix4(toH4);
        // A ring's own normal is +Z before any of that is applied.
        ringN = new THREE.Vector3(0, 0, 1).applyMatrix3(toH).normalize();

        rings = new THREE.Mesh(
          new THREE.RingGeometry(ringIn, ringOut, 192),
          makeSystemRingMaterial(ringTex, r, ringIn, ringOut, toH, ringN)
        );
        rings.rotation.copy(ringTilt);
        rings.renderOrder = 2;
        ringGroup.add(rings);
        holder.add(ringGroup);
        // And the other half of it: rings throw a shadow onto the planet.
        installRingShadow(mesh.material, ringTex, ringN, ringIn, ringOut);
      }

      SYS.bodies.push({
        entry, mesh, pivot, holder, orbit: ring, rings, ringTex, ringN,
        ringIn, ringOut, radius: r, index: i,
        textured: false,
        // Outer worlds orbit slower. Not to scale with anything, but the
        // ordering is what makes it read as a system rather than a carousel.
        speed: 0.55 / Math.pow(Math.max(0.6, entry.dist), 1.5),
        phase: entry.phase || 0,
        spin: 1.2 / Math.max(2, entry.preset.day_length_hours || 24),
      });
    });

    ensureBodyTextures();
  }

  // Baked at thumbnail size: a body is a few dozen pixels across on screen, so
  // a 192x96 map is indistinguishable from a full one and finishes in the time
  // a real bake spends deciding where sea level is.
  async function ensureBodyTextures() {
    for (const b of SYS.bodies) {
      if (b.textured) continue;
      b.textured = true;
      try {
        const res = await NS.bake({
          preset: b.entry.preset, seed: b.entry.seed, width: 192, height: 96,
        });
        if (!b.mesh.parent) continue;   // removed while baking
        const m = b.mesh.material;
        m.map = texFromRGBA(res.color, res.width, res.height, true);
        m.normalMap = texFromRGBA(res.normal, res.width, res.height, false);
        m.emissiveMap = texFromRGBA(res.emissive, res.width, res.height, true);
        m.emissive = new THREE.Color(0xffffff);
        m.emissiveIntensity = 1.0;
        m.color.setHex(0xffffff);
        m.needsUpdate = true;
      } catch (err) {
        b.textured = false;
      }
    }
  }

  // Ring material for the system view. Works entirely in the holder's frame -
  // the planet's own, tilted but not spinning - so the radius of a point, the
  // direction of the star and the axis of the planet's shadow are all in the
  // same space and none of them have to be re-derived per frame.
  function makeSystemRingMaterial(tex, planetR, inner, outer, toH, normal) {
    return new THREE.ShaderMaterial({
      transparent: true, side: THREE.DoubleSide, depthWrite: false,
      uniforms: {
        uMap: { value: tex },
        // Fixed for the life of the mesh: the rotation that carries a ring
        // vertex into the holder's frame, and the plane's normal there.
        uToH: { value: toH },
        uNormal: { value: normal.clone() },
        uSunH: { value: new THREE.Vector3(1, 0, 0) },
        uCamH: { value: new THREE.Vector3(0, 0, 1) },
        uTint: { value: new THREE.Color(1, 1, 1) },
        uLight: { value: 1.0 },
        uInner: { value: inner },
        uOuter: { value: outer },
        uPlanetR: { value: planetR },
        uShadow: { value: 0.10 },
      },
      vertexShader: `
        uniform mat3 uToH;
        varying vec3 vH;
        void main(){
          // Straight into the holder's frame, which is where the star
          // direction and the planet's shadow axis are also expressed. Going
          // via world space instead would silently drop the axial tilt.
          vH = uToH * position;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: `
        uniform sampler2D uMap; uniform vec3 uSunH; uniform vec3 uCamH; uniform vec3 uTint;
        uniform vec3 uNormal;
        uniform float uLight; uniform float uInner; uniform float uOuter;
        uniform float uPlanetR; uniform float uShadow;
        varying vec3 vH;

        void main(){
          float r = length(vH);
          float t = clamp((r - uInner) / (uOuter - uInner), 0.0, 1.0);
          vec4 c = texture2D(uMap, vec2(t, 0.5));
          if (c.a < 0.004) discard;

          vec3 L = normalize(uSunH);
          vec3 N = normalize(uNormal);

          // How open the rings are to the star. Edge-on they nearly vanish,
          // which is exactly what a real ring plane crossing looks like.
          float openness = abs(dot(N, L));
          float lit = mix(0.18, 1.0, openness);

          // Sunlit face or shadowed face? Looking at the side the star is not
          // on, you see only what scatters forward through the ringlets, which
          // is dimmer and picks out the sparse gaps rather than the dense
          // bands. Treating both faces alike is the giveaway that a ring is a
          // painted disc.
          vec3 Vd = normalize(uCamH - vH);
          bool sunlitFace = (dot(N, L) * dot(N, Vd)) > 0.0;
          lit *= sunlitFace ? 1.0 : 0.42;

          // The planet's shadow: a ring point is eclipsed when it lies behind
          // the planet along the star direction and within a planet radius of
          // that axis.
          float along = dot(vH, L);
          float perp = length(vH - along * L);
          float shadow = 1.0;
          if (along < 0.0) {
            shadow = mix(uShadow, 1.0, smoothstep(uPlanetR * 0.97, uPlanetR * 1.30, perp));
          }

          gl_FragColor = vec4(c.rgb * uTint * lit * shadow * uLight, c.a);
        }`,
    });
  }

  // The other half of a believable ring system: the shadow it throws across
  // the planet. Without it the rings look pasted on from a different picture.
  function installRingShadow(mat, tex, ringN, inner, outer) {
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uRingMap = { value: tex };
      shader.uniforms.uRingN = { value: ringN.clone() };
      shader.uniforms.uSunH = { value: new THREE.Vector3(1, 0, 0) };
      shader.uniforms.uMeshToH = { value: new THREE.Matrix3() };
      shader.uniforms.uRingIn = { value: inner };
      shader.uniforms.uRingOut = { value: outer };
      mat.userData.ringShadow = shader;

      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>
          uniform mat3 uMeshToH; varying vec3 vRH;`)
        .replace('#include <begin_vertex>', `#include <begin_vertex>
          vRH = uMeshToH * position;`);

      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>
          uniform sampler2D uRingMap; uniform vec3 uRingN; uniform vec3 uSunH;
          uniform float uRingIn; uniform float uRingOut;
          varying vec3 vRH;

          float ringShadow(){
            vec3 L = normalize(uSunH);
            vec3 N = normalize(uRingN);
            float denom = dot(N, L);
            // Star exactly in the ring plane: nothing can be cast.
            if (abs(denom) < 1.0e-4) return 1.0;
            // Where the ray from this point to the star crosses the plane.
            float s = -dot(N, vRH) / denom;
            if (s <= 0.0) return 1.0;          // the rings are the other way
            float r = length(vRH + L * s);
            if (r < uRingIn || r > uRingOut) return 1.0;
            float t = (r - uRingIn) / (uRingOut - uRingIn);
            // How much of the light that ringlet actually stops.
            return 1.0 - texture2D(uRingMap, vec2(t, 0.5)).a * 0.88;
          }`)
        .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
          float _ringOcc = ringShadow();
          reflectedLight.directDiffuse *= _ringOcc;
          reflectedLight.directSpecular *= _ringOcc;`);
    };
    mat.needsUpdate = true;
  }

  function stepSystem(dt) {
    if (!SYS.bodies) return;
    // The star's own clock runs whether or not the orbits are paused: a star
    // frozen mid-boil looks dead, and pause is about the orbits.
    SYS.starT = (SYS.starT || 0) + dt;
    SYS.starMat.uniforms.uTime.value = SYS.starT;
    SYS.glowMat.uniforms.uTime.value = SYS.starT;
    SYS.star.rotation.y += dt * 0.018;
    // The corona is a radial phenomenon, so its quad has to square up to the
    // camera every frame or it is caught edge-on and vanishes.
    SYS.glow.quaternion.copy(SYS.camera.quaternion);

    const t = S.spin ? dt * S.timeScale : 0;
    for (const b of SYS.bodies) {
      b.phase += b.speed * t;
      b.entry.phase = b.phase;
      b.holder.position.set(Math.cos(b.phase) * b.entry.dist, 0, Math.sin(b.phase) * b.entry.dist);
      b.mesh.rotation.y += b.spin * t;
      if (b.rings) updateRingLighting(b);
    }
  }

  // Where the star is, from the point of view of one world's ring plane, and
  // how much of its light reaches out this far. Both shaders below are unlit
  // materials, so without this the rings would blaze at full brightness on a
  // world the star can barely reach.
  const _sunH = new THREE.Vector3();
  const _invH = new THREE.Matrix4();

  function updateRingLighting(b) {
    b.holder.updateMatrixWorld();
    // The star sits at the origin, so the direction to it is simply the
    // body's own position, reversed.
    _sunH.copy(b.holder.position).negate().normalize();
    _invH.copy(b.holder.matrixWorld).invert();
    _sunH.transformDirection(_invH);

    const d = Math.max(0.5, b.holder.position.length());
    // Same inverse square the point light uses, so a ring on an outer world
    // dims in step with the world it is around.
    const lit = Math.min(2.2, (SYS.light.intensity / (d * d)) * 0.55);

    const ru = b.rings.material.uniforms;
    ru.uSunH.value.copy(_sunH);
    // The camera, in the same frame, so the shader can tell which face of the
    // ring plane is being looked at.
    ru.uCamH.value.copy(SYS.camera.position).applyMatrix4(_invH);
    ru.uLight.value = lit;
    ru.uTint.value.copy(SYS.light.color);

    const sh = b.mesh.material.userData.ringShadow;
    if (sh) {
      sh.uniforms.uSunH.value.copy(_sunH);
      b.mesh.updateMatrix();
      // The planet spins inside the holder, so its surface points have to be
      // carried back into the ring plane's frame before they can be tested
      // against it.
      sh.uniforms.uMeshToH.value.setFromMatrix4(b.mesh.matrix);
    }
  }

  function setSystemView(on) {
    S.systemView = on;
    if (on && S.mapView) setMapView(false);
    $("btnSystem").classList.toggle("on", on);
    updateHint();
    // True inverse-square falloff for the system's one point light. Toggled
    // with the view rather than per frame: it is a shader define, so flipping
    // it costs a recompile, which is fine once per switch and ruinous at 60fps.
    // The planet view keeps the old behaviour, its sun being directional.
    V.renderer.physicallyCorrectLights = on;
    $("view").style.display = on || !S.mapView ? "block" : "none";
    hideProbe();
    if (on) {
      syncSystem();
      setStatus(S.system.length
        ? `System · ${S.system.length} world${S.system.length === 1 ? "" : "s"}`
        : "System · empty — add worlds from the side panel");
    } else {
      setStatus("Ready");
    }
    renderSide();
  }

  function addToSystem() {
    const p = S.preset;
    if (S.system.length >= 8) { toast("The system is full", "err"); return; }
    // A full copy, so the entry keeps the world exactly as it looks now rather
    // than tracking later edits to the preset it came from.
    S.system.push({
      name: p.display_name,
      preset: JSON.parse(JSON.stringify(p)),
      seed: S.seed,
      dist: 2.8 + S.system.length * 1.85,
      phase: Math.random() * Math.PI * 2,
    });
    Backend.setState({ system: S.system });
    if (S.systemView) syncSystem();
    renderSide();
    toast(`${p.display_name} added to the system`);
  }

  function removeFromSystem(i) {
    S.system.splice(i, 1);
    // Close the gap the removed world left rather than leaving a hole in the
    // spacing.
    S.system.forEach((e, n) => { e.dist = 2.8 + n * 1.85; });
    Backend.setState({ system: S.system });
    if (S.systemView) syncSystem();
    renderSide();
  }

  function openFromSystem(entry) {
    pushHistory();
    S.preset = JSON.parse(JSON.stringify(entry.preset));
    S.seed = entry.seed;
    S.clouds = S.preset.cloud_coverage;
    if (S.preset.rings !== undefined) {
      S.rings = S.preset.rings;
      S.ringStyle = S.preset.ring_style || "classic";
    }
    setSystemView(false);
    applyTilt(); applyRings(); renderRail(); renderSide();
    regenerate("system");
  }

  // Side-panel list. Doubles as the only way in and out of the system, so it
  // stays visible whichever view is up.
  function systemPanel() {
    const wrap = document.createElement("div");
    wrap.className = "panel-stack";

    const add = document.createElement("div");
    add.className = "seg";
    const addBtn = document.createElement("button");
    addBtn.className = "seg-btn";
    addBtn.textContent = "Add this world";
    addBtn.onclick = addToSystem;
    add.appendChild(addBtn);
    const viewBtn = document.createElement("button");
    viewBtn.className = "seg-btn" + (S.systemView ? " on" : "");
    viewBtn.textContent = S.systemView ? "Back to planet" : "Open system";
    viewBtn.onclick = () => setSystemView(!S.systemView);
    add.appendChild(viewBtn);
    wrap.appendChild(add);

    if (!S.system.length) {
      const empty = document.createElement("div");
      empty.className = "sys-empty";
      empty.textContent = "No worlds placed yet. Add the one you are looking at and it gets an orbit, a star to be lit by, and real phases.";
      wrap.appendChild(empty);
      return wrap;
    }

    S.system.forEach((entry, i) => {
      const row = document.createElement("div");
      row.className = "sys-row";
      row.innerHTML = `<span class="sys-dot"></span><span class="sys-name"></span><span class="sys-del" title="Remove from the system">×</span>`;
      row.querySelector(".sys-dot").style.background = toRGBHex(entry.preset.plains_color);
      row.querySelector(".sys-name").textContent = entry.name;
      row.querySelector(".sys-del").onclick = (ev) => { ev.stopPropagation(); removeFromSystem(i); };
      row.onclick = () => openFromSystem(entry);
      wrap.appendChild(row);
    });

    if (S.systemView) {
      wrap.appendChild(slider("Orbit speed", Math.round(S.timeScale * 100), 0, 400, "%", (v) => {
        S.timeScale = v / 100;
      }));
    }
    return wrap;
  }

  // ---------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------
  let booted = false;
  async function boot() {
    if (booted) return;
    booted = true;

    const st = (await Backend.getState()) || {};
    S.custom = st.custom || {};
    S.preset = JSON.parse(JSON.stringify(presetByKey(st.preset) || NS.PRESET_BY_KEY.earth));
    S.seed = st.seed || Math.floor(Math.random() * 999999);
    S.detail = st.detail || 1024;
    S.spin = st.spin !== false;
    S.clouds = S.preset.cloud_coverage;
    S.system = Array.isArray(st.system) ? st.system : [];
    S.star = Object.assign({}, STAR_DEFAULT, st.star || {});
    S.categories = st.categories || {};
    S.openCats = st.openCats || {};
    S.openPanels = st.openPanels || {};
    if (S.preset.rings !== undefined) {
      S.rings = S.preset.rings;
      S.ringStyle = S.preset.ring_style || "classic";
    }
    $("detail").value = String(S.detail);
    $("btnSpin").textContent = S.spin ? "Pause" : "Resume";

    initScene();
    applyTilt();
    applyRings();
    renderRail();
    renderSide();
    wireProbe();
    updateHint();

    $("detail").addEventListener("change", (e) => {
      pushHistory();
      S.detail = parseInt(e.target.value, 10);
      regenerate("detail");
    });
    $("btnRandom").onclick = () => {
      pushHistory();
      S.seed = Math.floor(Math.random() * 999999);
      regenerate("seed");
    };

    // A seed you liked used to be recoverable only by round-tripping it
    // through a share code. It is a number on the badge; it may as well be
    // the number you type.
    const seedInput = $("seedInput");
    seedInput.value = String(S.seed);
    const commitSeed = () => {
      const v = parseInt(String(seedInput.value).replace(/[^0-9]/g, ""), 10);
      if (!Number.isFinite(v) || v === S.seed) { seedInput.value = String(S.seed); return; }
      pushHistory();
      S.seed = v;
      seedInput.value = String(S.seed);
      regenerate("seed");
    };
    seedInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); seedInput.blur(); }
    });
    seedInput.addEventListener("blur", commitSeed);
    $("btnSpin").onclick = () => { S.spin = !S.spin; $("btnSpin").textContent = S.spin ? "Pause" : "Resume"; };
    $("btnReset").onclick = () => {
      if (S.mapView) mapReset();
      else camReset();
    };
    $("btnMap").onclick = () => setMapView(!S.mapView);
    $("btnSystem").onclick = () => setSystemView(!S.systemView);

    // Clicking a world in the system view opens it. Distinguished from a
    // camera drag by how far the cursor moved between press and release -
    // without that, every orbit of the camera ended by loading whichever
    // planet happened to be under the mouse.
    (function wireSystemPick() {
      const canvas = $("view");
      let downAt = null;
      canvas.addEventListener("mousedown", (e) => { downAt = [e.clientX, e.clientY]; });
      canvas.addEventListener("mouseup", (e) => {
        const from = downAt;
        downAt = null;
        if (!S.systemView || !from || S.busy) return;
        if (Math.hypot(e.clientX - from[0], e.clientY - from[1]) > 4) return;
        const rect = canvas.getBoundingClientRect();
        _ndc.set(((e.clientX - rect.left) / rect.width) * 2 - 1,
                 -((e.clientY - rect.top) / rect.height) * 2 + 1);
        _ray.setFromCamera(_ndc, SYS.camera);
        const hit = _ray.intersectObjects(SYS.bodies.map((b) => b.mesh), false)[0];
        if (!hit) return;
        const body = SYS.bodies.find((b) => b.mesh === hit.object);
        if (body) openFromSystem(body.entry);
      });
    })();
    // The flat map pans and zooms on its own, independent of the 3D camera.
    wireMapView();
    $("bgFile").addEventListener("change", (e) => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      const rd = new FileReader();
      rd.onload = () => {
        const img = new Image();
        img.onload = () => {
          const t = new THREE.Texture(img);
          t.needsUpdate = true;
          S.customBg = t;
          applySky(); renderSide();
          toast("Background set");
        };
        img.onerror = () => toast("Could not read that image", "err");
        img.src = rd.result;
      };
      rd.readAsDataURL(f);
      e.target.value = "";   // let the same file be picked again later
    });
    $("btnExport").onclick = exportPng;
    $("btnMaps").onclick = exportMaps;
    $("btnExports").onclick = async () => {
      (await Backend.revealExports()) || toast("Nothing exported yet", "err");
    };
    $("btnClose").onclick = () => Backend.closeWindow();
    $("btnMin").onclick = () => Backend.minimizeWindow();
    $("btnFull").onclick = () => Backend.toggleFullscreen();
    // Restart in place. The backend replaces the process image, so anything
    // not already on disk is gone - push the session state first and wait for
    // the write to land before handing over.
    $("btnRestart").onclick = async () => {
      try {
        await Backend.setState({
          preset: S.preset.key, seed: S.seed, detail: S.detail, spin: S.spin,
          system: S.system, star: S.star, categories: S.categories,
          openCats: S.openCats, openPanels: S.openPanels,
        });
      } catch (_) { /* restarting anyway */ }
      Backend.restartApp();
    };
    wireTitlebarDrag();

    document.addEventListener("keydown", (e) => {
      if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT"
          || e.target.tagName === "TEXTAREA") return;
      const k = e.key.toLowerCase();
      if ((e.metaKey || e.ctrlKey) && k === "z") { e.preventDefault(); undo(); return; }
      if (e.metaKey || e.ctrlKey) return;
      if (k === "r") { pushHistory(); S.seed = Math.floor(Math.random() * 999999); regenerate("seed"); }
      else if (k === " ") { e.preventDefault(); $("btnSpin").click(); }
      else if (k === "c") camReset();
      else if (k === "m") setMapView(!S.mapView);
      else if (k === "y") setSystemView(!S.systemView);
      else if (k === "v" && S.mapView) setMapTool("pan");
      else if (k === "p" && S.mapView) setMapTool("place");
      else if (k === "c" && S.mapView) setMapTool("claim");
    });

    await regenerate("boot");
  }

  function wireTitlebarDrag() {
    const bar = document.querySelector(".titlebar");
    if (!bar) return;
    let dragging = false, pending = false;
    bar.addEventListener("mousedown", async (e) => {
      if (e.target.closest("button, .dot, .chip-link, input, select, a")) return;
      dragging = !!(await Backend.beginDrag());
    });
    window.addEventListener("mousemove", () => {
      if (!dragging || pending) return;
      pending = true;
      requestAnimationFrame(async () => { await Backend.dragWindow(); pending = false; });
    });
    window.addEventListener("mouseup", () => {
      if (!dragging) return;
      dragging = false;
      Backend.endDrag();
    });
    Backend.lockWindowDrag();
  }

  window.addEventListener("error", (e) => {
    setStatus(`JS error: ${e.message} @${(e.filename || "").split("/").pop()}:${e.lineno}`);
  });
  window.addEventListener("unhandledrejection", (e) => {
    setStatus(`Promise rejected: ${(e.reason && e.reason.message) || e.reason}`);
  });

  // pywebview injects window.pywebview.api asynchronously and its methods land
  // a beat after the object itself, so booting on the object alone gets a dead
  // UI where every call is undefined. Poll for a real method instead.
  //
  // The deadline is wall-clock rather than a count of 50ms ticks: a hidden or
  // unfocused window clamps timers to ~1s, which turned a "6 second" fallback
  // into a two-minute one and left the app sitting on an empty shell.
  (function waitForBridge() {
    if (hasNative()) { boot(); return; }
    const deadline = Date.now() + 4000;
    let done = false;
    const go = () => { if (!done) { done = true; boot(); } };

    // pywebview fires this once the bridge is genuinely usable.
    window.addEventListener("pywebviewready", () => { if (hasNative()) go(); });

    const t = setInterval(() => {
      if (done) { clearInterval(t); return; }
      if (hasNative()) { clearInterval(t); go(); return; }
      if (Date.now() > deadline) {
        clearInterval(t);
        // No bridge object at all means a plain browser, where the mock
        // backend is the correct thing to fall back to.
        if (window.pywebview) setStatus("Backend bridge never became ready — try relaunching");
        else go();
      }
    }, 50);
  })();

})();
