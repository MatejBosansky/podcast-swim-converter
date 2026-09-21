// Podcast RSS: the same open mechanism every podcast app (including Spotify
// and Apple Podcasts) uses to pull episodes. No DRM involved. Most feeds and
// media hosts don't send CORS headers though, so both the feed XML and the
// episode audio go through our proxy Function.

import { proxyUrl, proxyFetch } from "./proxy-client.js";

// <itunes:duration> (the de-facto standard almost every podcast feed
// includes) comes as either plain seconds ("2725") or a clock format
// ("45:25" or "1:15:30").
function parseDurationSeconds(raw) {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const parts = trimmed.split(":").map(Number);
  if (parts.length < 2 || parts.length > 3 || parts.some(Number.isNaN)) return null;
  return parts.reduce((acc, part) => acc * 60 + part, 0);
}

export async function listRssEpisodes(feedUrl, limit = 25) {
  const res = await proxyFetch(feedUrl);
  const text = await res.text();
  const doc = new DOMParser().parseFromString(text, "application/xml");

  if (doc.querySelector("parsererror")) {
    throw new Error("Could not parse that feed as RSS/XML.");
  }

  const items = Array.from(doc.querySelectorAll("item")).slice(0, limit);
  const episodes = [];
  for (const item of items) {
    const title = item.querySelector("title")?.textContent?.trim() || "Untitled episode";
    const pubDate = item.querySelector("pubDate")?.textContent?.trim() || "";
    const enclosure = item.querySelector("enclosure");
    const audioUrl = enclosure?.getAttribute("url");
    if (!audioUrl) continue;
    const durationRaw = item.getElementsByTagName("itunes:duration")[0]?.textContent;
    const durationSeconds = parseDurationSeconds(durationRaw);
    episodes.push({ title, pubDate, audioUrl, durationSeconds });
  }

  if (episodes.length === 0) {
    throw new Error("That feed parsed, but no episodes with an audio enclosure were found.");
  }

  return episodes;
}

function filenameFromUrl(url, contentType) {
  try {
    const path = new URL(url).pathname;
    const base = path.substring(path.lastIndexOf("/") + 1);
    if (base && base.includes(".")) return decodeURIComponent(base);
  } catch {
    // fall through to content-type guess
  }
  const ext = contentType?.includes("mp4") ? "m4a" : "mp3";
  return `episode.${ext}`;
}

export async function fetchEpisodeAudio(audioUrl) {
  const res = await proxyFetch(audioUrl);
  const contentType = res.headers.get("content-type") || "audio/mpeg";
  const expectedBytes = Number(res.headers.get("x-upstream-content-length") || 0);
  const blob = await res.blob();

  // A dropped connection partway through the proxy's fetch can hand back a
  // silently truncated body with an otherwise-successful response - caught
  // here (rather than left for ffmpeg to hit as an opaque demux/FS error
  // much later) so the failure is immediate and the message actually says
  // what happened and that retrying is likely to just work.
  if (expectedBytes && blob.size < expectedBytes) {
    throw new Error(
      `Download was incomplete (got ${Math.round(blob.size / 1024)}KB of ${Math.round(expectedBytes / 1024)}KB) ` +
      `- likely a transient network hiccup with the podcast host. Try converting again.`
    );
  }

  const name = filenameFromUrl(audioUrl, contentType);
  return new File([blob], name, { type: contentType });
}

// Exposed for callers that want to stream/HEAD the URL directly instead
// (e.g. showing a size estimate before committing to a full fetch).
export { proxyUrl };
