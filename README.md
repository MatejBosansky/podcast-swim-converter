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
│  visitor's CPU)                │        │  to an http(s) URL, adds  │
│                                │◀───────│  permissive CORS headers. │
│                                │ assets │                            │
│                                │        │  /api/podcastindex: signs │
│                                │  API   │  and forwards a request   │
│                                │───────▶│  to PodcastIndex.org's    │
│                                │  key   │  authenticated API using  │
│                                │◀───────│  server-side credentials. │
│                                │        │                            │
│                                │        │  Everything else: falls   │
│                                │        │  through to env.ASSETS    │
│                                │        │  (serves public/ as-is).  │
└─────────────────────────────┘        └────────────────────────────┘
```

The `/api/proxy` route exists **only** because most podcast RSS feeds,
episode CDNs, and Apple's iTunes Lookup API don't send
`Access-Control-Allow-Origin`, so a browser can't `fetch()` them directly.
Playing audio via `<audio src>` works fine cross-origin with no proxy —
but re-encoding it requires the raw bytes, which needs CORS.

The `/api/podcastindex` route exists for a different reason: PodcastIndex's
API isn't CORS-blocked, it's *authenticated* — every request needs a signed
`Authorization` header (`sha1(apiKey + apiSecret + unixTime)`), and that
secret can't be shipped to the browser the way Apple's keyless API can be
called directly. This route holds the credentials as Worker secrets (see
[Deploying](#deploying)) and signs on the visitor's behalf, forwarding only
the specific endpoints the app actually uses (`search/byterm`,
`podcasts/byfeedid`, `episodes/byid` — see `PODCASTINDEX_ALLOWED_ENDPOINTS`
in `worker.js`).

Direct file uploads bypass both proxy routes entirely.

## Running locally

```bash
npm run dev
```

This runs `wrangler dev`, serving `public/` and the `/api/proxy` and
`/api/podcastindex` routes together at `http://localhost:8788`.

