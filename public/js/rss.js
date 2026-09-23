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

async function fetchEpisodeAudioOnce(audioUrl) {
  const res = await proxyFetch(audioUrl);
  const contentType = res.headers.get("content-type") || "audio/mpeg";
  const expectedBytes = Number(res.headers.get("x-upstream-content-length") || 0);
  const blob = await res.blob();

  // A streamed proxy response can come back silently truncated with an
  // otherwise-successful response - catch the catastrophic case here
  // (rather than leave it for ffmpeg to hit as an opaque demux/FS error
  // much later) so that failure is immediate and the message actually
  // says what happened.
  //
  // Deliberately lenient (50%, not an exact match): ad-insertion CDNs
  // (Omny, confirmed via a real HAR capture) routinely deliver a body a
  // few percent short of their own declared Content-Length - the
  // ad-stitching process doesn't always finalize an exact length before
  // the response starts. That's normal, not a failed transfer, and ffmpeg
  // decodes it fine; the existing lastProgress check in converter.js
  // already handles a shortfall large enough to actually matter, with a
  // more accurate message (it knows how much audio decoded, not just how
  // many bytes arrived). This check exists only to catch the "way too
  // little arrived" case.
  if (expectedBytes && blob.size < expectedBytes * 0.5) {
    throw new Error(
      `Download was incomplete (got ${Math.round(blob.size / 1024)}KB of ${Math.round(expectedBytes / 1024)}KB)`
    );
  }

  const name = filenameFromUrl(audioUrl, contentType);
  return new File([blob], name, { type: contentType });
}

// Errors a retry can't fix: our proxy refusing the request itself (4xx), or
// the podcast host answering with a client error like 404 (the proxy reports
// that as a 502 "That URL returned HTTP 404."). Retrying those just made the
// visitor wait ~15s for a misleading "try again in a bit".
function isPermanentFailure(err) {
  if (err.status >= 400 && err.status < 500) return true;
  const upstream = /returned HTTP (\d{3})/.exec(err.message);
  const code = upstream && Number(upstream[1]);
  return Boolean(code && code >= 400 && code < 500 && code !== 408 && code !== 429);
}

// Confirmed in practice (repeated direct tests against the production
// proxy route): large streamed responses through /api/proxy intermittently
// come back badly truncated or fail outright - genuine transient hiccups
// from the podcast host or our proxy. Retry automatically instead of making
// a visitor do it by hand, with exponential backoff (1s, 2s, 4s, 8s) so a
// host that's momentarily struggling gets increasing breathing room instead
// of being hammered at a fixed interval.
export async function fetchEpisodeAudio(audioUrl, attempts = 5) {
  let lastErr;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fetchEpisodeAudioOnce(audioUrl);
    } catch (err) {
      if (isPermanentFailure(err)) throw err;
      lastErr = err;
      if (attempt < attempts) {
        const delay = 1000 * 2 ** (attempt - 1);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }
  throw new Error(`${lastErr.message} after ${attempts} attempts - the podcast host or our proxy may be having a moment. Try converting again in a bit.`);
}

// Exposed for callers that want to stream/HEAD the URL directly instead
// (e.g. showing a size estimate before committing to a full fetch).
export { proxyUrl };
