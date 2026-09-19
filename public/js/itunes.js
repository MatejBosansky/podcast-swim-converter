// Shared "find this show's public RSS feed by title" step, used by both the
// Spotify and Pocket Casts resolvers (js/spotify.js, js/pocketcasts.js).
// Apple's iTunes Search API sends no CORS headers, so this goes through our
// proxy route.

import { proxyFetch } from "./proxy-client.js";

export async function searchItunesForShow(title) {
  // Episode titles often look like "Episode Name | Show Name" or similar;
  // strip common separators to improve the show-name search.
  const searchTerm = title.split(/[|–—-]/)[0].trim() || title;

  const searchParams = new URLSearchParams({
    term: searchTerm,
    media: "podcast",
    entity: "podcast",
    limit: "5",
  });
  const itunesUrl = `https://itunes.apple.com/search?${searchParams}`;

  const searchRes = await proxyFetch(itunesUrl);
  const results = (await searchRes.json()).results || [];

  const candidates = results
    .filter((r) => r.feedUrl)
    .map((r) => ({
      showName: r.collectionName,
      artist: r.artistName,
      feedUrl: r.feedUrl,
      artwork: r.artworkUrl100,
    }));

  return { searchTerm, candidates };
}
