# Podcast Swim Converter (clearpodcasts.com)

Browser-based podcast downloader/converter: a Cloudflare Worker (`worker.js`)
plus static files in `public/`, with all audio conversion done in the
visitor's browser by ffmpeg.wasm. See README.md for architecture, local dev
and deployment.

## Deploying

Every push to `main` goes live immediately (Cloudflare Workers Builds
auto-deploys). Ask before pushing.

## Testing rules (from the site owner)

- **Test the way visitors use the site**: search a show by name on the
  **Apple Podcasts** tab, Browse episodes, Convert. **PodcastIndex** is the
  backup path. Almost nobody pastes an RSS feed URL, so the Podcast RSS tab is
  a minor case at most.
- **Don't poll the live site.** The owner watches the Cloudflare logs, and
  repeated requests (e.g. a loop waiting for a deploy) clutter them. Check
  once, right before you need the answer, never in a background loop - and
  make sure any background job you start is actually stopped afterwards.

## Browser test suite

`tests/browser-test.mjs` runs those visitor flows in real browsers against
the live site and checks every resulting file. Usage is in README.md
("Browser tests"). On Windows: `cd tests`, `npm install`,
`npm test -- msedge firefox`.

The owner's older Windows laptop is the most useful machine to test on: it
once ran out of memory converting a 1.5-hour episode to WAV in Edge. That was
fixed on 2026-09-23 (WAV/FLAC came out at 192 kHz, now 44.1 kHz), but it's
worth confirming a long WAV conversion there.