The PodcastIndex tab needs API credentials to work locally (free, register
at [api.podcastindex.org](https://api.podcastindex.org/)). Copy
`.dev.vars.example` to `.dev.vars` and fill in your key/secret —
`.dev.vars` is git-ignored and `wrangler dev` picks it up automatically.
**Quote both values** (`KEY="..."`) - the secret can contain `#`, which an
unquoted `.dev.vars` line would otherwise truncate as a comment. Without
this file, every other tab still works; only the PodcastIndex tab returns
"PodcastIndex isn't configured on this deployment."

## Deploying

Connected via Cloudflare's Git integration ("Workers Builds"): pushing to
`main` triggers `npx wrangler deploy` automatically. For a one-off manual
deploy from your machine instead:

```bash
npx wrangler login      # one-time
npm run deploy
```

Wrangler prints the public `*.workers.dev` URL (or your attached custom
domain). The `/api/proxy` route needs no secrets — there's no password gate
here because there's no server compute to protect; it only relays bytes and
is scoped down (see comments in `worker.js`) to make it a poor target for
abuse as a general-purpose open proxy.

The PodcastIndex tab does need its credentials set as **Worker secrets** on
the deployed Worker (separately from `.dev.vars`, which only covers local
`wrangler dev` - these don't carry over to production on their own):

```bash
npx wrangler secret put PODCASTINDEX_API_KEY
npx wrangler secret put PODCASTINDEX_API_SECRET
```

Each prompts for the value interactively (nothing to type on the command
line itself, so it never ends up in shell history). Run once; Cloudflare
keeps the secret across future deploys. Without this, the site still
deploys and works fine - only the PodcastIndex tab is affected.

## Browser tests

`tests/` drives the site in Chrome, Firefox and WebKit (Safari's engine)
through [Playwright](https://playwright.dev), plus the real Safari app
through Apple's `safaridriver`. It follows the path visitors take - search a
show on the Apple Podcasts tab (and PodcastIndex, the backup), Browse
episodes, Convert - across every output format, then checks each file's
format, sample rate and playable length, and flags any show whose episode
list is slow to appear. It has its own `package.json`, so Cloudflare's
builds never install Playwright.

Safari needs a one-time setup: run `safaridriver --enable`, then turn on
**Settings → Developer → Allow remote automation** in Safari. During a run
Safari opens its own window; clicking in it ends the test.

`npm test -- android` runs the same checks in Chrome on an Android
phone connected over USB. One-time setup: install `adb`
(`brew install --cask android-platform-tools`) and turn on USB debugging on
the phone (Settings → About phone → tap Build number 7 times, then Developer
options → USB debugging). No Chrome flags are needed: the test attaches to
the debugging connection Chrome already opens for USB debugging and runs in
its own tab. Keep the phone on Wi‑Fi and leave Chrome in front during a run -
Android pauses a backgrounded Chrome.

```bash
cd tests
npm install
npm test                                  # default browsers, live site
npm test -- msedge firefox                # pick browsers by name
BASE_URL=http://localhost:8788 npm test   # a local dev server instead
```

Browsers: `chromium` (your installed Chrome), `msedge` (installed Edge),
`firefox`, `webkit`, `safari` (the real app, macOS only), `android`. The
default is Chrome, Firefox, WebKit and Safari on macOS, and Edge and Firefox
on Windows. Firefox and WebKit are downloaded by `npm test` on first run. Against the live site, a run shows up in the
Cloudflare logs as ~100 requests from your own IP.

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

## Why Apple Podcasts and PodcastIndex, no Spotify or Pocket Casts

Earlier versions had separate Spotify and Pocket Casts tabs, but both
worked the same way under the hood: read the show's title from that
platform's public metadata (Spotify's oEmbed endpoint, or Pocket Casts'
share-page `og:title`), then fuzzy-search an open podcast directory for a
matching RSS feed. That title-matching step is inherently guesswork — it
broke on episode titles with unusual separators, could return the wrong
show, or find nothing at all.

The two tabs that exist instead both skip title-matching entirely, because
both let you paste a link that already carries the show's (and, for an
episode link, the episode's) exact catalog ID:

- **Apple Podcasts** — an `.../podcast/<slug>/id1234567890` URL, resolved
  against Apple's public Lookup/Search API (no credentials needed).
- **PodcastIndex** — a `podcastindex.org/podcast/<feedId>` (optionally
  `?episode=<episodeId>`) URL, resolved against PodcastIndex.org's open API
  (needs a free API key - see [Deploying](#deploying)). Unlike Apple's API,
  PodcastIndex can look up literally any episode by ID directly, with no
  "recent episodes only" window, and it indexes many self-hosted and
  independent feeds Apple's directory doesn't carry.

If you only have a Spotify or Pocket Casts link, search for the same show's
name in either tab, or find it on [podcasts.apple.com](https://podcasts.apple.com)
or [podcastindex.org](https://podcastindex.org) directly and paste that link
instead (this tool never accesses Spotify's DRM-protected audio streams
regardless, so Spotify-exclusive shows were never convertible here either
way).

## Project layout

```
worker.js                       Server-side: the CORS proxy, the signed PodcastIndex
                                 proxy, and the static-assets fallback for everything else
wrangler.toml                   Cloudflare Worker + assets binding config
.dev.vars.example               Template for local PodcastIndex credentials (copy to .dev.vars)
public/index.html               App shell + UI
public/css/style.css            Styling
public/js/filters.js            ffmpeg filter-chain builder (ported from core/audio.py)
public/js/converter.js          Loads ffmpeg.wasm from CDN, runs conversions
public/js/rss.js                RSS fetch (via proxy) + episode parsing
public/js/itunes-lookup.js      Apple Podcasts URL (exact) or name search -> RSS feed
public/js/podcastindex-lookup.js  Same, against PodcastIndex.org via /api/podcastindex
public/js/proxy-client.js       Client helper for calling the /api/proxy route
public/js/app.js                UI wiring, job queue
public/_headers                 COOP/COEP headers (enables multi-threaded ffmpeg.wasm)
```

## License

MIT — see [LICENSE](LICENSE).
