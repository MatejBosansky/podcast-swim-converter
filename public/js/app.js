import { convert, preloadEngine } from "./converter.js";
import { listRssEpisodes, fetchEpisodeAudio } from "./rss.js";
import { resolveSpotifyToFeeds } from "./spotify.js";
import { resolvePocketCastsToFeeds } from "./pocketcasts.js";
import { resolveItunesToFeeds } from "./itunes-lookup.js";

// ---- Tabs -----------------------------------------------------------------

for (const btn of document.querySelectorAll(".tab-btn")) {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.add("hidden"));
    btn.classList.add("active");
    document.getElementById(`tab-${btn.dataset.tab}`).classList.remove("hidden");
  });
}

function switchToTab(name) {
  document.querySelector(`.tab-btn[data-tab="${name}"]`)?.click();
}

// ---- Options ----------------------------------------------------------

const presetSelect = document.getElementById("opt-preset");
const monoSelect = document.getElementById("opt-mono");
const slowInput = document.getElementById("opt-slow");

function currentOptions() {
  const preset = presetSelect.value;
  const noProcessing = preset === "none";
  const mono = !noProcessing && monoSelect.value === "true";
  const slowRaw = noProcessing ? "" : slowInput.value.trim();
  const slow = slowRaw ? Number(slowRaw) : null;
  const outputFormat = document.getElementById("opt-format").value;
  return { preset, mono, slow, outputFormat };
}

// "none" means literally no processing - grey out the controls that would
// otherwise contradict that (their values are also ignored in currentOptions
// above regardless of what's shown here).
presetSelect.addEventListener("change", () => {
  const noProcessing = presetSelect.value === "none";
  monoSelect.disabled = noProcessing;
  slowInput.disabled = noProcessing;
});

// ---- Job queue ----------------------------------------------------------

/** @typedef {{id: number, title: string, status: string, progress: number,
 *  options: object, error: string|null, resultUrl: string|null,
 *  resultName: string|null, getFile: () => Promise<File>}} Job */

/** @type {Job[]} */
const jobs = [];
let nextJobId = 1;
let processing = false;

const jobsBody = document.getElementById("jobs-body");
const jobsTable = document.getElementById("jobs-table");
const jobsEmpty = document.getElementById("jobs-empty");

function addJob({ title, getFile }) {
  const job = {
    id: nextJobId++,
    title,
    status: "queued",
    progress: 0,
    options: currentOptions(),
    error: null,
    resultUrl: null,
    resultName: null,
    getFile,
  };
  jobs.push(job);
  renderJobs();
  processQueue();
  return job;
}

function statusLabel(job) {
  switch (job.status) {
    case "queued": return "Queued";
    case "downloading": return "Fetching…";
    case "processing": return `Processing ${Math.round(job.progress * 100)}%`;
    case "done": return "Done";
    case "error": return "Error";
    default: return job.status;
  }
}

function renderJobs() {
  if (jobs.length === 0) {
    jobsEmpty.style.display = "";
    jobsTable.style.display = "none";
    return;
  }
  jobsEmpty.style.display = "none";
  jobsTable.style.display = "";

  jobsBody.innerHTML = "";
  for (const job of jobs) {
    const tr = document.createElement("tr");

    const titleTd = document.createElement("td");
    titleTd.textContent = job.title;
    tr.appendChild(titleTd);

    const statusTd = document.createElement("td");
    const badge = document.createElement("span");
    badge.className = `badge badge-${job.status}`;
    badge.textContent = statusLabel(job);
    statusTd.appendChild(badge);
    if (job.status === "processing" || job.status === "downloading") {
      const track = document.createElement("div");
      track.className = "progress-track";
      const fill = document.createElement("div");
      fill.className = "progress-fill";
      fill.style.width = `${Math.round((job.status === "processing" ? job.progress : 0.05) * 100)}%`;
      track.appendChild(fill);
      statusTd.appendChild(track);
    }
    if (job.status === "error" && job.error) {
      const err = document.createElement("div");
      err.className = "error-text";
      err.textContent = job.error;
      statusTd.appendChild(err);
    }
    tr.appendChild(statusTd);

    const actionTd = document.createElement("td");
    if (job.status === "done" && job.resultUrl) {
      const a = document.createElement("a");
      a.href = job.resultUrl;
      a.download = job.resultName;
      a.textContent = "Download";
      const btn = document.createElement("button");
      btn.className = "small";
      btn.textContent = "Download";
      btn.addEventListener("click", () => a.click());
      actionTd.appendChild(btn);
    }
    tr.appendChild(actionTd);

    jobsBody.appendChild(tr);
  }
}

async function processQueue() {
  if (processing) return;
  processing = true;
  try {
    let job;
    while ((job = jobs.find((j) => j.status === "queued"))) {
      try {
        job.status = "downloading";
        renderJobs();
        const file = await job.getFile();

        job.status = "processing";
        job.progress = 0;
        renderJobs();
        const blob = await convert(file, job.options, (p) => {
          job.progress = p;
          renderJobs();
        });

        job.status = "done";
        job.resultUrl = URL.createObjectURL(blob);
        job.resultName = resultFilename(job.title, job.options.outputFormat);
      } catch (err) {
        job.status = "error";
        job.error = err && err.message ? err.message : String(err);
      }
      renderJobs();
    }
  } finally {
    processing = false;
  }
}

