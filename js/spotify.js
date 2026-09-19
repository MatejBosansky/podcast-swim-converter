// We never access Spotify's protected audio streams - doing so would mean
// circumventing DRM, which is illegal (DMCA anti-circumvention) regardless
// of intent, not just against Spotify's terms. Instead: read the public
// oEmbed metadata for the title, then search the open iTunes Podcast
// directory for that show's public RSS feed and reuse the RSS path.
//
// Spotify's oEmbed endpoint sends CORS headers (fetched directly). Apple's
// iTunes Search API does not, so that call goes through our proxy Function.

import { proxyFetch } from "./proxy-client.js";

export async function resolveSpotifyToFeeds(spotifyUrl) {
  const oembedRes = await fetch(
    `https://open.spotify.com/oembed?url=${encodeURIComponent(spotifyUrl)}`
  );
  if (!oembedRes.ok) {
    throw new Error("Could not read that Spotify link's public metadata. Is the URL correct?");
  }
  const data = await oembedRes.json();
  const title = data.title || "";

  // Spotify episode titles often look like "Episode Name" only; strip
  // common separators to improve the show-name search.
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

  return { spotifyTitle: title, searchTerm, candidates };
}
