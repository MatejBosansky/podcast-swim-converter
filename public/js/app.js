import { convert, preloadEngine } from "./converter.js";
import { listRssEpisodes, fetchEpisodeAudio } from "./rss.js";
import { resolveSpotifyToFeeds } from "./spotify.js";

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

function currentOptions() {
  const preset = document.getElementById("opt-preset").value;
  const mono = document.getElementById("opt-mono").value === "true";
  const slowRaw = document.getElementById("opt-slow").value.trim();
  const slow = slowRaw ? Number(slowRaw) : null;
  const outputFormat = document.getElementById("opt-format").value;
  return { preset, mono, slow, outputFormat };
}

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

// ---- Spotify tab ------------------------------------------------------

const spotifyStatus = document.getElementById("spotify-status");
const spotifyCandidatesEl = document.getElementById("spotify-candidates");

document.getElementById("spotify-btn").addEventListener("click", async () => {
  const url = document.getElementById("spotify-url").value.trim();
  if (!url) return;

  setStatus(spotifyStatus, "Looking up show…");
  spotifyCandidatesEl.innerHTML = "";
  try {
    const { spotifyTitle, candidates } = await resolveSpotifyToFeeds(url);
    if (candidates.length === 0) {
      setStatus(
        spotifyStatus,
        `Found "${spotifyTitle}" but no open RSS feed matched — this may be a Spotify-exclusive show.`,
        "error"
      );
      return;
    }
    setStatus(spotifyStatus, `Matches for "${spotifyTitle}":`);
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
      spotifyCandidatesEl.appendChild(row);
    }
  } catch (err) {
    setStatus(spotifyStatus, err.message || String(err), "error");
  }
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
  .then(({ commit, commitUrl, branch }) => {
    const el = document.getElementById("version-info");
    if (!el || !commit) return;
    el.textContent = " · build ";
    const link = document.createElement("a");
    link.href = commitUrl;
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = commit + (branch ? ` (${branch})` : "");
    el.appendChild(link);
  })
  .catch(() => {
    // No version info available (e.g. local dev without Git-integration env vars) - not worth surfacing.
  });