function resultFilename(title, ext) {
  const base = title.replace(/\.[a-zA-Z0-9]+$/, "").replace(/[\\/:*?"<>|]+/g, "_").trim() || "episode";
  return `${base}_swim.${ext}`;
}

// ---- Upload tab -----------------------------------------------------------

document.getElementById("file-input").addEventListener("change", (e) => {
  const files = Array.from(e.target.files || []);
  for (const file of files) {
    addJob({ title: file.name, getFile: async () => file });
  }
  e.target.value = "";
});

// ---- RSS tab ----------------------------------------------------------

const rssStatus = document.getElementById("rss-status");
const rssEpisodesEl = document.getElementById("rss-episodes");

function setStatus(el, message, kind = "muted") {
  el.innerHTML = "";
  if (!message) return;
  const p = document.createElement("p");
  p.textContent = message;
  if (kind === "error") p.className = "error-text";
  el.appendChild(p);
}

async function listAndRenderEpisodes(feedUrl) {
  setStatus(rssStatus, "Loading feed…");
  rssEpisodesEl.innerHTML = "";
  try {
    const episodes = await listRssEpisodes(feedUrl);
    setStatus(rssStatus, `${episodes.length} episode(s) found.`);
    for (const ep of episodes) {
      const row = document.createElement("div");
      row.className = "episode-row";

      const label = document.createElement("span");
      label.textContent = ep.title;

      const meta = document.createElement("span");
      meta.className = "meta";
      meta.textContent = ep.pubDate || "";

      const btn = document.createElement("button");
      btn.className = "small";
      btn.textContent = "Convert";
      btn.addEventListener("click", () => {
        // Immediate feedback at the click point - the Jobs table can be far
        // below a long episode list, so without this a click looks like it
        // did nothing until you scroll down.
        btn.textContent = "Queued";
        btn.disabled = true;
        addJob({ title: ep.title, getFile: () => fetchEpisodeAudio(ep.audioUrl) });
      });

      const left = document.createElement("div");
      left.appendChild(label);
      left.appendChild(document.createElement("br"));
      left.appendChild(meta);

      row.appendChild(left);
      row.appendChild(btn);
      rssEpisodesEl.appendChild(row);
    }
  } catch (err) {
    setStatus(rssStatus, err.message || String(err), "error");
  }
}

document.getElementById("rss-list-btn").addEventListener("click", () => {
  const url = document.getElementById("rss-url").value.trim();
  if (!url) return;
  listAndRenderEpisodes(url);
});

// ---- Spotify / Pocket Casts tabs: both resolve to iTunes-matched RSS -----

function renderCandidates(container, candidates) {
  container.innerHTML = "";
  for (const candidate of candidates) {
    const row = document.createElement("div");
    row.className = "candidate-row";

    const label = document.createElement("span");
    label.textContent = `${candidate.showName} — ${candidate.artist}`;

    const btn = document.createElement("button");
    btn.className = "small";
    btn.textContent = "Browse episodes";
    btn.addEventListener("click", () => {
      document.getElementById("rss-url").value = candidate.feedUrl;
      switchToTab("rss");
      listAndRenderEpisodes(candidate.feedUrl);
    });

    row.appendChild(label);
    row.appendChild(btn);
    container.appendChild(row);
  }
}

function wireLinkResolver({ buttonId, inputId, statusId, candidatesEl, resolve, noMatchHint }) {
  const statusEl = document.getElementById(statusId);
  const candidatesContainer = document.getElementById(candidatesEl);

  document.getElementById(buttonId).addEventListener("click", async () => {
    const url = document.getElementById(inputId).value.trim();
    if (!url) return;

    setStatus(statusEl, "Looking up show…");
    candidatesContainer.innerHTML = "";
    try {
      const { title, candidates } = await resolve(url);
      if (candidates.length === 0) {
        setStatus(statusEl, `Found "${title}" but no open RSS feed matched — ${noMatchHint}`, "error");
        return;
      }
      setStatus(statusEl, `Matches for "${title}":`);
      renderCandidates(candidatesContainer, candidates);
    } catch (err) {
      setStatus(statusEl, err.message || String(err), "error");
    }
  });
}

wireLinkResolver({
  buttonId: "itunes-btn",
  inputId: "itunes-url",
  statusId: "itunes-status",
  candidatesEl: "itunes-candidates",
  resolve: resolveItunesToFeeds,
  noMatchHint: "that catalog entry may not have a public RSS feed listed.",
});

wireLinkResolver({
  buttonId: "spotify-btn",
  inputId: "spotify-url",
  statusId: "spotify-status",
  candidatesEl: "spotify-candidates",
  resolve: resolveSpotifyToFeeds,
  noMatchHint: "this may be a Spotify-exclusive show.",
});

wireLinkResolver({
  buttonId: "pocketcasts-btn",
  inputId: "pocketcasts-url",
  statusId: "pocketcasts-status",
  candidatesEl: "pocketcasts-candidates",
  resolve: resolvePocketCastsToFeeds,
  noMatchHint: "the show's title may not match its RSS feed's title closely enough.",
});

// ---- Warm up the wasm engine once the page is idle -------------------

if ("requestIdleCallback" in window) {
  requestIdleCallback(() => preloadEngine());
} else {
  setTimeout(() => preloadEngine(), 1000);
}

// ---- Version indicator (so it's obvious whether you're on a stale copy) --

fetch("/api/version")
  .then((res) => res.json())
  .then(({ deployedAt, versionId }) => {
    const el = document.getElementById("version-info");
    if (!el || !deployedAt) return;
    const formatted = new Date(deployedAt).toLocaleString(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    });
    el.textContent = `Updated ${formatted}`;
    if (versionId) el.title = `Version ${versionId}`;
  })
  .catch(() => {
    // No version info available (e.g. local dev, where this binding isn't emulated) - not worth surfacing.
  });
