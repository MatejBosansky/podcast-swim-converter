// Resolves the "iTunes" tab's single smart input, which accepts either a
// pasted Apple Podcasts show link or a plain show name:
// - A link already carries the show's exact Apple ID
//   (.../podcast/<slug>/id1234567890), so that case is a single exact
//   lookup against Apple's public Lookup API - no fuzzy matching needed.
// - A plain name is a live search against Apple's public Search API, which
//   returns the same shape of result.
// Both endpoints send Access-Control-Allow-Origin: *, so both are called
// directly from the browser with no proxy involved.

function extractAppleId(url) {
  const match = /\/id(\d+)/.exec(url);
  return match ? match[1] : null;
}

// An episode-specific Apple Podcasts link carries an extra ?i=<id> query
// param (the show link's /id<showId> stays the same either way).
function extractEpisodeId(url) {
  try {
    return new URL(url).searchParams.get("i");
  } catch {
    return null;
  }
}

function toCandidates(results) {
  return results
    .filter((r) => r.feedUrl)
    .map((r) => ({
      showName: r.collectionName,
      artist: r.artistName,
      feedUrl: r.feedUrl,
      artwork: r.artworkUrl100,
    }));
}

export function looksLikeUrl(value) {
  return /^https?:\/\//i.test(value.trim());
}

// Apple's Lookup API has no way to fetch a single podcast episode directly
// by its own id (confirmed by testing: id=<episodeId>&entity=podcastEpisode
// returns zero results even for an episode that definitely exists) - the
// only way to get episode metadata is to list a show's episodes and find
// it there, and that list is capped at Apple's documented max of 200 most
// recent episodes. So an episode link only resolves this way if it's
// within roughly the show's last 200 releases; older links fall back to
// resolveItunesToFeeds's normal show-level result in resolveItunesInput.
async function resolveAppleEpisode(showId, episodeId) {
  const res = await fetch(`https://itunes.apple.com/lookup?id=${showId}&entity=podcastEpisode&limit=200`);
  if (!res.ok) throw new Error(`iTunes lookup failed (HTTP ${res.status}).`);
  const data = await res.json();
  const match = (data.results || []).find(
    (r) => r.wrapperType === "podcastEpisode" && String(r.trackId) === episodeId
  );
  if (!match || !match.episodeUrl) return null;

  return {
    title: match.trackName,
    audioUrl: match.episodeUrl,
    // Reformatted to RFC 822 (matching RSS pubDate's format) so it flows
    // through the same display formatting as feed-sourced episodes.
    pubDate: match.releaseDate ? new Date(match.releaseDate).toUTCString() : "",
    durationSeconds: match.trackTimeMillis ? Math.round(match.trackTimeMillis / 1000) : null,
  };
}

export async function resolveItunesToFeeds(url) {
  const id = extractAppleId(url);
  if (!id) {
    throw new Error(
      "Could not find a podcast ID in that URL. Paste a link like " +
      "https://podcasts.apple.com/us/podcast/some-show/id1234567890."
    );
  }

  const res = await fetch(`https://itunes.apple.com/lookup?id=${id}`);
  if (!res.ok) throw new Error(`iTunes lookup failed (HTTP ${res.status}).`);
  const data = await res.json();
  const results = data.results || [];

  const title = results[0]?.collectionName || `Apple Podcasts ID ${id}`;
  return { title, candidates: toCandidates(results) };
}

// Apple's Search API is informally rate-limited to roughly 20 requests/
// minute per caller IP. Since this is called directly from each visitor's
// own browser (not proxied through our Worker), that throttle applies per
// visitor, not site-wide - a debounce on the caller side (see app.js) keeps
// normal typing comfortably under it.
export async function searchItunesPodcasts(term) {
  const url = `https://itunes.apple.com/search?media=podcast&entity=podcast&limit=8&term=${encodeURIComponent(term)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`iTunes search failed (HTTP ${res.status}).`);
  const data = await res.json();
  const results = data.results || [];

  return { title: term, candidates: toCandidates(results) };
}

export async function resolveItunesInput(value) {
  if (!looksLikeUrl(value)) return searchItunesPodcasts(value);

  const showId = extractAppleId(value);
  const episodeId = extractEpisodeId(value);
  if (showId && episodeId) {
    const episode = await resolveAppleEpisode(showId, episodeId);
    if (episode) return { title: episode.title, candidates: [], episode };
  }

  const result = await resolveItunesToFeeds(value);
  // Pasted an episode link, but that episode is outside Apple's 200-episode
  // lookback - the caller falls back to showing the show's recent episodes,
  // but should say so rather than silently substituting a different result.
  if (showId && episodeId) result.episodeNotFound = true;
  return result;
}
