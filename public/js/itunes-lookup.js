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
  return looksLikeUrl(value) ? resolveItunesToFeeds(value) : searchItunesPodcasts(value);
}
