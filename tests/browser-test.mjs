// Drives the real site in Chrome, Firefox, WebKit and the real Safari app the
// way visitors actually use it - search a show by name on the Apple Podcasts
// tab (PodcastIndex as the backup), Browse episodes, Convert - then checks
// every resulting file. Runs against the live site unless BASE_URL says
// otherwise.
//
//   npm test                                   (from this folder)
//   npm test -- msedge firefox                 (pick browsers by name)
//   BASE_URL=http://localhost:8788 npm test
//
// Browsers: chromium (installed Chrome), msedge (installed Edge), firefox,
// webkit, safari (the real app, macOS only), android (Chrome on a
// USB-connected phone).
import { chromium, firefox, webkit } from "playwright";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";

const BASE_URL = process.env.BASE_URL || "https://clearpodcasts.com";
const DEFAULT_BROWSERS = { darwin: "chromium,firefox,webkit,safari", win32: "msedge,firefox" }[process.platform] || "chromium,firefox,webkit";
const ENGINES = (process.argv.length > 2 ? process.argv.slice(2) : (process.env.BROWSERS || DEFAULT_BROWSERS).split(","))
  .map((s) => s.trim())
  .filter(Boolean);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const QUEUE_TIMEOUT_MS = 25 * 60 * 1000;

const TABS = {
  apple: { tab: "itunes", input: "itunes-url", button: "itunes-btn", status: "itunes-status", candidates: "itunes-candidates", episodes: "itunes-episodes" },
  podcastindex: { tab: "podcastindex", input: "pi-url", button: "pi-btn", status: "pi-status", candidates: "pi-candidates", episodes: "pi-episodes" },
};
// A show's episode list slower than this is reported as a warning.
const SLOW_LIST_SECONDS = 15;

const RAW = { raw: true };
// Each show is searched once and its jobs queued from that one episode list.
// `match` picks the right search result ("Show name — Author"). Jobs take
// the shortest episodes not already used, to keep a run quick. NPR stays at
// 3 jobs: its 4th entry is a trailer whose feed lists 5 min but the file is
// 34 s, which would look truncated.
const PLAN = [
  { via: "apple", query: "Dobré ráno SME", match: "denníka SME", jobs: [
    [2, RAW, "download only"],
    [1, { format: "opus", preset: "mild", mono: false }, "opus mild stereo"],
    [1, { format: "wav", preset: "mild", mono: true }, "wav mild mono"],
    [1, { format: "flac", preset: "strong", mono: false }, "flac strong stereo"],
  ] },
  { via: "apple", query: "Stuff You Should Know", match: "Stuff You Should Know —", jobs: [
    [1, RAW, "download only"],
  ] },
  { via: "apple", query: "The Daily New York Times", match: "The Daily — The New York Times", jobs: [
    [1, RAW, "download only"],
    [1, { format: "mp4", preset: "mild", mono: true, slow: "1.25" }, "mp4 mild mono 1.25x"],
  ] },
  { via: "apple", query: "NPR News Now", match: "NPR News Now —", jobs: [
    [1, RAW, "download only"],
    [1, { format: "mp3", preset: "mild", mono: true }, "mp3 mild mono"],
    [1, { format: "m4a", preset: "strong", mono: true }, "m4a strong mono"],
  ] },
  { via: "apple", query: "Darknet Diaries", match: "Darknet Diaries —", jobs: [
    [1, RAW, "download only"],
  ] },
  { via: "apple", query: "BBC Global News Podcast", match: "Global News Podcast —", jobs: [
    [1, { format: "mp3", preset: "mild", mono: true }, "mp3 mild mono (http:// audio)"],
  ] },
  { via: "apple", query: "DeliaTech Talk", match: "DeliaTech", jobs: [
    [1, { format: "mp3", preset: "mild", mono: true }, "m4a source -> mp3"],
    [1, { format: "m4a", preset: "none", mono: false }, "m4a pass-through"],
  ] },
  { via: "apple", query: "tagesschau in 100 Sekunden", match: "tagesschau in 100 Sekunden —", jobs: [
    [1, { format: "ogg", preset: "none", mono: false, slow: "0.93" }, "ogg 0.93x (video podcast)"],
  ] },
  // The backup path, for when Apple's search doesn't find a show.
  { via: "podcastindex", query: "Dobré ráno SME", match: "denníka SME", jobs: [
    [1, { format: "mp3", preset: "mild", mono: true }, "mp3 mild mono"],
  ] },
  { via: "podcastindex", query: "Stuff You Should Know", match: "Stuff You Should Know —", jobs: [
    [1, RAW, "download only"],
  ] },
  { via: "podcastindex", query: "Darknet Diaries", match: "Darknet Diaries —", jobs: [
    [1, { format: "m4a", preset: "strong", mono: true }, "m4a strong mono"],
  ] },
];

