import { convert, preloadEngine } from "./converter.js";
import { listRssEpisodes, fetchEpisodeAudio } from "./rss.js";
import { resolveItunesInput, looksLikeUrl } from "./itunes-lookup.js";

// ---- Tabs -----------------------------------------------------------------

for (const btn of document.querySelectorAll(".tab-btn")) {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.add("hidden"));
    btn.classList.add("active");
    document.getElementById(`tab-${btn.dataset.tab}`).classList.remove("hidden");
  });
}

// ---- Options ----------------------------------------------------------

const presetSelect = document.getElementById("opt-preset");
const monoSelect = document.getElementById("opt-mono");
const slowInput = document.getElementById("opt-slow");

function currentOptions() {
  const preset = presetSelect.value;
  const noProcessing = preset === "none";
  const mono = !noProcessing && monoSelect.value === "true";
  const slowRaw = slowInput.value.trim();
  const slow = slowRaw ? Number(slowRaw) : null;
  const outputFormat = document.getElementById("opt-format").value;
  return { preset, mono, slow, outputFormat };
}

// "none" skips the swim-clarity chain, so grey out mono downmix (a clarity
// decision) - but playback speed is independent and stays available even
// for a plain download.
presetSelect.addEventListener("change", () => {
  monoSelect.disabled = presetSelect.value === "none";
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

// RSS pubDate is RFC 822 and always ends in a timezone (a numeric offset
// like "+0000"/"-0500", or a named zone like "GMT") - drop it, since the
// listener only cares about the calendar date/time shown, not its offset.
function stripTzOffset(pubDate) {
  return pubDate.replace(/\s+(?:[+-]\d{4}|[A-Z]{2,5})$/, "");
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.round((seconds % 3600) / 60);
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes} min`;
}

function formatEpisodeMeta(ep) {
  const parts = [];
  if (ep.pubDate) parts.push(stripTzOffset(ep.pubDate));
  const duration = formatDuration(ep.durationSeconds);
  if (duration) parts.push(duration);
  return parts.join(" · ");
}

function buildEpisodeRow(ep) {
  const row = document.createElement("div");
  row.className = "episode-row";

  const label = document.createElement("span");
  label.textContent = ep.title;

  const meta = document.createElement("span");
  meta.className = "meta";
  meta.textContent = formatEpisodeMeta(ep);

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
  return row;
}

async function listAndRenderEpisodes(feedUrl, { statusEl, episodesEl }) {
  setStatus(statusEl, "Loading feed…");
  episodesEl.innerHTML = "";
  try {
    const episodes = await listRssEpisodes(feedUrl);
    setStatus(statusEl, `${episodes.length} episode(s) found.`);
    for (const ep of episodes) {
      episodesEl.appendChild(buildEpisodeRow(ep));
    }
  } catch (err) {
    setStatus(statusEl, err.message || String(err), "error");
  }
}

document.getElementById("rss-list-btn").addEventListener("click", () => {
  const url = document.getElementById("rss-url").value.trim();
  if (!url) return;
  listAndRenderEpisodes(url, { statusEl: rssStatus, episodesEl: rssEpisodesEl });
});

// ---- iTunes tab -------------------------------------------------------

const itunesStatusEl = document.getElementById("itunes-status");
const itunesCandidatesEl = document.getElementById("itunes-candidates");
const itunesEpisodesEl = document.getElementById("itunes-episodes");

function renderCandidates(container, candidates) {
  container.innerHTML = "";
  for (const candidate of candidates) {
    const row = document.createElement("div");
    row.className = "candidate-row";

    const left = document.createElement("div");
    left.className = "candidate-left";

    if (candidate.artwork) {
      const art = document.createElement("img");
      art.className = "art";
      // The page's COEP: require-corp header (needed for multi-threaded
      // ffmpeg.wasm) blocks cross-origin images unless they opt in via
      // CORP or a successful CORS fetch - Apple's artwork CDN sends
      // Access-Control-Allow-Origin but no CORP header, so this needs
      // an explicit CORS-mode request to satisfy COEP.
      art.crossOrigin = "anonymous";
      art.src = candidate.artwork;
      art.alt = "";
      left.appendChild(art);
    }

    const label = document.createElement("span");
    label.textContent = `${candidate.showName} — ${candidate.artist}`;
    left.appendChild(label);

    const btn = document.createElement("button");
    btn.className = "small";
    btn.textContent = "Browse episodes";
    btn.addEventListener("click", () => {
      // The RSS feed behind a show is an implementation detail - list its
      // episodes right here instead of sending the visitor to the RSS tab.
      container.innerHTML = "";
      listAndRenderEpisodes(candidate.feedUrl, { statusEl: itunesStatusEl, episodesEl: itunesEpisodesEl });
    });

    row.appendChild(left);
    row.appendChild(btn);
    container.appendChild(row);
  }
}

// Returns the resolve function itself so callers besides the button (e.g. a
// live-search debounce on the input) can trigger the same lookup-or-search
// flow and get the same status/candidate rendering.
function wireLinkResolver({ buttonId, inputId, statusId, candidatesEl, episodesEl, resolve, noMatchHint }) {
  const statusEl = document.getElementById(statusId);
  const candidatesContainer = document.getElementById(candidatesEl);
  const episodesContainer = episodesEl && document.getElementById(episodesEl);

  async function runResolve(value) {
    setStatus(statusEl, "Looking up show…");
    candidatesContainer.innerHTML = "";
    if (episodesContainer) episodesContainer.innerHTML = "";
    try {
      const { title, candidates, episode, episodeNotFound } = await resolve(value);
      // A pasted episode-specific link resolved straight to that one
      // episode - skip the show/browse step entirely.
      if (episode && episodesContainer) {
        setStatus(statusEl, `Found "${episode.title}":`);
        episodesContainer.appendChild(buildEpisodeRow(episode));
        return;
      }
      if (candidates.length === 0) {
        const hint = typeof noMatchHint === "function" ? noMatchHint(value) : noMatchHint;
        setStatus(statusEl, `No matches for "${title}" — ${hint}`, "error");
        return;
      }
      setStatus(
        statusEl,
        episodeNotFound
          ? `Couldn't find that specific episode (Apple only exposes a show's ~200 most recent episodes) — showing "${title}"'s recent episodes instead:`
          : `Matches for "${title}":`
      );
      renderCandidates(candidatesContainer, candidates);
    } catch (err) {
      setStatus(statusEl, err.message || String(err), "error");
    }
  }

  document.getElementById(buttonId).addEventListener("click", () => {
    const value = document.getElementById(inputId).value.trim();
    if (value) runResolve(value);
  });

  return runResolve;
}

