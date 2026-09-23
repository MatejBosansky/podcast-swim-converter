// Drives the real site in Chrome, Firefox, WebKit and the real Safari app the
// way a visitor would - RSS tab, List episodes, Convert - then checks every
// resulting file. Runs against the live site unless BASE_URL says otherwise.
//
//   npm test                                   (from this folder)
//   BROWSERS=firefox npm test
//   BASE_URL=http://localhost:8788 npm test
import { chromium, firefox, webkit } from "playwright";
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";

const BASE_URL = process.env.BASE_URL || "https://clearpodcasts.com";
const ENGINES = (process.env.BROWSERS || "chromium,firefox,webkit,safari").split(",").map((s) => s.trim());
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const QUEUE_TIMEOUT_MS = 25 * 60 * 1000;

const FEEDS = {
  npr: "https://feeds.npr.org/500005/podcast.xml",
  sme: "https://www.omnycontent.com/d/playlist/67682ce6-d1e9-437d-bd7e-b12201270fe1/1b9163b9-0283-44eb-b3a9-b23d014269d6/f3c26c85-8543-46e4-8ca9-b23d01426a0b/podcast.rss",
  sysk: "https://www.omnycontent.com/d/playlist/e73c998e-6e60-432f-8610-ae210140c5b1/a91018a4-ea4f-4130-bf55-ae270180c327/44710ecc-10bb-48d1-93c7-ae270180c33e/podcast.rss",
  daily: "https://feeds.simplecast.com/Sl5CSM3S",
  darknet: "https://podcast.darknetdiaries.com",
  bbc: "https://podcasts.files.bbci.co.uk/p02nq0gn.rss",
  m4aSource: "https://anchor.fm/s/736a9b4/podcast/rss",
  videoSource: "https://www.tagesschau.de/multimedia/sendung/tagesschau_in_100_sekunden/podcast-ts100-video-100~podcast.xml",
};

// [feed, episodes, options, label] - always the shortest episodes not already
// used, to keep a run quick. NPR is capped at 3: its 4th entry is a trailer
// whose feed lists 5 min but the file is 34 s, which would look truncated.
const PLAN = [
  ["sme", 2, { raw: true }, "download only"],
  ["sysk", 1, { raw: true }, "download only"],
  ["daily", 1, { raw: true }, "download only"],
  ["npr", 1, { raw: true }, "download only"],
  ["darknet", 1, { raw: true }, "download only"],
  ["npr", 1, { format: "mp3", preset: "mild", mono: true }, "mp3 mild mono"],
  ["npr", 1, { format: "m4a", preset: "strong", mono: true }, "m4a strong mono"],
  ["sme", 1, { format: "opus", preset: "mild", mono: false }, "opus mild stereo"],
  ["sme", 1, { format: "wav", preset: "mild", mono: true }, "wav mild mono"],
  ["sme", 1, { format: "flac", preset: "strong", mono: false }, "flac strong stereo"],
  ["videoSource", 1, { format: "ogg", preset: "none", mono: false, slow: "0.93" }, "ogg 0.93x (video source)"],
  ["daily", 1, { format: "mp4", preset: "mild", mono: true, slow: "1.25" }, "mp4 mild mono 1.25x"],
  ["m4aSource", 1, { format: "mp3", preset: "mild", mono: true }, "m4a source -> mp3"],
  ["m4aSource", 1, { format: "m4a", preset: "none", mono: false }, "m4a pass-through"],
  ["bbc", 1, { format: "mp3", preset: "mild", mono: true }, "BBC http link -> mp3"],
];

const EXPECTED_KIND = { mp3: "mp3", m4a: "mp4", mp4: "mp4", opus: "opus", ogg: "vorbis", wav: "wav", flac: "flac" };

