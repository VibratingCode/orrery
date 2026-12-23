// Bake worker.
//
// One of these per core. It owns no state beyond the generator modules it
// imports: every job carries the preset, the seed and the already-solved
// thresholds, so two workers baking different slices of the same planet cannot
// disagree about where sea level is.
//
// importScripts rather than an ES module import: the generator is written as
// plain scripts hanging off a global namespace precisely so it can be loaded
// both ways without a build step.
importScripts("noise.js", "generate.js");

const NS = self.ORRERY;

self.onmessage = async (e) => {
  const job = e.data;
  try {
    const part = await NS.bakeRows({
      preset: job.preset,
      seed: job.seed,
      width: job.width,
      height: job.height,
      opts: job.opts,
      th: job.th,
      y0: job.y0,
      y1: job.y1,
      // Nothing is being drawn on this thread, so the only reason to yield at
      // all is to get a progress message out. A 7ms slice here would spend a
      // meaningful share of the bake in scheduler overhead for no benefit.
      sliceMs: 60,
      onProgress: (f) => self.postMessage({ type: "progress", id: job.id, f }),
    });

    // Hand the buffers over rather than copying them. At 4096 a single slice
    // can be tens of megabytes, and structured-cloning that per worker per
    // bake costs more than the arithmetic that produced it.
    self.postMessage({ type: "done", id: job.id, part }, [
      part.color.buffer,
      part.emissive.buffer,
      part.roughness.buffer,
      part.elevImg.buffer,
      part.heightF.buffer,
    ]);
  } catch (err) {
    self.postMessage({ type: "error", id: job.id, message: String((err && err.message) || err) });
  }
};
