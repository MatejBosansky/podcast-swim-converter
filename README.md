# Podcast Swim Converter

Re-masters spoken-word audio (podcasts, lectures, audiobooks) so it stays
intelligible on **bone-conduction headphones** (OpenSwim, Shokz, and similar)
while swimming — same DSP chain and reasoning as its predecessor,
[podcast_swim_adapter](../podcast_swim_adapter), rebuilt so conversion runs
entirely on **visitor hardware** instead of a server.

## Why this exists

The original app ran ffmpeg server-side, which means every conversion costs
you compute/hosting. This version moves the actual audio processing into the
browser via [ffmpeg.wasm](https://ffmpegwasm.netlify.app/), so:

- Hosting is almost entirely static assets (Cloudflare Workers' free tier,
  unmetered bandwidth for static assets).
- The only server-side code is a few lines in `worker.js` that proxy a
  handful of cross-origin fetches (see [Architecture](#architecture)) — it
  never touches or stores audio, and does no processing.
- Uploaded files never leave the visitor's device at all.

## What it does to the audio

Same filter chain as the original, ported 1:1 into [`js/filters.js`](js/filters.js):

- Cuts the low end bone conduction can't reproduce well anyway
- Boosts the speech-presence band (~1.5–5 kHz) so consonants cut through
- Compresses dynamic range so quiet talkers don't disappear under splash noise
- Normalizes loudness
- Downmixes to mono by default (a swim band has one transducer per side)
- `strong` preset adds a harmonic exciter for very noisy open-water sessions
- `none` preset skips all of the above — for using the page purely to fetch/
  convert a podcast's file format with no clarity processing applied

## Architecture

This runs as one Cloudflare Worker with a static assets binding (what
Cloudflare's dashboard now provisions when you connect a Git repo — even
though the UI still says "Pages," it's the newer Workers-with-assets model,
not classic Pages Functions). `worker.js` is the only server-side code:

```
┌─────────────────────────────┐        ┌────────────────────────────┐
│  Browser (public/)            │        │  worker.js                 │
│                                │  CORS  │  (Cloudflare Worker,       │
│  index.html / css / js        │───────▶│   free tier)               │
│  ffmpeg.wasm (loaded from CDN,│ proxy  │                            │
│  runs the filter chain on     │  only  │  /api/proxy: relays a GET  │
│  visitor's CPU)                │        │  to a https:// URL, adds  │
│                                │◀───────│  permissive CORS headers. │
│                                │ assets │  Everything else: falls   │
│                                │        │  through to env.ASSETS    │
│                                │        │  (serves public/ as-is).  │
└─────────────────────────────┘        └────────────────────────────┘
```

The proxy route exists **only** because most podcast RSS feeds, episode
CDNs, and Apple's iTunes Search API don't send
`Access-Control-Allow-Origin`, so a browser can't `fetch()` them directly.
Playing audio via `<audio src>` works fine cross-origin with no proxy —
but re-encoding it requires the raw bytes, which needs CORS.

Direct file uploads and Spotify's oEmbed metadata lookup (which does send
CORS headers) bypass the proxy entirely. Pocket Casts links go through the
proxy too, since pocketcasts.com's pages don't send CORS headers either.

## Running locally

```bash
npm run dev
```

This runs `wrangler dev`, serving `public/` and the `/api/proxy` route
together at `http://localhost:8788`.

## Deploying

Connected via Cloudflare's Git integration ("Workers Builds"): pushing to
`main` triggers `npx wrangler deploy` automatically. For a one-off manual
deploy from your machine instead:

```bash
npx wrangler login      # one-time
npm run deploy
```

Wrangler prints the public `*.workers.dev` URL (or your attached custom
domain). No environment variables or secrets are required — there's no
password gate here because there's no server compute to protect; the proxy
route only relays bytes and is scoped down (see comments in `worker.js`) to
make it a poor target for abuse as a general-purpose open proxy.

## Limitations

- **File size**: ffmpeg.wasm's WebAssembly heap tops out around 2GB total
  (input + working buffers), so the practical safe ceiling is **~1.5GB**
  per file — enforced both client-side and by the proxy route. Typical
  1–3 hour spoken-word episodes (20–150MB) are comfortably inside this;
  very long, high-bitrate audiobooks might not be.
- **Keep the tab open and in the foreground.** Unlike a server job, there's
  no background processing — mobile OSes suspend JS in backgrounded tabs.
- **Mobile is the weak point.** iOS Safari enforces a strict per-tab memory
  ceiling and can silently reload a tab that exceeds it, which is a bigger
  practical risk than the 2GB WASM limit itself.
- **First-load cost.** The wasm engine (~10–30MB depending on browser
  threading support) downloads once per visitor and is cached after that.
- **Speed varies a lot by device** — a modern laptop transcodes faster than
  real-time; an old phone may be slower than real-time for long episodes.
- **Paste-a-direct-audio-URL only works if that host allows CORS**, or if
  proxied. RSS/Spotify/Pocket Casts flows always go through the proxy so
  this isn't usually something you need to think about.

## No YouTube support

Client-side YouTube extraction isn't practically feasible: YouTube actively
blocks/rate-limits scraping and its signature-decryption logic changes
often enough that it needs an actively-maintained server process (which is
why `yt-dlp` is a whole Python project, not a JS snippet). Adding it back
would mean reintroducing real server compute, defeating the point of this
rebuild. If you need a YouTube episode converted: download the audio
yourself (respecting YouTube's Terms of Service — only content you have the
right to use) and use the **Upload files** tab.

## A note on Spotify and Pocket Casts

This tool **never** accesses Spotify's protected audio streams — doing so
would mean circumventing DRM, which is illegal (DMCA anti-circumvention)
regardless of intent, not just against Spotify's terms. Pasting a Spotify
episode/show link reads the public oEmbed metadata for the title, searches
the open iTunes Podcast directory for that show's public RSS feed, and lets
you convert from there if a match is found. Spotify-exclusive shows won't
resolve, because no open feed exists for them.

Pocket Casts doesn't have an oEmbed-style public API (their real API needs
an authenticated login), but Pocket Casts also isn't built around
DRM-exclusive content the way Spotify is — it's fundamentally a directory
over open RSS feeds. So pasting a `pca.st` link instead reads the title
from the public share page itself (the same `og:title` meta tag any link
preview would use) and runs it through the same iTunes-matching step.

The iTunes tab is the odd one out in a good way: since an Apple Podcasts
URL already contains the show's exact catalog ID
(`.../podcast/<slug>/id1234567890`), it skips title-matching entirely and
does a direct, exact lookup against Apple's public Lookup API.

## Project layout

```
worker.js                    The one server-side piece: a scoped-down CORS proxy,
                              plus the static-assets fallback for everything else
wrangler.toml                 Cloudflare Worker + assets binding config
public/index.html             App shell + UI
public/css/style.css           Styling
public/js/filters.js           ffmpeg filter-chain builder (ported from core/audio.py)
public/js/converter.js          Loads ffmpeg.wasm from CDN, runs conversions
public/js/rss.js                RSS fetch (via proxy) + episode parsing
public/js/spotify.js            oEmbed lookup + iTunes RSS matching
public/js/pocketcasts.js        Share-page title scrape + iTunes RSS matching
public/js/itunes.js             Shared iTunes Search step used by both of the above
public/js/itunes-lookup.js      Direct Apple Podcasts URL -> exact RSS feed (iTunes tab)
public/js/proxy-client.js       Client helper for calling the proxy route
public/js/app.js                UI wiring, job queue
public/_headers                 COOP/COEP headers (enables multi-threaded ffmpeg.wasm)
```

## License

MIT — see [LICENSE](LICENSE).
