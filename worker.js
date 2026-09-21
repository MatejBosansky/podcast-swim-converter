// Cloudflare Worker entry point. This project uses Cloudflare's "Workers
// with static assets" model (what the dashboard's Git integration actually
// provisions today, even under the "Pages" UI) rather than classic Pages +
// Pages Functions. This Worker handles the one dynamic route (/api/proxy)
// itself; every other request falls through to the static assets binding.
//
// Why /api/proxy exists at all: most podcast RSS feeds, episode CDNs, and
// the iTunes Search API don't send CORS headers, so the browser can't
// fetch() them directly. See README.md for the full explanation. The proxy
// logic itself is unchanged from the original Pages Function - Pages
// Functions and plain Workers run on the same runtime and the same Request/
// Response/fetch APIs, so nothing here needed to change except how it's
// wired up.

const MAX_BYTES = 1.5 * 1024 * 1024 * 1024; // 1.5GB
const FETCH_TIMEOUT_MS = 30_000;
const USER_AGENT = "podcast-swim-converter/1.0 (+https://github.com/)";

const BLOCKED_HOSTNAME_PATTERNS = [
  /^localhost$/i,
  /^127\./,
  /^0\.0\.0\.0$/,
  /^10\./,
  /^169\.254\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[0-1])\./,
  /^\[?::1\]?$/,
  /^\[?fc[0-9a-f]{2}:/i,
  /^\[?fe80:/i,
];

function isBlockedHost(hostname) {
  return BLOCKED_HOSTNAME_PATTERNS.some((re) => re.test(hostname));
}

function jsonError(message, status) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-store",
    },
  });
}

async function handleProxy(request) {
  const secFetchSite = request.headers.get("Sec-Fetch-Site");
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return jsonError("This endpoint only serves requests from the app itself.", 403);
  }

  const reqUrl = new URL(request.url);
  const target = reqUrl.searchParams.get("url");
  if (!target) {
    return jsonError("Missing 'url' parameter.", 400);
  }

  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    return jsonError("That is not a valid URL.", 400);
  }

  if (parsed.protocol !== "https:") {
    return jsonError("Only https:// URLs are supported.", 400);
  }
  if (isBlockedHost(parsed.hostname)) {
    return jsonError("That host is not allowed.", 400);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  let upstream;
  try {
    upstream = await fetch(parsed.toString(), {
      headers: { "User-Agent": USER_AGENT, Accept: "*/*" },
      redirect: "follow",
      signal: controller.signal,
    });
  } catch (err) {
    return jsonError(`Could not reach that URL (${err.message}).`, 502);
  } finally {
    clearTimeout(timeout);
  }

  if (!upstream.ok) {
    return jsonError(`That URL returned HTTP ${upstream.status}.`, 502);
  }

  const declaredLength = Number(upstream.headers.get("content-length") || 0);
  if (declaredLength && declaredLength > MAX_BYTES) {
    return jsonError("That file is larger than this converter supports (~1.5GB).", 413);
  }

  const headers = new Headers();
  headers.set("Content-Type", upstream.headers.get("content-type") || "application/octet-stream");
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Cross-Origin-Resource-Policy", "cross-origin");
  // Podcast ad-insertion CDNs can serve different bytes on every request for
  // the same URL (dynamic ad stitching) - caching would risk handing a
  // visitor stale or truncated audio, so this is deliberately uncached.
  headers.set("Cache-Control", "no-store");
  // Not a real Content-Length (the body below is streamed/chunked, and its
  // actual length can differ if the connection drops mid-transfer) - a
  // custom header the client can compare its received byte count against,
  // to catch a silently truncated download (confirmed in practice: a
  // dropped connection partway through a long multi-hop CDN redirect chain
  // handed ffmpeg a truncated file, which failed with an opaque low-level
  // error instead of a clear, actionable one).
  if (declaredLength) headers.set("X-Upstream-Content-Length", String(declaredLength));

  // Streamed straight through with no per-chunk JS transform in front of
  // it (a previous version piped this through a size-limiting
  // TransformStream instead). Confirmed the hard way: that transform's
  // JS callback running for every chunk of a large file - tens of
  // thousands of them for a 50MB+ episode - accumulates enough CPU time
  // to hit the Worker's per-request budget and get killed mid-stream,
  // handing the client a badly truncated body with an otherwise-200
  // response. Reproduced directly against production: repeated fetches
  // of the same URL, sometimes landing at 1-2% of the declared size, on
  // completely different podcast hosts (ruling out the hosts themselves).
  // The declaredLength check above already rejects anything over MAX_BYTES
  // upfront for the overwhelming majority of hosts, which do send a
  // Content-Length; a host that doesn't is a rare enough case that it's
  // not worth reintroducing the transform's CPU cost to guard against.
  return new Response(upstream.body, { status: 200, headers });
}

// PodcastIndex.org's API (the second provider in the "search a show by
// name/link" flow, alongside Apple's) requires a signed request per call -
// Authorization: sha1(apiKey + apiSecret + unixTime), plus the key and date
// as separate headers. That secret can't be shipped to the browser (unlike
// Apple's Search/Lookup API, which is public and keyless), so this route
// holds the credentials server-side (as Worker secrets - see README) and
// signs on the client's behalf, forwarding only the specific endpoints the
// app actually uses.
const PODCASTINDEX_BASE = "https://api.podcastindex.org/api/1.0";
const PODCASTINDEX_ALLOWED_ENDPOINTS = new Set(["search/byterm", "podcasts/byfeedid", "episodes/byid"]);

