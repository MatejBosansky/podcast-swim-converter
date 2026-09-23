// Runs the swim-clarity filter chain entirely on the visitor's hardware via
// ffmpeg.wasm.
//
// The @ffmpeg/ffmpeg and @ffmpeg/util JS (a few KB) are vendored into
// vendor/ and served same-origin - the library spawns its OWN controller
// Worker via `new URL('./worker.js', import.meta.url)`, and browsers flatly
// refuse `new Worker(crossOriginURL)` regardless of CORS headers, so loading
// this part from a CDN breaks at runtime. The actual ffmpeg-core (~30MB,
// over Cloudflare Pages' 25MB per-file limit) stays on a CDN and is fetched
// as a blob URL via toBlobURL(), which *is* CORS/COEP-safe.
import { FFmpeg } from "../vendor/ffmpeg/index.js";
import { fetchFile, toBlobURL } from "../vendor/util/index.js";
import { buildFilters, OUTPUT_FORMATS } from "./filters.js";

const CORE_VERSION = "0.12.10";
const CDN_BASE = "https://cdn.jsdelivr.net/npm";

// Matches the proxy route's own cap (worker.js) and the practical ceiling of
// ffmpeg.wasm's 32-bit WASM heap (~2GB total, so input + working buffers
// needs headroom below that).
export const MAX_INPUT_BYTES = 1.5 * 1024 * 1024 * 1024;

// Safety net for conversions that stall for any reason (the specific cause
// found during testing - ffmpeg treating embedded cover art as a video
// stream - is fixed directly via -vn below, but this stays as defense in
// depth against whatever unknown failure mode shows up next). On timeout:
// kill the stuck engine and retry once on the single-threaded core, in case
// the stall is specific to the multi-threaded build.
//
// This watches for an actual STALL (no progress reported for this long),
// not total run time - a fixed total-time deadline sized off input file
// size alone doesn't account for device speed or how CPU-heavy the chosen
// format/preset is (confirmed in practice: an old Windows laptop in Edge,
// doing an hour-long episode to FLAC with DSP filters, legitimately needs
// far longer than a size-based budget would allow, especially once it
// falls back to the single-threaded core - which is slower, not stuck).
// A conversion making steady progress, however slow, never trips this;
// only a genuinely dead engine does.
const STALL_TIMEOUT_MS = 2 * 60 * 1000;
// Extra backstop in case something reports fake/incremental progress
// forever without ever finishing - generous enough not to cut off a real
// slow device, just to bound the absolute worst case.
const MAX_TOTAL_MS = 60 * 60 * 1000;

// Every browser on iOS/iPadOS (Safari, Chrome, Firefox, Edge alike) is
// required to run on Apple's WebKit engine, and that engine's WASM
// threads/SharedArrayBuffer implementation has a confirmed crash bug with
// ffmpeg.wasm's multi-threaded core: verified via a real device test (iOS
// 27 Simulator) where even the lightest possible conversion (preset=none)
// failed immediately with "RuntimeError: Out of bounds memory access" -
// not a hang, an outright WASM trap. Desktop Safari (same engine family,
// separately confirmed working) isn't affected, so this checks the OS,
// not "is this Safari". Detect and skip straight to the single-threaded
// core there rather than wasting a guaranteed-to-fail attempt.
function isIOS() {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  if (/iPad|iPhone|iPod/.test(ua)) return true;
  // iPadOS 13+ disguises itself as "Macintosh" in the UA string but is
  // touch-capable, unlike an actual Mac (maxTouchPoints is 0 there).
  return navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
}

let enginePromise = null;
let forceSingleThreaded = isIOS();

class TimeoutError extends Error {}

export function isCrossOriginIsolated() {
  return typeof self !== "undefined" && self.crossOriginIsolated === true;
}

// Runs the promise `runFactory` produces (handed a `resetStall` callback to
// call on each unit of progress), killing it if `stallMs` passes without a
// reset, or if `maxMs` total elapses regardless of activity.
function withStallWatchdog(runFactory, { stallMs, maxMs }) {
  return new Promise((resolve, reject) => {
    let stallTimer;
    let settled = false;

    const fail = (message) => {
      if (settled) return;
      settled = true;
      clearTimeout(stallTimer);
      clearTimeout(maxTimer);
      reject(new TimeoutError(message));
    };

    const resetStall = () => {
      if (settled) return;
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => fail(`No progress for ${Math.round(stallMs / 1000)}s`), stallMs);
    };

    const maxTimer = setTimeout(() => fail(`Exceeded the ${Math.round(maxMs / 60000)}-minute absolute limit`), maxMs);
    resetStall();

    runFactory(resetStall).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(stallTimer);
        clearTimeout(maxTimer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(stallTimer);
        clearTimeout(maxTimer);
        reject(err);
      }
    );
  });
}