// Captures every finished file (the app hands each result to
// URL.createObjectURL while its row still shows as in progress) and the
// converter's own log lines, which is how an engine crash-retry shows up.
function captureResults() {
  window.__results = [];
  window.__converterLog = [];
  for (const level of ["debug", "warn"]) {
    const log = console[level].bind(console);
    console[level] = (...args) => {
      const text = args.join(" ");
      if (text.includes("[converter]")) window.__converterLog.push(text);
      log(...args);
    };
  }
  const original = URL.createObjectURL.bind(URL);
  URL.createObjectURL = (obj) => {
    const url = original(obj);
    const row = [...document.querySelectorAll("#jobs-body tr")].find((tr) =>
      tr.querySelector(".badge-processing, .badge-downloading"));
    if (obj instanceof Blob && row && !/javascript|wasm/.test(obj.type)) {
      window.__results.push({ title: row.cells[0].textContent, blob: obj, url });
    }
    return url;
  };
}

async function loadFeed(page, feedUrl) {
  return page.evaluate(async (url) => {
    document.querySelector('.tab-btn[data-tab="rss"]').click();
    document.getElementById("rss-url").value = url;
    document.getElementById("rss-list-btn").click();
    for (let i = 0; i < 160; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const err = document.querySelector("#rss-status .error-text");
      if (err) return { error: err.textContent };
      if (document.querySelector("#rss-episodes .episode-row")) return {};
    }
    return { error: "feed didn't load within 40s" };
  }, feedUrl);
}

async function queueShortest(page, count, opts, used) {
  return page.evaluate(({ count, opts, used }) => {
    const minutes = (meta) => {
      const h = /(\d+)h\s*(\d+)m/.exec(meta);
      if (h) return Number(h[1]) * 60 + Number(h[2]);
      const m = /(\d+)\s*min/.exec(meta);
      return m ? Number(m[1]) : Infinity;
    };
    const toggle = document.getElementById("opt-processing-enabled");
    toggle.checked = !opts.raw;
    toggle.dispatchEvent(new Event("change"));
    if (!opts.raw) {
      document.getElementById("opt-preset").value = opts.preset;
      document.getElementById("opt-mono").value = String(opts.mono);
      document.getElementById("opt-slow").value = opts.slow || "";
      document.getElementById("opt-format").value = opts.format;
    }
    const picks = [...document.querySelectorAll("#rss-episodes .episode-row")]
      .map((row) => ({
        title: row.querySelector("span").textContent,
        minutes: minutes(row.querySelector(".meta")?.textContent || ""),
        button: row.querySelector("button"),
      }))
      .filter((x) => !x.button.disabled && !used.includes(x.title))
      .sort((a, b) => a.minutes - b.minutes)
      .slice(0, count);
    picks.forEach((x) => x.button.click());
    return picks.map(({ title, minutes }) => ({ title, minutes }));
  }, { count, opts, used });
}

async function waitForQueue(page, name) {
  const start = Date.now();
  let lastLine = "";
  while (Date.now() - start < QUEUE_TIMEOUT_MS) {
    const { busy, done, failed, total } = await page.evaluate(() => {
      const badges = [...document.querySelectorAll("#jobs-body .badge")];
      const count = (cls) => badges.filter((b) => b.classList.contains(cls)).length;
      return {
        busy: badges.some((b) => /badge-(queued|downloading|processing)/.test(b.className)),
        done: count("badge-done"),
        failed: count("badge-error"),
        total: badges.length,
      };
    });
    const line = `  ${name}: ${done + failed}/${total} finished${failed ? `, ${failed} failed` : ""}`;
    if (line !== lastLine) {
      console.log(line);
      lastLine = line;
    }
    if (!busy) return true;
    await sleep(3000);
  }
  return false;
}

