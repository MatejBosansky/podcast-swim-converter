// Resolves a pasted Apple Podcasts / iTunes show link directly to its RSS
// feed. Unlike the Spotify/Pocket Casts tabs, this needs no fuzzy title
// matching at all: the URL itself already carries the show's exact Apple
// ID (.../podcast/<slug>/id1234567890), so this is a single exact lookup
// against Apple's own public Lookup API. Goes through js/itunes.js's
// fetchItunesJson(), which prefers a direct call from the visitor's own
// browser (via a relay iframe, see js/itunes-relay.js) over our proxy.

import { fetchItunesJson } from "./itunes.js";

function extractAppleId(url) {
  const match = /\/id(\d+)/.exec(url);
  return match ? match[1] : null;
}

export async function resolveItunesToFeeds(url) {
  const id = extractAppleId(url);
  if (!id) {
    throw new Error(
      "Could not find a podcast ID in that URL. Paste a link like " +
      "https://podcasts.apple.com/us/podcast/some-show/id1234567890."
    );
  }

  const lookupUrl = `https://itunes.apple.com/lookup?id=${id}`;
  const data = await fetchItunesJson(lookupUrl);
  const results = data.results || [];

  const candidates = results
    .filter((r) => r.feedUrl)
    .map((r) => ({
      showName: r.collectionName,
      artist: r.artistName,
      feedUrl: r.feedUrl,
      artwork: r.artworkUrl100,
    }));

  const title = results[0]?.collectionName || `Apple Podcasts ID ${id}`;
  return { title, candidates };
}