async function loadEngine(onLog) {
  if (enginePromise) return enginePromise;

  enginePromise = (async () => {
    const ffmpeg = new FFmpeg();
    ffmpeg.on("log", ({ message }) => console.debug("[ffmpeg]", message));
    if (onLog) {
      ffmpeg.on("log", ({ message }) => onLog(message));
    }

    const multiThreaded = !forceSingleThreaded && isCrossOriginIsolated();
    const pkg = multiThreaded ? "core-mt" : "core";
    const baseURL = `${CDN_BASE}/@ffmpeg/${pkg}@${CORE_VERSION}/dist/esm`;
    console.debug(`[converter] loading ffmpeg engine (${pkg})`);

    const config = {
      coreURL: await toBlobURL(`${baseURL}/ffmpeg-core.js`, "text/javascript"),
      wasmURL: await toBlobURL(`${baseURL}/ffmpeg-core.wasm`, "application/wasm"),
    };
    if (multiThreaded) {
      config.workerURL = await toBlobURL(`${baseURL}/ffmpeg-core.worker.js`, "text/javascript");
    }

    await ffmpeg.load(config);
    return ffmpeg;
  })();

  return enginePromise;
}

// Kills whatever engine is currently loaded (forcefully, via Worker.terminate
// under the hood - this works even if the engine is deadlocked) so the next
// loadEngine() call builds a fresh one.
async function resetEngine() {
  const current = enginePromise;
  enginePromise = null;
  if (!current) return;
  try {
    const ffmpeg = await current;
    ffmpeg.terminate();
  } catch {
    // Already broken; nothing to clean up.
  }
}

// Pre-warms the engine so the ~10-30MB wasm download happens as soon as the
// page is idle, not on the visitor's first click.
export function preloadEngine(onLog) {
  loadEngine(onLog).catch(() => {
    // Swallow here; the real error will surface when convert() is called.
    enginePromise = null;
  });
}

export function guessInputExt(filename) {
  const match = /\.[a-zA-Z0-9]+$/.exec(filename || "");
  return match ? match[0] : ".bin";
}

// m4a and mp4 are byte-identical containers (AAC audio, no video) - just
// different extension conventions - so a source in either one can pass
// through as either.
const FORMAT_ALIASES = { m4a: ["m4a", "mp4"], mp4: ["m4a", "mp4"] };

// True only when the request asks for literally nothing to change: no DSP
// chain (preset "none"), no channel downmix or speed change (those are
// still real edits), and the requested output format is the same
// container the source is already in (or its alias - see
// FORMAT_ALIASES). When true, convert() skips ffmpeg entirely instead of
// round-tripping through a decode+re-encode that would only cost time and
// quietly lose a little quality for a file that was never going to change.
function canPassThrough(file, options) {
  if (options.preset !== "none" || options.slow || options.mono) return false;
  const sourceKey = guessInputExt(file.name).replace(/^\./, "").toLowerCase();
  const equivalents = FORMAT_ALIASES[sourceKey] || [sourceKey];
  return equivalents.includes(options.outputFormat);
}

async function runConversion(file, options, onProgress) {
  const ffmpeg = await loadEngine();
  const format = OUTPUT_FORMATS[options.outputFormat] || OUTPUT_FORMATS.mp3;
  const filters = buildFilters(options.preset, options.mono, options.slow);

  const inputName = `input${guessInputExt(file.name)}`;
  const outputName = `output.${format.ext}`;

  let lastProgress = 0;
  const onEngineProgress = ({ progress }) => {
    lastProgress = Math.min(1, Math.max(0, progress));
    if (onProgress) onProgress(lastProgress);
  };
  ffmpeg.on("progress", onEngineProgress);

  try {
    await ffmpeg.writeFile(inputName, await fetchFile(file));
    // -vn: many podcast episodes carry embedded cover art as an "attached
    // picture" stream. Without this, ffmpeg treats that image as video and
    // tries to re-encode it (seen in practice: a 2995x2995 JPEG re-encoded
    // to PNG at a degenerate frame rate), which is what actually caused the
    // "hangs" traced during testing - not a threading issue. We only ever
    // want audio, so drop video/attached-picture streams outright.
    const filterArgs = filters ? ["-af", filters] : [];
    const exitCode = await ffmpeg.exec(["-i", inputName, "-vn", ...filterArgs, ...format.args, outputName]);
    // exec() resolves (not rejects) when ffmpeg itself fails, leaving an
    // empty output file behind - without this the job showed "Done" and the
    // visitor downloaded a 0-byte file.
    if (exitCode !== 0) {
      throw new Error(`Conversion failed (ffmpeg exit code ${exitCode}).`);
    }

    // Ad-insertion CDNs (e.g. Omny, which serves traffic.omny.fm) splice ads
    // into the stream per-request, and an occasional bad splice point makes
    // ffmpeg's demuxer stop decoding partway through without raising an
    // error - exec() resolves normally but the output is a truncated
    // fragment (confirmed in practice: a ~45-minute episode came out as a
    // few seconds). ffmpeg's own progress reporting already reveals this
    // (progress stalls well short of 1.0), so use it to fail loudly instead
    // of silently handing back a broken file. A `lastProgress` that never
    // moved off 0 usually just means ffmpeg couldn't determine a duration
    // up front, which isn't this failure mode, so that case is left alone.
    if (lastProgress > 0 && lastProgress < 0.9) {
      throw new Error(
        `Conversion stopped early (reached ${Math.round(lastProgress * 100)}% of the episode's length) ` +
        `- the source audio likely has a splice glitch, which is common with ad-inserted episodes. ` +
        `Try converting again; the ad server may serve a clean copy next time.`
      );
    }

    const data = await ffmpeg.readFile(outputName);
    return new Blob([data.buffer], { type: format.mime });
  } finally {
    ffmpeg.off("progress", onEngineProgress);
    await ffmpeg.deleteFile(inputName).catch(() => {});
    await ffmpeg.deleteFile(outputName).catch(() => {});
  }
}