// Reads back every job row and inspects every captured file: container from
// its first bytes, sample rate where the header carries it, and playable
// length via the engine's own <audio> element (null if it can't play that
// format - a limit of the browser, not the file).
async function inspect(page) {
  return page.evaluate(async () => {
    const rows = [...document.querySelectorAll("#jobs-body tr")].map((tr) => ({
      title: tr.cells[0].textContent,
      status: tr.querySelector(".badge").textContent,
      error: tr.querySelector(".error-text")?.textContent || "",
    }));
    const files = {};
    for (const r of window.__results) {
      const b = new Uint8Array(await r.blob.slice(0, 64).arrayBuffer());
      const s = String.fromCharCode(...b);
      const dv = new DataView(b.buffer);
      let kind = "unknown";
      let rate = null;
      if (s.startsWith("ID3") || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) kind = "mp3";
      else if (s.slice(4, 8) === "ftyp") kind = "mp4";
      else if (s.startsWith("OggS")) {
        kind = s.includes("OpusHead") ? "opus" : "vorbis";
        if (kind === "vorbis") rate = dv.getUint32(s.indexOf("vorbis") + 11, true);
      } else if (s.startsWith("RIFF") && s.slice(8, 12) === "WAVE") { kind = "wav"; rate = dv.getUint32(24, true); }
      else if (s.startsWith("fLaC")) { kind = "flac"; rate = dv.getUint32(18) >>> 12; }
      const played = await new Promise((resolve) => {
        const a = new Audio();
        let done = false;
        const finish = (v) => { if (!done) { done = true; resolve(v); } };
        a.preload = "metadata";
        a.onloadedmetadata = () => finish(Number.isFinite(a.duration) ? a.duration / 60 : null);
        a.onerror = () => finish(null);
        setTimeout(() => finish(null), 15000);
        a.src = r.url;
      });
      files[r.title] = { kind, rate, mb: r.blob.size / 1048576, played };
    }
    return { rows, files, converterLog: window.__converterLog };
  });
}

function judge(job, row, file) {
  if (!row) return ["FAIL", "never appeared in the job list"];
  if (row.status !== "Done") return ["FAIL", row.error || row.status];
  if (!file || file.mb === 0) return ["FAIL", "no file produced"];
  if (file.kind === "unknown") return ["FAIL", "file isn't a recognizable audio format"];
  const want = job.opts.raw ? null : EXPECTED_KIND[job.opts.format];
  if (want && file.kind !== want) return ["FAIL", `expected ${want}, got ${file.kind}`];
  if (!job.opts.raw && job.opts.preset !== "none" && file.rate && file.rate !== 44100) {
    return ["FAIL", `sample rate ${file.rate} Hz, expected 44100`];
  }
  if (file.played == null) return ["OK", `this engine can't preview ${file.kind}`];
  const expected = job.minutes / Number(job.opts.slow || 1);
  if (Number.isFinite(expected) && file.played < expected * 0.9) {
    return ["WARN", `plays ${file.played.toFixed(1)} min, feed lists ${expected.toFixed(0)}`];
  }
  return ["OK", ""];
}

async function openPlaywright(name) {
  const launcher = { chromium, firefox, webkit }[name];
  if (!launcher) throw new Error(`unknown browser "${name}"`);
  const browser = await launcher.launch(name === "chromium" ? { channel: "chrome" } : {});
  const page = await browser.newPage();
  return {
    goto: (url) => page.goto(url, { waitUntil: "load" }),
    evaluate: (fn, arg) => page.evaluate(fn, arg),
    close: () => browser.close(),
  };
}

// The real Safari app, through Apple's safaridriver (plain W3C WebDriver over
// HTTP) - Playwright's "webkit" is its own build of the engine, not Safari.
// Opens a visible Safari window; touching it ends the automation session.
async function openSafari() {
  const port = 4545;
  const base = `http://127.0.0.1:${port}`;
  const driver = spawn("safaridriver", ["-p", String(port)], { stdio: "ignore" });
  const call = async (method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    });
    const json = await res.json();
    if (!res.ok) throw new Error(json.value?.message || `WebDriver HTTP ${res.status}`);
    return json.value;
  };
  for (let i = 0; ; i++) {
    try {
      await fetch(base + "/status");
      break;
    } catch {
      if (i > 40) {
        driver.kill();
        throw new Error("safaridriver didn't start");
      }
      await sleep(250);
    }
  }
  let sessionId;
  try {
    ({ sessionId } = await call("POST", "/session", { capabilities: { alwaysMatch: { browserName: "safari" } } }));
  } catch (err) {
    driver.kill();
    throw new Error(`${err.message} (one-time setup: run \`safaridriver --enable\`, and turn on "Allow remote automation" in Safari's Developer settings)`);
  }
  await call("POST", `/session/${sessionId}/timeouts`, { script: 15 * 60 * 1000, pageLoad: 60000 });
  return {
    goto: (url) => call("POST", `/session/${sessionId}/url`, { url }),
    evaluate: async (fn, arg) => {
      const script = `const done = arguments[arguments.length - 1];
        Promise.resolve((${fn})(arguments[0])).then(
          (value) => done({ value }),
          (e) => done({ error: String((e && e.message) || e) }));`;
      const out = await call("POST", `/session/${sessionId}/execute/async`, { script, args: [arg ?? null] });
      if (out?.error) throw new Error(out.error);
      return out?.value;
    },
    close: async () => {
      await call("DELETE", `/session/${sessionId}`).catch(() => {});
      driver.kill();
    },
  };
}

