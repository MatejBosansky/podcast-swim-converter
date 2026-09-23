// Builds URLs into our own Cloudflare Pages Function (functions/api/proxy.js),
// used only for cross-origin fetches the browser can't make directly (most
// podcast/RSS hosts don't send CORS headers on their feeds or media files).

export function proxyUrl(targetUrl) {
  const params = new URLSearchParams({ url: targetUrl });
  return `/api/proxy?${params.toString()}`;
}

export async function proxyFetch(targetUrl) {
  const res = await fetch(proxyUrl(targetUrl));
  if (!res.ok) {
    let message = `Request failed (HTTP ${res.status})`;
    try {
      const body = await res.json();
      if (body.error) message = body.error;
    } catch {
      // ignore, keep default message
    }
    const err = new Error(message);
    err.status = res.status;
    throw err;
  }
  return res;
}
