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

// Multi-threaded ffmpeg.wasm (core-mt) has a known category of production
// deadlocks (confirmed on real podcast audio during testing: exec() never
// resolved, zero log output, on a file well under a minute long). There's no
// fix on our side for that - it's a bug in ffmpeg.wasm's threaded build -
// so instead: watch for it, kill the stuck engine, and retry once on the
// single-threaded core, which doesn't share that failure mode.
// Floor covers small/stuck files fast; the per-MB allowance keeps genuinely
// long, slow (e.g. old-phone) conversions from being killed prematurely.
const WATCHDOG_FLOOR_MS = 2 * 60 * 1000;
const WATCHDOG_MS_PER_MB = 4000;

let enginePromise = null;
let forceSingleThreaded = false;

class TimeoutError extends Error {}

export function isCrossOriginIsolated() {
  return typeof self !== "undefined" && self.crossOriginIsolated === true;
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new TimeoutError(`Timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); }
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

function guessInputExt(filename) {
  const match = /\.[a-zA-Z0-9]+$/.exec(filename || "");
  return match ? match[0] : ".bin";
}

async function runConversion(file, options, onProgress) {
  const ffmpeg = await loadEngine();
  const format = OUTPUT_FORMATS[options.outputFormat] || OUTPUT_FORMATS.mp3;
  const filters = buildFilters(options.preset, options.mono, options.slow);

  const inputName = `input${guessInputExt(file.name)}`;
  const outputName = `output.${format.ext}`;

  const onEngineProgress = ({ progress }) => {
    if (onProgress) onProgress(Math.min(1, Math.max(0, progress)));
  };
  if (onProgress) ffmpeg.on("progress", onEngineProgress);

  try {
    await ffmpeg.writeFile(inputName, await fetchFile(file));
    await ffmpeg.exec(["-i", inputName, "-af", filters, ...format.args, outputName]);
    const data = await ffmpeg.readFile(outputName);
    return new Blob([data.buffer], { type: format.mime });
  } finally {
    if (onProgress) ffmpeg.off("progress", onEngineProgress);
    await ffmpeg.deleteFile(inputName).catch(() => {});
    await ffmpeg.deleteFile(outputName).catch(() => {});
  }
}

/**
 * @param {File|Blob} file
 * @param {{preset: string, mono: boolean, slow: number|null, outputFormat: string}} options
 * @param {(progress: number) => void} [onProgress] 0..1
 */
export async function convert(file, options, onProgress) {
  if (file.size > MAX_INPUT_BYTES) {
    const mb = Math.round(file.size / (1024 * 1024));
    throw new Error(
      `File is ${mb}MB, above the ~1.5GB limit this browser-based converter can handle in one pass.`
    );
  }

  const timeoutMs = Math.max(WATCHDOG_FLOOR_MS, (file.size / (1024 * 1024)) * WATCHDOG_MS_PER_MB);

  try {
    return await withTimeout(runConversion(file, options, onProgress), timeoutMs);
  } catch (err) {
    if (!(err instanceof TimeoutError)) throw err;

    console.warn(
      `[converter] conversion stalled past ${Math.round(timeoutMs / 1000)}s - likely a multi-threaded ` +
      `ffmpeg.wasm deadlock. Killing the engine and retrying once on the single-threaded core.`
    );
    forceSingleThreaded = true;
    await resetEngine();

    try {
      return await withTimeout(runConversion(file, options, onProgress), timeoutMs);
    } catch (retryErr) {
      if (retryErr instanceof TimeoutError) {
        throw new Error(
          "Conversion timed out twice, including a single-threaded retry. This file may have a format " +
          "issue the engine can't handle (podcast ad-insertion CDNs sometimes serve malformed audio)."
        );
      }
      throw retryErr;
    }
  }
}