const runItunesResolve = wireLinkResolver({
  buttonId: "itunes-btn",
  inputId: "itunes-url",
  statusId: "itunes-status",
  candidatesEl: "itunes-candidates",
  episodesEl: "itunes-episodes",
  resolve: resolveItunesInput,
  noMatchHint: (value) =>
    looksLikeUrl(value)
      ? "that catalog entry may not have a public RSS feed listed."
      : "try a different search term.",
});

// The smart input: a plain show name live-searches (debounced) as you type,
// while a pasted URL waits for the explicit button/Enter - live-searching
// on every keystroke of a URL would just be a string that can't match
// anything until it's complete anyway.
const itunesInput = document.getElementById("itunes-url");
let itunesSearchTimer = null;

itunesInput.addEventListener("input", () => {
  const value = itunesInput.value.trim();
  clearTimeout(itunesSearchTimer);
  if (looksLikeUrl(value) || value.length < 2) {
    setStatus(itunesStatusEl, "");
    itunesCandidatesEl.innerHTML = "";
    itunesEpisodesEl.innerHTML = "";
    return;
  }
  itunesSearchTimer = setTimeout(() => runItunesResolve(value), 350);
});

itunesInput.addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  e.preventDefault();
  clearTimeout(itunesSearchTimer);
  const value = itunesInput.value.trim();
  if (value) runItunesResolve(value);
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