const EXPECTED_KIND = { mp3: "mp3", m4a: "mp4", mp4: "mp4", opus: "opus", ogg: "vorbis", wav: "wav", flac: "flac" };

// Captures every finished file (the app hands each result to
// URL.createObjectURL while its row still shows as in progress) and the
// converter's own log lines, which is how an engine crash-retry shows up.
function captureResults() {
  window.__results = [];
  window.__converterLog = [];
  // Phones pause Chrome when the screen sleeps, which would stall a run.
  navigator.wakeLock?.request("screen").catch(() => {});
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

// Searches a show by name, picks the matching result and presses "Browse
// episodes". Returns how long the episode list took to appear.
async function openShow(page, ids, query, match) {
  return page.evaluate(async ({ ids, query, match }) => {
    const $ = (id) => document.getElementById(id);
    const waitFor = async (check, ms) => {
      for (let t = 0; t < ms; t += 250) {
        const hit = check();
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 250));
      }
      return null;
    };
    const statusError = () => $(ids.status).querySelector(".error-text")?.textContent;
    document.querySelector(`.tab-btn[data-tab="${ids.tab}"]`).click();
    $(ids.input).value = query;
    $(ids.button).click();
    const searched = await waitFor(() => statusError() || $(ids.candidates).querySelector(".candidate-row"), 20000);
    if (!searched || typeof searched === "string") return { error: searched || "no search results within 20s" };
    const results = [...$(ids.candidates).querySelectorAll(".candidate-row")];
    const pick = results.find((r) => r.textContent.toLowerCase().includes(match.toLowerCase()));
    if (!pick) {
      return { error: `no result matching "${match}" (got: ${results.map((r) => r.querySelector("span").textContent).join(" | ").slice(0, 200)})` };
    }
    const start = performance.now();
    pick.querySelector("button").click();
    const listed = await waitFor(() => statusError() || $(ids.episodes).querySelector(".episode-row"), 90000);
    if (!listed || typeof listed === "string") return { error: listed || "episode list didn't appear within 90s" };
    return { seconds: (performance.now() - start) / 1000 };
  }, { ids, query, match });
}

async function queueShortest(page, episodesId, count, opts, used) {
  return page.evaluate(({ episodesId, count, opts, used }) => {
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
    const picks = [...document.querySelectorAll(`#${episodesId} .episode-row`)]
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
  }, { episodesId, count, opts, used });
}

