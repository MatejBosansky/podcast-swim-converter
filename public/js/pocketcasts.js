// Pocket Casts has no public metadata API like Spotify's oEmbed - their real
// API (api.pocketcasts.com) requires an authenticated login. But a pca.st
// share link redirects to a public pocketcasts.com page that carries the
// show's title in an og:title meta tag, same as any link-preview would read.
// We fetch that HTML through our proxy (pocketcasts.com sends no CORS
// headers) and pull the title out of it, then reuse the same iTunes-search
// matching as the Spotify path. Pocket Casts doesn't have Spotify-style
// DRM-exclusive content, so this should resolve for the vast majority of
// shows people paste in.

import { proxyFetch } from "./proxy-client.js";
import { searchItunesForShow } from "./itunes.js";

export async function resolvePocketCastsToFeeds(pocketCastsUrl) {
  const res = await proxyFetch(pocketCastsUrl);
  const html = await res.text();
  const doc = new DOMParser().parseFromString(html, "text/html");

  const title =
    doc.querySelector('meta[property="og:title"]')?.content?.trim() ||
    doc.querySelector("title")?.textContent?.trim() ||
    "";

  if (!title) {
    throw new Error("Could not read that Pocket Casts page's title. Is the URL correct?");
  }

  const { searchTerm, candidates } = await searchItunesForShow(title);
  return { title, searchTerm, candidates };
}