async function sha1Hex(input) {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-1", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// Protects the single shared PodcastIndex credential above from getting
// throttled or flagged during a traffic spike (e.g. this site being
// promoted) - every visitor's request authenticates to PodcastIndex as the
// same "us", so a spike looks to them like one client suddenly making an
// anomalous number of requests. Counter state lives in a Workers KV
// namespace (RATE_LIMIT_KV - see README), not in-Worker memory, since a
// Worker's own memory isn't shared or reliable across its many concurrent,
// ephemeral invocations spread across Cloudflare's edge.
//
// KV's free tier caps at 1,000 writes/day and 1 write/second to the same
// key - a busy day could exhaust the former, and a genuine burst can hit
// the latter (every visitor shares the same global-counter key within a
// window). Both are handled by failing OPEN: any KV error just means this
// particular request isn't counted, not that it's blocked - worst case,
// protection quietly lapses for the rest of the window instead of the
// PodcastIndex tab breaking for every visitor. A soft, best-effort circuit
// breaker, not exact enforcement, which is the right trade for what this
// protects against. RATE_LIMIT_KV is also optional (checked below) so this
// ships safely before the namespace is even set up - see README.
const RATE_LIMIT_PER_IP_PER_MINUTE = 30;
const RATE_LIMIT_GLOBAL_PER_HOUR = 1000;

async function checkRateLimit(kv, keyPrefix, limit, windowSeconds) {
  // The bucket number baked into the key is what actually defines the
  // window (a fresh key per window, so a burst can't hold one key's TTL
  // open forever) - expirationTtl below is just eventual cleanup.
  const bucket = Math.floor(Date.now() / 1000 / windowSeconds);
  const key = `${keyPrefix}:${bucket}`;
  try {
    const raw = await kv.get(key);
    const count = raw ? parseInt(raw, 10) : 0;
    if (count >= limit) return false;
    await kv.put(key, String(count + 1), { expirationTtl: windowSeconds * 2 });
    return true;
  } catch (err) {
    console.warn("[rate limit] KV error, failing open:", err.message);
    return true;
  }
}

async function handlePodcastIndex(request, env) {
  const secFetchSite = request.headers.get("Sec-Fetch-Site");
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return jsonError("This endpoint only serves requests from the app itself.", 403);
  }

  if (!env.PODCASTINDEX_API_KEY || !env.PODCASTINDEX_API_SECRET) {
    return jsonError("PodcastIndex isn't configured on this deployment.", 501);
  }

  if (env.RATE_LIMIT_KV) {
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const [underIpLimit, underGlobalLimit] = await Promise.all([
      checkRateLimit(env.RATE_LIMIT_KV, `pi:ip:${ip}`, RATE_LIMIT_PER_IP_PER_MINUTE, 60),
      checkRateLimit(env.RATE_LIMIT_KV, "pi:global", RATE_LIMIT_GLOBAL_PER_HOUR, 3600),
    ]);
    if (!underIpLimit) {
      return jsonError("Too many PodcastIndex searches from your network - wait a minute and try again.", 429);
    }
    if (!underGlobalLimit) {
      return jsonError("PodcastIndex search is temporarily busy - try again in a few minutes.", 429);
    }
  }

  const reqUrl = new URL(request.url);
  const endpoint = reqUrl.searchParams.get("endpoint") || "";
  if (!PODCASTINDEX_ALLOWED_ENDPOINTS.has(endpoint)) {
    return jsonError("Unsupported PodcastIndex endpoint.", 400);
  }

  const params = new URLSearchParams(reqUrl.searchParams);
  params.delete("endpoint");
  const target = `${PODCASTINDEX_BASE}/${endpoint}?${params.toString()}`;

  const authDate = Math.floor(Date.now() / 1000).toString();
  const authHeader = await sha1Hex(env.PODCASTINDEX_API_KEY + env.PODCASTINDEX_API_SECRET + authDate);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  let upstream;
  try {
    upstream = await fetch(target, {
      headers: {
        "User-Agent": USER_AGENT,
        "X-Auth-Key": env.PODCASTINDEX_API_KEY,
        "X-Auth-Date": authDate,
        Authorization: authHeader,
      },
      signal: controller.signal,
    });
  } catch (err) {
    return jsonError(`Could not reach PodcastIndex (${err.message}).`, 502);
  } finally {
    clearTimeout(timeout);
  }

  const body = await upstream.text();
  return new Response(body, {
    status: upstream.status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-store",
    },
  });
}

// Lets the site show when it was last deployed (see public/js/app.js), so a
// visitor - or a developer testing after a push - can tell whether they're
// looking at a stale cached copy. CF_VERSION_METADATA is Cloudflare's own
// binding for exactly this (must be declared in wrangler.toml's
// [version_metadata] block); unlike the CF_PAGES_COMMIT_SHA/BRANCH
// compatibility vars, which turned out NOT to be populated for this
// Git-connected Workers-with-assets project type, this one actually is.
function handleVersion(env) {
  const meta = env.CF_VERSION_METADATA;
  return new Response(
    JSON.stringify({
      deployedAt: meta?.timestamp || null,
      versionId: meta?.id ? meta.id.slice(0, 8) : null,
    }),
    { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } }
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/proxy") {
      if (request.method === "GET") return handleProxy(request);
      return jsonError("Method not allowed.", 405);
    }

    if (url.pathname === "/api/podcastindex") {
      if (request.method === "GET") return handlePodcastIndex(request, env);
      return jsonError("Method not allowed.", 405);
    }

    if (url.pathname === "/api/version") {
      return handleVersion(env);
    }

    return env.ASSETS.fetch(request);
  },
};
