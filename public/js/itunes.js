// Shared "find this show's public RSS feed by title" step, used by both the
// Spotify and Pocket Casts resolvers (js/spotify.js, js/pocketcasts.js).
// Apple's iTunes Search API sends no CORS headers, so this goes through our
// proxy route.

import { proxyFetch } from "./proxy-client.js";

// Episode titles are often "Show Name: Episode Title", "Show Name 405:
// Episode Title", "Episode Title | Show Name", etc. Try progressively
// looser terms until one actually returns a match, instead of committing to
// one guess (confirmed bug: "Klik 405: Prečo..." has no |/dash separator at
// all, so without splitting on ":" too, the whole sentence got searched
// verbatim and matched nothing).
function candidateSearchTerms(title) {
  const primary = title.split(/[|:–—-]/)[0].trim() || title;
  const terms = [primary];

  // "Show Name 405" -> also try "Show Name" (strips a trailing episode
  // number some shows put before the colon).
  const withoutTrailingNumber = primary.replace(/\s+\d+$/, "").trim();
  if (withoutTrailingNumber && withoutTrailingNumber !== primary) {
    terms.push(withoutTrailingNumber);
  }

  if (primary !== title) terms.push(title);
  return terms;
}

async function searchOnce(term) {
  const searchParams = new URLSearchParams({
    term,
    media: "podcast",
    entity: "podcast",
    limit: "5",
  });
  const itunesUrl = `https://itunes.apple.com/search?${searchParams}`;

  const searchRes = await proxyFetch(itunesUrl);
  const results = (await searchRes.json()).results || [];

  return results
    .filter((r) => r.feedUrl)
    .map((r) => ({
      showName: r.collectionName,
      artist: r.artistName,
      feedUrl: r.feedUrl,
      artwork: r.artworkUrl100,
    }));
}

export async function searchItunesForShow(title) {
  const terms = candidateSearchTerms(title);
  for (const searchTerm of terms) {
    const candidates = await searchOnce(searchTerm);
    if (candidates.length > 0) {
      return { searchTerm, candidates };
    }
  }
  return { searchTerm: terms[0], candidates: [] };
}
