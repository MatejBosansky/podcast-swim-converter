// Resolves the "PodcastIndex" tab's single smart input - the same three
// modes as the Apple Podcasts tab: a plain show name (live search), a
// pasted show link (podcastindex.org/podcast/<feedId>), or a pasted
// episode link (podcastindex.org/podcast/<feedId>?episode=<episodeId>).
//
// Unlike Apple's Search/Lookup API, PodcastIndex requires a signed request
// per call (HMAC-style: sha1(apiKey+apiSecret+unixTime)), which can't
// happen client-side without shipping the secret to every visitor's
// browser - so every call here goes through our own /api/podcastindex
// Worker route (see worker.js), which holds the credentials server-side
// and signs on our behalf. This mirrors the existing /api/proxy pattern,
// just for an authenticated API instead of a CORS-blocked one.
//
// Also unlike Apple, PodcastIndex supports a true single-episode-by-id
// lookup with no recency window - an episode link resolves regardless of
// how old it is.

async function piFetch(endpoint, params) {
  const qs = new URLSearchParams({ endpoint, ...params });
  const res = await fetch(`/api/podcastindex?${qs.toString()}`);
  let data = null;
  try {
    data = await res.json();
  } catch {
    // fall through to the generic error below
  }
  if (!res.ok || !data || data.status === "false") {
    throw new Error(data?.description || data?.error || `PodcastIndex request failed (HTTP ${res.status}).`);
  }
  return data;
}

export function looksLikeUrl(value) {
  return /^https?:\/\//i.test(value.trim());
}

function extractFeedId(url) {
  const match = /\/podcast\/(\d+)/.exec(url);
  return match ? match[1] : null;
}

function extractEpisodeId(url) {
  try {
    return new URL(url).searchParams.get("episode");
  } catch {
    return null;
  }
}

function toCandidate(feed) {
  return {
    showName: feed.title,
    artist: feed.author || feed.ownerName || "",
    feedUrl: feed.url,
    artwork: feed.artwork || feed.image,
  };
}

async function resolvePodcastIndexEpisode(episodeId) {
  const data = await piFetch("episodes/byid", { id: episodeId });
  const ep = data.episode;
  if (!ep || !ep.enclosureUrl) return null;

  return {
    title: ep.title,
    audioUrl: ep.enclosureUrl,
    // Reformatted to RFC 822 (matching RSS pubDate's format) so it flows
    // through the same display formatting as feed-sourced episodes.
    pubDate: ep.datePublished ? new Date(ep.datePublished * 1000).toUTCString() : "",
    durationSeconds: ep.duration || null,
  };
}

export async function resolvePodcastIndexToFeeds(url) {
  const feedId = extractFeedId(url);
  if (!feedId) {
    throw new Error(
      "Could not find a podcast ID in that URL. Paste a link like " +
      "https://podcastindex.org/podcast/12345."
    );
  }

  const data = await piFetch("podcasts/byfeedid", { id: feedId });
  const feed = data.feed;
  const title = feed?.title || `PodcastIndex ID ${feedId}`;
  const candidates = feed?.url ? [toCandidate(feed)] : [];
  return { title, candidates };
}

export async function searchPodcastIndex(term) {
  const data = await piFetch("search/byterm", { q: term, max: "8" });
  const candidates = (data.feeds || []).filter((f) => f.url).map(toCandidate);
  return { title: term, candidates };
}

export async function resolvePodcastIndexInput(value) {
  if (!looksLikeUrl(value)) return searchPodcastIndex(value);

  const feedId = extractFeedId(value);
  const episodeId = extractEpisodeId(value);
  if (feedId && episodeId) {
    const episode = await resolvePodcastIndexEpisode(episodeId);
    if (episode) return { title: episode.title, candidates: [], episode };
  }

  const result = await resolvePodcastIndexToFeeds(value);
  if (feedId && episodeId) result.episodeNotFound = true;
  return result;
}
