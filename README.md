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

- Hosting is a static site (Cloudflare Pages, free, unmetered bandwidth for
  static assets).
- The only server-side code is one small Function that proxies a handful of
  cross-origin fetches (see [Architecture](#architecture)) — it never touches
  or stores audio, and does no processing.
- Uploaded files never leave the visitor's device at all.

## What it does to the audio

Same filter chain as the original, ported 1:1 into [`js/filters.js`](js/filters.js):

- Cuts the low end bone conduction can't reproduce well anyway
- Boosts the speech-presence band (~1.5–5 kHz) so consonants cut through
- Compresses dynamic range so quiet talkers don't disappear under splash noise
- Normalizes loudness
- Downmixes to mono by default (a swim band has one transducer per side)
- `strong` preset adds a harmonic exciter for very noisy open-water sessions

## Architecture

```
┌─────────────────────────────┐        ┌────────────────────────────┐
│  Static site (Cloudflare     │        │  functions/api/proxy.js    │
│  Pages, free tier)            │        │  (Cloudflare Pages         │
│                                │  CORS  │  Function, free tier)     │
│  index.html / css / js        │───────▶│                            │
│  ffmpeg.wasm (loaded from CDN,│ proxy  │  Relays a GET to a https://│
│  runs the filter chain on     │  only  │  URL, adds permissive CORS│
│  visitor's CPU)                │        │  headers. No audio         │
│                                │        │  processing, no storage.  │
└─────────────────────────────┘        └────────────────────────────┘
```

The proxy Function exists **only** because most podcast RSS feeds, episode
CDNs, and Apple's iTunes Search API don't send
`Access-Control-Allow-Origin`, so a browser can't `fetch()` them directly.
Playing audio via `<audio src>` works fine cross-origin with no proxy —
but re-encoding it requires the raw bytes, which needs CORS.

Direct file uploads and Spotify's oEmbed metadata lookup (which does send
CORS headers) bypass the proxy entirely.

## Running locally

```bash
npm run dev
```

This runs `wrangler pages dev .`, serving the static files and the
`functions/api/proxy.js` Function together at `http://localhost:8788`.

## Deploying to Cloudflare Pages

```bash
npx wrangler login      # one-time
npm run deploy
```

Wrangler prints the public `*.pages.dev` URL. No environment variables or
secrets are required — there's no password gate here because there's no
server compute to protect; the proxy Function only relays bytes and is
scoped down (see comments in `functions/api/proxy.js`) to make it a poor
target for abuse as a general-purpose open proxy.

## Limitations

- **File size**: ffmpeg.wasm's WebAssembly heap tops out around 2GB total
  (input + working buffers), so the practical safe ceiling is **~1.5GB**
  per file — enforced both client-side and by the proxy Function. Typical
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
  proxied. RSS/Spotify flows always go through the proxy so this isn't
  usually something you need to think about.

## No YouTube support

Client-side YouTube extraction isn't practically feasible: YouTube actively
blocks/rate-limits scraping and its signature-decryption logic changes
often enough that it needs an actively-maintained server process (which is
why `yt-dlp` is a whole Python project, not a JS snippet). Adding it back
would mean reintroducing real server compute, defeating the point of this
rebuild. If you need a YouTube episode converted: download the audio
yourself (respecting YouTube's Terms of Service — only content you have the
right to use) and use the **Upload files** tab.

## A note on Spotify

This tool **never** accesses Spotify's protected audio streams — doing so
would mean circumventing DRM, which is illegal (DMCA anti-circumvention)
regardless of intent, not just against Spotify's terms. Pasting a Spotify
episode/show link reads the public oEmbed metadata for the title, searches
the open iTunes Podcast directory for that show's public RSS feed, and lets
you convert from there if a match is found. Spotify-exclusive shows won't
resolve, because no open feed exists for them.

## Project layout

```
index.html              App shell + UI
css/style.css            Styling
js/filters.js            ffmpeg filter-chain builder (ported from core/audio.py)
js/converter.js           Loads ffmpeg.wasm from CDN, runs conversions
js/rss.js                 RSS fetch (via proxy) + episode parsing
js/spotify.js             oEmbed lookup + iTunes RSS matching (via proxy)
js/proxy-client.js        Client helper for calling the proxy Function
js/app.js                 UI wiring, job queue
functions/api/proxy.js    The one server-side piece: a scoped-down CORS proxy
_headers                  COOP/COEP headers (enables multi-threaded ffmpeg.wasm)
wrangler.toml             Cloudflare Pages project config
```

## License

MIT — see [LICENSE](LICENSE).
