// Parallel bake scheduler.
//
// The generator is a pure function of position, so the only thing standing
// between it and every core on the machine is the bookkeeping in this file.
// A single-threaded bake at Ultra is ~8.4 million pixels of noise evaluation
// on the same thread that has to keep the window drawing; time-slicing kept
// the UI alive but capped throughput at roughly half a core.
//
// Falls back to the in-page generator whenever workers are unavailable or
// misbehave, so this is a speed-up and never a dependency.
self.ORRERY = self.ORRERY || {};

(function (NS) {
  "use strict";

  // More chunks than workers, handed out as workers come free. Rows are not
  // equally expensive - an ocean row skips the river, lake and vein networks
  // that a continental row pays for, and a polar row is nearly all ice - so
  // splitting the map into exactly N contiguous blocks leaves whichever core
  // drew the continents finishing minutes after the one that drew the sea.
  const CHUNKS_PER_WORKER = 4;
  const MAX_WORKERS = 8;

  let pool = null;
  let poolBroken = false;
  let nextJobId = 1;

  function workerCount() {
    const hw = (typeof navigator !== "undefined" && navigator.hardwareConcurrency) || 4;
    return Math.max(1, Math.min(MAX_WORKERS, hw));
  }

  // Built once and kept: spinning up eight workers and re-importing the
  // generator into each of them is a fixed ~100ms that should not be paid
  // again every time a slider moves.
  function getPool() {
    if (pool || poolBroken) return pool;
    try {
      const n = workerCount();
      const made = [];
      for (let i = 0; i < n; i++) {
        const w = new Worker("worker.js");
        w.onerror = () => { poolBroken = true; };
        made.push({ worker: w, busy: false });
      }
      pool = made;
    } catch (err) {
      // No workers here (an origin that forbids them, or a browser that has
      // them disabled). The single-threaded path is still correct.
      poolBroken = true;
      pool = null;
    }
    return pool;
  }

  function describe() {
    if (poolBroken || !pool) return { workers: 1, parallel: false };
    return { workers: pool.length, parallel: pool.length > 1 };
  }

  // Split [0, height) into contiguous row ranges. Guarantees complete cover
  // with no overlap, which assemble() relies on - a dropped row would be a
  // black line across the planet.
  function planChunks(height, workers) {
    const target = Math.max(1, Math.min(height, workers * CHUNKS_PER_WORKER));
    const per = Math.ceil(height / target);
    const chunks = [];
    for (let y = 0; y < height; y += per) {
      chunks.push({ y0: y, y1: Math.min(height, y + per) });
    }
    return chunks;
  }

  async function runParallel(cfg, opts, th, live) {
    const { preset, seed, width, height, onProgress } = cfg;
    const chunks = planChunks(height, live.length);
    const parts = [];
    // Progress is reported in rows rather than in chunks so the bar moves
    // smoothly instead of jumping once per completed slice.
    const rowsDone = new Map();
    let finishedRows = 0;

    const report = () => {
      if (!onProgress) return;
      let inFlight = 0;
      for (const v of rowsDone.values()) inFlight += v;
      onProgress(Math.min(1, (finishedRows + inFlight) / height));
    };

    return new Promise((resolve, reject) => {
      let queued = 0, done = 0, failed = false;

      const dispatch = (slot) => {
        if (failed || queued >= chunks.length) return;
        const chunk = chunks[queued++];
        const id = nextJobId++;
        slot.busy = true;

        const onMessage = (e) => {
          const m = e.data;
          if (m.id !== id) return;
          if (m.type === "progress") {
            rowsDone.set(id, m.f * (chunk.y1 - chunk.y0));
            report();
            return;
          }
          slot.worker.removeEventListener("message", onMessage);
          slot.busy = false;
          rowsDone.delete(id);

          if (m.type === "error") {
            if (!failed) { failed = true; reject(new Error(m.message)); }
            return;
          }

          // The worker transferred raw ArrayBuffers; rebuild the views.
          const p = m.part;
          parts.push({
            y0: p.y0, y1: p.y1,
            color: new Uint8ClampedArray(p.color.buffer || p.color),
            emissive: new Uint8ClampedArray(p.emissive.buffer || p.emissive),
            roughness: new Uint8ClampedArray(p.roughness.buffer || p.roughness),
            elevImg: new Uint8ClampedArray(p.elevImg.buffer || p.elevImg),
            heightF: new Float32Array(p.heightF.buffer || p.heightF),
            area: p.area,
          });
          finishedRows += chunk.y1 - chunk.y0;
          report();

          if (++done === chunks.length) resolve(parts);
          else dispatch(slot);
        };

        slot.worker.addEventListener("message", onMessage);
        slot.worker.postMessage({
          id, preset, seed, width, height, opts, th, y0: chunk.y0, y1: chunk.y1,
        });
      };

      for (const slot of live) dispatch(slot);
    });
  }

  // Bake a full planet, in parallel when possible.
  async function bake(cfg) {
    const { preset, seed, width, height, onProgress } = cfg;

    // Solved on this thread and shared with every worker. It is time-sliced
    // like the old bake was, so it does not stall the window, and doing it
    // once rather than per worker saves nine thousand redundant elevation
    // evaluations per core.
    const { opts, th } = await NS.solveWorld(preset, seed);

    const p = getPool();
    const live = p ? p.filter((s) => !s.busy) : [];
    if (live.length > 1) {
      try {
        const parts = await runParallel(cfg, opts, th, live);
        // The solved world travels back with the maps: the hover probe needs
        // the same thresholds the bake used, or it reports a different biome
        // from the one on screen.
        return Object.assign(NS.assemble(parts, width, height, th), { opts, th });
      } catch (err) {
        // Something went wrong inside the pool. Rather than fail the bake,
        // drop to the path that cannot fail and keep the pool out of the way
        // for the rest of the session.
        poolBroken = true;
        if (typeof console !== "undefined") console.warn("Parallel bake failed, using one thread:", err);
      }
    }

    const part = await NS.bakeRows({
      preset, seed, width, height, opts, th, y0: 0, y1: height, onProgress,
    });
    return Object.assign(NS.assemble([part], width, height, th), { opts, th });
  }

  NS.bake = bake;
  NS.bakeInfo = describe;
})(self.ORRERY);
