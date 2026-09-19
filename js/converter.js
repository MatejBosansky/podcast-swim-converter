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

// Matches the proxy Function's own cap (functions/api/proxy.js) and the
// practical ceiling of ffmpeg.wasm's 32-bit WASM heap (~2GB total, so input
// + working buffers needs headroom below that).
export const MAX_INPUT_BYTES = 1.5 * 1024 * 1024 * 1024;

let enginePromise = null;

export function isCrossOriginIsolated() {
  return typeof self !== "undefined" && self.crossOriginIsolated === true;
}

async function loadEngine(onLog) {
  if (enginePromise) return enginePromise;

  enginePromise = (async () => {
    const ffmpeg = new FFmpeg();
    if (onLog) {
      ffmpeg.on("log", ({ message }) => onLog(message));
    }

    const multiThreaded = isCrossOriginIsolated();
    const pkg = multiThreaded ? "core-mt" : "core";
    const baseURL = `${CDN_BASE}/@ffmpeg/${pkg}@${CORE_VERSION}/dist/esm`;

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
