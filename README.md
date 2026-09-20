# Podcast Swim Converter

Re-masters spoken-word audio (podcasts, lectures, audiobooks) so it stays
intelligible on **bone-conduction headphones** (Shokz OpenSwim and similar)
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
  convert a podcast's file format with no clarity processing applied.
  Playback speed is independent of the preset and still applies even with
  `none` selected.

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
CDNs, and Apple's iTunes Lookup API don't send
`Access-Control-Allow-Origin`, so a browser can't `fetch()` them directly.
Playing audio via `<audio src>` works fine cross-origin with no proxy —
but re-encoding it requires the raw bytes, which needs CORS.

Direct file uploads bypass the proxy entirely.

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
  proxied. The RSS and iTunes flows always go through the proxy so this
  isn't usually something you need to think about.

## No YouTube support

Client-side YouTube extraction isn't practically feasible: YouTube actively
blocks/rate-limits scraping and its signature-decryption logic changes
often enough that it needs an actively-maintained server process (which is
why `yt-dlp` is a whole Python project, not a JS snippet). Adding it back
would mean reintroducing real server compute, defeating the point of this
rebuild. If you need a YouTube episode converted: download the audio
yourself (respecting YouTube's Terms of Service — only content you have the
right to use) and use the **Upload files** tab.

## Why only iTunes/Apple Podcasts links, no Spotify or Pocket Casts

Earlier versions had separate Spotify and Pocket Casts tabs, but both
worked the same way under the hood: read the show's title from that
platform's public metadata (Spotify's oEmbed endpoint, or Pocket Casts'
share-page `og:title`), then fuzzy-search the open iTunes Podcast directory
for a matching RSS feed. That title-matching step is inherently guesswork —
it broke on episode titles with unusual separators, could return the wrong
show, or find nothing at all — and added no real capability over pasting an
Apple Podcasts link directly.

An Apple Podcasts/iTunes URL already contains the show's exact catalog ID
(`.../podcast/<slug>/id1234567890`), so the iTunes tab skips title-matching
entirely and does a direct, exact lookup against Apple's public Lookup API.
If you only have a Spotify or Pocket Casts link, search for the same show's
name on [podcasts.apple.com](https://podcasts.apple.com) or in the Apple
Podcasts app and paste that link instead — Apple's directory covers nearly
every publicly-distributed podcast (this tool never accesses Spotify's
DRM-protected audio streams regardless, so Spotify-exclusive shows were
never convertible here either way).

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
public/js/itunes-lookup.js      Apple Podcasts URL (exact) or name search -> RSS feed (iTunes tab)
public/js/proxy-client.js       Client helper for calling the proxy route
public/js/app.js                UI wiring, job queue
public/_headers                 COOP/COEP headers (enables multi-threaded ffmpeg.wasm)
```

## License

MIT — see [LICENSE](LICENSE).
