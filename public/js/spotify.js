// We never access Spotify's protected audio streams - doing so would mean
// circumventing DRM, which is illegal (DMCA anti-circumvention) regardless
// of intent, not just against Spotify's terms. Instead: read the public
// oEmbed metadata for the title, then search the open iTunes Podcast
// directory for that show's public RSS feed and reuse the RSS path.
//
// Spotify's oEmbed endpoint sends CORS headers, so it's fetched directly
// (no proxy needed for this one call).

import { searchItunesForShow } from "./itunes.js";

export async function resolveSpotifyToFeeds(spotifyUrl) {
  const oembedRes = await fetch(
    `https://open.spotify.com/oembed?url=${encodeURIComponent(spotifyUrl)}`
  );
  if (!oembedRes.ok) {
    throw new Error("Could not read that Spotify link's public metadata. Is the URL correct?");
  }
  const data = await oembedRes.json();
  const title = data.title || "";

  const { searchTerm, candidates } = await searchItunesForShow(title);
  return { title, searchTerm, candidates };
}