/**
 * @param {File|Blob} file
 * @param {{preset: string, mono: boolean, slow: number|null, outputFormat: string, raw?: boolean}} options
 * @param {(progress: number) => void} [onProgress] 0..1
 */
export async function convert(file, options, onProgress) {
  if (file.size > MAX_INPUT_BYTES) {
    const mb = Math.round(file.size / (1024 * 1024));
    throw new Error(
      `File is ${mb}MB, above the ~1.5GB limit this browser-based converter can handle in one pass.`
    );
  }

  // The "Only download" toggle: the visitor explicitly asked for the exact
  // original file, no options panel involved at all - hand it back
  // completely untouched, not even routed through canPassThrough's
  // format-matching logic below (which still re-containers when the
  // formats differ; this never does).
  if (options.raw) {
    if (onProgress) onProgress(1);
    return file;
  }

  if (canPassThrough(file, options)) {
    const format = OUTPUT_FORMATS[options.outputFormat] || OUTPUT_FORMATS.mp3;
    const buffer = await file.arrayBuffer();
    if (onProgress) onProgress(1);
    return new Blob([buffer], { type: format.mime });
  }

  // Engine errors arrive as plain strings, not Error objects - the ffmpeg
  // worker posts back `e.toString()` (vendor/ffmpeg/worker.js) - so a crash
  // has to be recognized by its text; an instanceof check never matches.
  const errorText = (err) => (err && err.message) || String(err);

  // Besides a stall (TimeoutError), the multi-threaded core can also hard-
  // crash outright with a WASM trap - confirmed on iOS WebKit, see isIOS()
  // above. Both failure modes get the same remedy: kill the engine and retry
  // once single-threaded.
  const isRetryable = (err) =>
    err instanceof TimeoutError ||
    /RuntimeError|memory access out of bounds|unreachable|Aborted\(/.test(errorText(err));

  // A long episode decoded to an uncompressed/lossless format (wav, flac)
  // can need close to a gigabyte of browser memory just for the output
  // audio data, on top of the input file and ffmpeg's own decode buffers -
  // confirmed in practice: a 1.5-hour episode to wav threw exactly this on
  // an ordinary Windows laptop. Retrying single-threaded wouldn't help (the
  // buffer is simply too big to allocate), so skip straight to a clear,
  // actionable message instead of the raw, cryptic browser error.
  const isOutOfMemoryError = (err) =>
    err instanceof RangeError ||
    /array buffer allocation failed|out of memory|cannot enlarge memory|\bOOM\b/i.test(errorText(err));
  const oomError = () =>
    new Error("The converted file was too big for your browser to hold in memory. See the FAQ below.");

  const attempt = () =>
    withStallWatchdog(
      (resetStall) =>
        runConversion(file, options, (p) => {
          resetStall();
          if (onProgress) onProgress(p);
        }),
      { stallMs: STALL_TIMEOUT_MS, maxMs: MAX_TOTAL_MS }
    );

  // Every failure path throws away the engine: after a crash it fails every
  // later exec on it too (confirmed in practice - one crashed job made every
  // following job in the queue fail instantly until the page was reloaded).
  try {
    return await attempt();
  } catch (err) {
    await resetEngine();
    if (isOutOfMemoryError(err)) throw oomError();
    if (!isRetryable(err)) throw err;

    const reason = err instanceof TimeoutError
      ? `stalled (${err.message}) - likely a multi-threaded ffmpeg.wasm deadlock`
      : `crashed (${errorText(err)}) - likely a multi-threaded ffmpeg.wasm/engine incompatibility`;
    console.warn(`[converter] conversion ${reason}. Retrying once on a fresh single-threaded core.`);
    forceSingleThreaded = true;

    try {
      return await attempt();
    } catch (retryErr) {
      await resetEngine();
      if (isOutOfMemoryError(retryErr)) throw oomError();
      if (retryErr instanceof TimeoutError) {
        throw new Error(
          "Conversion stalled twice, including on a single-threaded retry, with no progress happening " +
          "either time. This file may have a format issue the engine can't handle (podcast ad-insertion " +
          "CDNs sometimes serve malformed audio)."
        );
      }
      throw retryErr;
    }
  }
}
