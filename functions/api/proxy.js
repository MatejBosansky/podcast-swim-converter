// Cloudflare Pages Function: GET /api/proxy?url=<encoded target>
//
// The only reason this exists is CORS. Most podcast RSS feeds, episode CDNs,
// and the iTunes Search API don't send Access-Control-Allow-Origin, so the
// browser can't fetch() them directly to hand bytes to ffmpeg.wasm. This
// function does nothing but relay GET requests to https:// URLs and add
// permissive CORS headers to the response - it never runs ffmpeg, never
// stores anything, and forwards no cookies/auth from the visitor.
//
// It is intentionally scoped down from a general-purpose open proxy:
//   - GET only, https:// targets only
//   - rejects localhost/private/link-local hosts (defense in depth; Cloudflare's
//     own network already blocks most of these at the fetch() layer)
//   - rejects requests whose Sec-Fetch-Site says they came from another site,
//     so this can't be casually hot-linked/embedded from other pages
//   - caps the response size to match the ~1.5GB ceiling ffmpeg.wasm itself
//     imposes client-side, so we're not proxying arbitrarily large payloads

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

export async function onRequestGet(context) {
  const { request } = context;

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

export async function onRequestPost() {
  return jsonError("Method not allowed.", 405);
}