async function waitForQueue(page, name) {
  const start = Date.now();
  let lastCount = "";
  let lastPrint = 0;
  while (Date.now() - start < QUEUE_TIMEOUT_MS) {
    const { busy, done, failed, total, current } = await page.evaluate(() => {
      const rows = [...document.querySelectorAll("#jobs-body tr")];
      const badges = rows.map((tr) => tr.querySelector(".badge"));
      const count = (cls) => badges.filter((b) => b.classList.contains(cls)).length;
      const active = rows.find((tr) => tr.querySelector(".badge-downloading, .badge-processing"));
      return {
        busy: badges.some((b) => /badge-(queued|downloading|processing)/.test(b.className)),
        done: count("badge-done"),
        failed: count("badge-error"),
        total: badges.length,
        current: active ? `${active.querySelector(".badge").textContent} (${active.cells[0].textContent.slice(0, 40)})` : "",
      };
    });
    // A line whenever a job finishes, and at least every 30s otherwise - one
    // long conversion on a phone can take minutes and would look frozen.
    const countText = `${done + failed}/${total} finished${failed ? `, ${failed} failed` : ""}`;
    if (countText !== lastCount || Date.now() - lastPrint >= 30000) {
      console.log(`  ${name}: ${countText}${current ? ` | now: ${current}` : ""}`);
      lastCount = countText;
      lastPrint = Date.now();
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
  const channel = { chromium: "chrome", msedge: "msedge" }[name];
  const launcher = channel ? chromium : { firefox, webkit }[name];
  if (!launcher) throw new Error(`unknown browser "${name}" - use chromium, msedge, firefox, webkit, safari or android`);
  const browser = await launcher.launch(channel ? { channel } : {});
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

// Chrome on an Android phone plugged in over USB, with USB debugging on.
// Attaches to the debugging connection Chrome already opens for USB
// debugging (the one desktop Chrome's chrome://inspect uses) rather than
// Playwright's Android launcher, which restarts Chrome with custom switches
// and so needs the chrome://flags "Enable command line on non-rooted
// devices" setting. The test page is opened like a tapped link (an Android
// VIEW intent), which puts it in a foreground tab - a tab created over the
// debugging connection opens in the background, where Android freezes it
// and it never finishes loading. The tab is closed at the end.
async function openAndroid() {
  const adb = (...args) => execFileSync("adb", args, { encoding: "utf8" }).trim();
  const connected = adb("devices").split("\n").slice(1).filter((line) => /\tdevice$/.test(line));
  if (!connected.length) {
    throw new Error("no Android phone found - plug it in with USB debugging on and tap Allow on the phone (check with `adb devices`)");
  }
  const testUrl = new URL(BASE_URL);
  testUrl.searchParams.set("autotest", String(Date.now()));
  adb("shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", testUrl.href, "com.android.chrome");
  const port = 9223;
  adb("forward", `tcp:${port}`, "localabstract:chrome_devtools_remote");
  const unforward = () => { try { adb("forward", "--remove", `tcp:${port}`); } catch {} };
  let browser;
  for (let attempt = 1; !browser; attempt++) {
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    } catch (err) {
      if (attempt >= 20) {
        unforward();
        throw new Error(`couldn't connect to Chrome on the phone: ${err.message.split("\n")[0]}`);
      }
      await sleep(500);
    }
  }
  let page;
  for (let i = 0; i < 40 && !page; i++) {
    page = browser.contexts()[0].pages().find((p) => p.url() === testUrl.href);
    if (!page) await sleep(500);
  }
  if (!page) {
    await browser.close().catch(() => {});
    unforward();
    throw new Error("Chrome on the phone didn't open the test page within 20s - is the phone unlocked?");
  }
  return {
    goto: () => page.waitForLoadState("load", { timeout: 60000 }),
    evaluate: (fn, arg) => page.evaluate(fn, arg),
    close: async () => {
      await page.close().catch(() => {});
      await browser.close().catch(() => {});
      unforward();
    },
  };
}

async function runEngine(name) {
  const open = { safari: openSafari, android: openAndroid }[name];
  const page = open ? await open() : await openPlaywright(name);
  let jobs, finished, minutesTaken, isolated, rows, files, converterLog;
  try {
    await page.goto(BASE_URL);
    await page.evaluate(captureResults);
    isolated = await page.evaluate(() => self.crossOriginIsolated);

    jobs = [];
    const used = [];
    for (const show of PLAN) {
      const ids = TABS[show.via];
      const via = show.via === "apple" ? "Apple" : "PodcastIndex";
      const opened = await openShow(page, ids, show.query, show.match);
      for (const [count, opts, label] of show.jobs) {
        if (opened.error) {
          jobs.push({ label, via, opts, title: `(search "${show.query}")`, minutes: NaN, setupError: opened.error });
          continue;
        }
        for (const pick of await queueShortest(page, ids.episodes, count, opts, used)) {
          used.push(pick.title);
          jobs.push({ label, via, opts, listSeconds: opened.seconds, ...pick });
        }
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
    let [verdict, note] = job.setupError
      ? ["FAIL", job.setupError]
      : judge(job, rows.find((r) => r.title === job.title), files[job.title]);
    if (job.listSeconds > SLOW_LIST_SECONDS) {
      if (verdict === "OK") verdict = "WARN";
      note = [note, `episode list took ${Math.round(job.listSeconds)}s`].filter(Boolean).join("; ");
    }
    const f = files[job.title];
    return {
      via: job.via,
      test: job.label,
      episode: job.title.slice(0, 34),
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
