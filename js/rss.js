// Podcast RSS: the same open mechanism every podcast app (including Spotify
// and Apple Podcasts) uses to pull episodes. No DRM involved. Most feeds and
// media hosts don't send CORS headers though, so both the feed XML and the
// episode audio go through our proxy Function.

import { proxyUrl, proxyFetch } from "./proxy-client.js";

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
    episodes.push({ title, pubDate, audioUrl });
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
  const blob = await res.blob();
  const name = filenameFromUrl(audioUrl, contentType);
  return new File([blob], name, { type: contentType });
}

// Exposed for callers that want to stream/HEAD the URL directly instead
// (e.g. showing a size estimate before committing to a full fetch).
export { proxyUrl };
