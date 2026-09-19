// Bridges to public/jsonp-frame.html, a same-origin iframe deliberately
// excluded from this site's COOP/COEP headers (see _headers). Our main page
// needs Cross-Origin-Embedder-Policy: require-corp for ffmpeg.wasm's
// multi-threaded core, but that same policy blocks the plain cross-origin
// <script> (JSONP) load this needs - Apple's iTunes API responds with no
// CORP header. Since COEP is a per-document policy, the iframe's own
// document (no COEP header of its own) can load that script freely without
// weakening the main page's own cross-origin isolation.
//
// The actual point: this makes the request genuinely originate from the
// visitor's own browser/IP, each with their own ~20/minute Apple rate-limit
// budget, instead of funneling every visitor through our Worker's shared
// Cloudflare egress IP pool - which is what was getting blocked/rate-limited
// in production regardless of how little any single visitor used it.

// Cloudflare's asset server redirects the .html path to this extensionless
// one (a "clean URL" default) - referencing it directly here avoids that
// redirect round-trip. Both paths are excluded from COOP/COEP in _headers.
const RELAY_URL = "/jsonp-frame";
const TIMEOUT_MS = 15000;

let framePromise = null;
let frameWindow = null;
let nextRequestId = 1;
const pending = new Map();

function loadFrame() {
  if (framePromise) return framePromise;
  framePromise = new Promise((resolve, reject) => {
    const iframe = document.createElement("iframe");
    iframe.style.display = "none";
    iframe.setAttribute("aria-hidden", "true");
    iframe.src = RELAY_URL;
    iframe.onload = () => {
      frameWindow = iframe.contentWindow;
      resolve(iframe);
    };
    iframe.onerror = () => reject(new Error("Could not load the iTunes relay frame."));
    document.body.appendChild(iframe);
  });
  return framePromise;
}

window.addEventListener("message", (event) => {
  // The relay frame has no COEP of its own (deliberately, see above), which
  // gets it a null/opaque origin from a require-corp parent - so event.origin
  // shows up as the string "null" rather than our own origin. event.source
  // is a direct object reference to the exact window we created, unaffected
  // by that, and is actually the stronger check anyway.
  if (event.source !== frameWindow) return; // only our own relay frame
  const { id, data, error } = event.data || {};
  if (!id) return;
  const resolver = pending.get(id);
  if (!resolver) return;
  pending.delete(id);
  if (error) resolver.reject(new Error(error));
  else resolver.resolve(data);
});

export async function fetchItunesViaVisitor(url) {
  const iframe = await loadFrame();
  const id = nextRequestId++;

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error("Timed out waiting for the iTunes relay."));
      }
    }, TIMEOUT_MS);

    pending.set(id, {
      resolve: (data) => { clearTimeout(timer); resolve(data); },
      reject: (err) => { clearTimeout(timer); reject(err); },
    });

    // Target origin "*" because the frame's real origin is opaque/null (see
    // above) - postMessage refuses to deliver if the target origin doesn't
    // match the recipient's actual origin, and "null" never matches a real
    // origin string. Safe here: the frame's src is fixed to our own relay
    // page and never navigates elsewhere, and the payload (a URL + a
    // request id) isn't sensitive.
    iframe.contentWindow.postMessage({ id, url }, "*");
  });
}