async function runEngine(name) {
  const page = name === "safari" ? await openSafari() : await openPlaywright(name);
  let jobs, finished, minutesTaken, isolated, rows, files, converterLog;
  try {
    await page.goto(BASE_URL);
    await page.evaluate(captureResults);
    isolated = await page.evaluate(() => self.crossOriginIsolated);

    jobs = [];
    const used = [];
    for (const [feed, count, opts, label] of PLAN) {
      const loaded = await loadFeed(page, FEEDS[feed]);
      if (loaded.error) {
        jobs.push({ label, feed, opts, title: `(${feed} feed)`, minutes: NaN, feedError: loaded.error });
        continue;
      }
      for (const pick of await queueShortest(page, count, opts, used)) {
        used.push(pick.title);
        jobs.push({ label, feed, opts, ...pick });
      }
    }
    const started = Date.now();
    finished = await waitForQueue(page, name);
    minutesTaken = (Date.now() - started) / 60000;
    ({ rows, files, converterLog } = await inspect(page));
  } finally {
    await page.close();
  }

  const results = jobs.map((job) => {
    const [verdict, note] = job.feedError
      ? ["FAIL", `feed error: ${job.feedError}`]
      : judge(job, rows.find((r) => r.title === job.title), files[job.title]);
    const f = files[job.title];
    return {
      test: job.label,
      episode: job.title.slice(0, 38),
      result: verdict,
      file: f ? `${f.kind}${f.rate ? " @" + f.rate : ""}, ${f.mb.toFixed(1)} MB` : "",
      note,
    };
  });
  return {
    engine: name,
    crossOriginIsolated: isolated,
    // The converter picks its multi-threaded core whenever the page is
    // cross-origin isolated (except on iOS); its "loading" log line can fire
    // before captureResults is installed, so it isn't a reliable source.
    engineCore: isolated ? "core-mt" : "core",
    crashRetries: converterLog.filter((l) => l.includes("Retrying")),
    finished,
    minutesTaken: Number(minutesTaken.toFixed(1)),
    results,
  };
}

const report = [];
let failures = 0;
console.log(`Testing ${BASE_URL} in: ${ENGINES.join(", ")}\n`);
for (const name of ENGINES) {
  let r;
  try {
    r = await runEngine(name);
  } catch (err) {
    r = { engine: name, fatal: String(err.message || err).split("\n")[0], results: [] };
  }
  report.push(r);
  failures += r.fatal ? 1 : r.results.filter((x) => x.result === "FAIL").length;
  console.log(`=== ${name} ===`);
  if (r.fatal) {
    console.log(`  could not run: ${r.fatal}\n`);
    continue;
  }
  console.log(`  multi-threaded: ${r.crossOriginIsolated}, engine core: ${r.engineCore}, queue took ${r.minutesTaken} min${r.finished ? "" : " (TIMED OUT)"}`);
  if (r.crashRetries.length) console.log(`  engine crash-retries: ${r.crashRetries.length}`);
  console.table(r.results);
  await mkdir(new URL("./results/", import.meta.url), { recursive: true });
  await writeFile(new URL("./results/last-run.json", import.meta.url), JSON.stringify(report, null, 2));
}
console.log(failures ? `\n${failures} failure(s).` : "\nAll passed.");
process.exit(failures ? 1 : 0);
