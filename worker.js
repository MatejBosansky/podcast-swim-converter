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

function limitStream(body, maxBytes) {
  let seen = 0;
  const transform = new TransformStream({
    transform(chunk, controller) {
      seen += chunk.byteLength;
      if (seen > maxBytes) {
        controller.error(new Error("Upstream response exceeded the size limit"));
        return;
      }
      controller.enqueue(chunk);
    },
  });
  return body.pipeThrough(transform);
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
  headers.set("Cache-Control", "public, max-age=300");

  const body = upstream.body ? limitStream(upstream.body, MAX_BYTES) : null;
  return new Response(body, { status: 200, headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/proxy") {
      if (request.method === "GET") return handleProxy(request);
      return jsonError("Method not allowed.", 405);
    }

    return env.ASSETS.fetch(request);
  },
};
