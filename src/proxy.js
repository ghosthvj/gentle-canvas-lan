import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';

const errors = {
  421: 'Misdirected Request\n', 404: 'Not Found\n', 403: 'Forbidden\n',
  413: 'Payload Too Large\n', 429: 'Too Many Requests\n',
};
// The LAN port stays reserved while the local canvas is gone, so a browser that
// follows an old link deserves an explanation instead of a bare "Bad Gateway".
const canvasDownPage = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Gentle Design canvas is not running</title>
<style>body{font:16px/1.6 system-ui,-apple-system,sans-serif;margin:3rem auto;max-width:34rem;padding:0 1.5rem;color:#1f2328}h1{font-size:1.25rem;margin:0 0 .75rem}p{color:#57606a;margin:0 0 1rem}code{background:#f6f8fa;padding:.1rem .3rem;border-radius:.25rem;font-size:.9em}</style>
<h1>Gentle Design canvas is not running</h1>
<p>This LAN address is still reserved, but the local canvas stopped answering.</p>
<p>Open a design in Pi so the canvas starts again, then reload this page. Run <code>/canvas-lan:status</code> to see the current link.</p>
</html>
`;
const hopHeaders = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'proxy-connection',
]);

function cleanHeaders(headers) {
  const blocked = new Set(hopHeaders);
  for (const name of String(headers.connection ?? '').split(',')) blocked.add(name.trim().toLowerCase());
  return Object.fromEntries(Object.entries(headers).filter(([name]) =>
    !blocked.has(name) && name !== 'referer' && name !== 'forwarded' &&
    name !== 'x-real-ip' && !name.startsWith('x-forwarded-')));
}

// Constant-surface comparison for capability strings taken from request paths.
// Length differences short-circuit (a timing leak of length alone is harmless here);
// equal-length comparisons run in time independent of matching bytes.
function safeEqual(a, b) {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

// A short code belongs to a canvas — the control plane derives it from the canvas
// token — so the endpoint can hold one per live canvas instead of one for whichever
// canvas registered last, and the link survives a change of owner.
const CODE = /^[A-Za-z0-9_-]{16,128}$/;
function validateCode(code) {
  if (typeof code !== 'string' || !CODE.test(code)) throw new Error('Invalid short code');
  return code;
}


// A slug comes from a canvas path, so it is untrusted text: the index is the one
// page that renders attacker-influenced strings into HTML.
const escapeHtml = value => String(value).replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[character]));

// Server-emitted, dependency-free page: the endpoint has no frontend build, and
// this is the same convention the explained 502 page already follows.
const indexPage = ({ publicOrigin, count, body }) => `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Canvas LAN — ${count} live</title>
<style>
  :root{--bg:#0b0d10;--surface:#121620;--rule:#1f2530;--text:#e6e8ec;--muted:#9aa3b2;--accent:#7dd3a0;--focus:#8ab4ff;--mono:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,"Liberation Mono",monospace}
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;background:var(--bg);color:var(--text);font:14px/1.5 var(--mono);-webkit-font-smoothing:antialiased}
  .wrap{max-width:920px;margin:0 auto;padding:64px 28px 96px}
  .head{display:flex;align-items:baseline;gap:12px;margin-bottom:4px}
  h1{font-size:15px;font-weight:600;letter-spacing:.14em;text-transform:uppercase;margin:0}
  .count{color:var(--accent);font-size:13px}
  .endpoint{color:var(--muted);font-size:13px;margin:0 0 40px}
  .endpoint code{color:var(--text)}
  .cols,.row{display:grid;grid-template-columns:1fr 84px 152px 20px;gap:16px;align-items:baseline}
  .cols{color:var(--muted);font-size:11px;letter-spacing:.12em;text-transform:uppercase;padding:0 10px 10px;border-bottom:1px solid var(--rule)}
  .cols span:nth-child(2),.cols span:nth-child(3){text-align:right}
  ul{list-style:none;margin:0;padding:0}
  li+li{border-top:1px solid var(--rule)}
  .row{padding:16px 10px;text-decoration:none;color:inherit;border-radius:6px;transition:background-color .12s ease}
  .row:hover{background:var(--surface)}
  .row:focus-visible{outline:2px solid var(--focus);outline-offset:-2px;background:var(--surface)}
  .name{font-size:15px;color:var(--text);overflow-wrap:anywhere}
  .age{color:var(--muted);text-align:right;font-variant-numeric:tabular-nums}
  .code{color:var(--accent);text-align:right}
  .go{color:var(--muted);text-align:right}
  .row:hover .go,.row:focus-visible .go{color:var(--text)}
  footer{margin-top:40px;color:var(--muted);font-size:12px;line-height:1.7;border-top:1px solid var(--rule);padding-top:16px}
  footer code{color:var(--text)}
  .empty{margin-top:28px;padding:28px 24px;border:1px dashed var(--rule);border-radius:8px;color:var(--muted)}
  .empty h2{color:var(--text);font-size:14px;font-weight:600;margin:0 0 6px}
  .empty p{margin:0}
  @media (max-width:560px){
    .wrap{padding:40px 18px 72px}
    .cols{display:none}
    .row{grid-template-columns:1fr auto;row-gap:4px;padding:14px 4px}
    .name{grid-column:1/2}
    .go{grid-column:2/3;grid-row:1/2}
    .age{grid-column:1/2;grid-row:2/3;text-align:left;font-size:13px}
    .code{display:none}
  }
  @media (prefers-reduced-motion:reduce){.row{transition:none}}
</style>
<body>
<main class="wrap">
  <div class="head"><h1>Canvas LAN</h1><span class="count">${count} live</span></div>
  <p class="endpoint">Served from <code>${escapeHtml(publicOrigin)}</code></p>
  ${body}
  <footer>
    Each link belongs to one design.<br>
    Run <code>/canvas-lan:status</code> to see which session owns each endpoint.
  </footer>
</main>
</body>
</html>
`;

function validateTarget(target) {
  if (target === null) return null;
  // URL.origin omits :80, so canonical loopback HTTP denotes that explicit default.
  const match = typeof target?.origin === 'string' && /^http:\/\/127\.0\.0\.1(?::([0-9]+))?$/.exec(target.origin);
  if (!match || Number(match[1] ?? 80) < 1 || Number(match[1] ?? 80) > 65535 ||
      typeof target.token !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(target.token)) {
    throw new Error('Invalid canvas target');
  }
  const origin = new URL(target.origin).origin;
  let path;
  if (target.url !== undefined) {
    let parsed;
    try { parsed = new URL(target.url); } catch { throw new Error('Invalid canvas target'); }
    if (parsed.origin !== origin || !parsed.pathname.startsWith(`/${target.token}/`)) {
      throw new Error('Invalid canvas target');
    }
    path = `${parsed.pathname}${parsed.search}`;
  }
  return { origin, token: target.token, ...(path ? { path } : {}) };
}

// Inspect raw segments before URL normalization can hide traversal or token encoding.
// Decoding is iterative: a segment like %252e%252e (double-encoded dots) must be
// rejected, not forwarded for the upstream server to decode again.
function remainderFor(raw, token) {
  const path = raw.split('?')[0];
  const segments = path.split('/');
  if (!raw.startsWith('/') || raw.includes('#') || !safeEqual(segments[1] ?? '', token)) return null;
  try {
    for (const segment of segments) {
      let decoded = segment;
      for (let round = 0; round < 5; round += 1) {
        const next = decodeURIComponent(decoded);
        if (next === decoded) break;
        decoded = next;
      }
      if (decoded === '.' || decoded === '..' || /[\\/\x00-\x1f\x7f]/.test(decoded)) return null;
    }
  } catch { return null; }
  return segments.slice(2).join('/');
}

function extendCsp(value, origin, publicOrigin) {
  const extend = policy => policy.split(';').map(directive => {
    const words = directive.trim().split(/\s+/);
    if (words[0].toLowerCase() !== 'frame-ancestors' || !words.includes(origin) ||
        words.includes("'none'") || words.includes(publicOrigin)) return directive;
    return `${directive.trimEnd()} ${publicOrigin}${directive.slice(directive.trimEnd().length)}`;
  }).join(';');
  return Array.isArray(value) ? value.map(extend) : extend(value);
}

/** Explicit endpoint only: registration and lifecycle serialization belong to the controller. */
export function createCanvasProxy({ host, port, publicOrigin, maxBodyBytes = 50 * 1024 * 1024,
  maxConnections = 64, failureLimit = 30, failureWindowMs = 60000 }) {
  if (typeof host !== 'string' || !host.trim() || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('Invalid proxy endpoint');
  }
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1 ||
      !Number.isInteger(maxConnections) || maxConnections < 1 ||
      !Number.isInteger(failureLimit) || failureLimit < 1 ||
      !Number.isInteger(failureWindowMs) || failureWindowMs < 1) {
    throw new Error('Invalid proxy endpoint');
  }
  const external = new URL(publicOrigin);
  if (!['http:', 'https:'].includes(external.protocol) || external.origin !== publicOrigin) {
    throw new Error('Invalid public origin');
  }
  let target = null;
  // Guest canvases registered by sibling sessions (via the control plane). The
  // owner's own entry stays in `target` and guests never displace it: a binding
  // with a taken token is refused, not replaced.
  const guests = new Map();
  // Age and slug are index-only presentation; the forwarding path never reads them.
  const describeAge = at => {
    const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
    if (seconds < 60) return `${seconds}s`;
    if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
    return `${Math.round(seconds / 3600)}h`;
  };
  const slugOf = path => /\/d\/([^/]+)\//.exec(path ?? '')?.[1] ?? 'canvas';
  let boundPort = null;
  const sockets = new Set();
  const active = new Set();
  // Cancel only the streams forwarding through a given entry, or everything.
  const cancelActive = entry => {
    for (const handle of [...active]) {
      if (!entry || handle.entry === entry) handle.cancel();
    }
  };
  const failures = new Map();
  const renderIndex = () => {
    const rows = [];
    for (const entry of [target, ...guests.values()]) {
      if (!entry?.path || !entry.code) continue;
      // Every rendered field is escaped at this boundary: a design slug reaches
      // this page from an upstream canvas path and is not ours to trust.
      rows.push({ slug: slugOf(entry.path), age: describeAge(entry.at), code: entry.code });
    }
    // Sort the source values, not their escaped forms: ordering must not depend on
    // how an entity happens to serialize.
    rows.sort((left, right) => left.slug.localeCompare(right.slug));
    // Every value that reaches the markup is escaped right here, the short code
    // included, so the invariant does not lean on a second validation elsewhere.
    const list = rows.map(({ slug, age, code }) => ({
      name: escapeHtml(slug), age: escapeHtml(age), code: escapeHtml(code),
    }));
    const count = rows.length;
    const body = count
      ? `<ul>\n${list.map(({ name, age, code }) => `    <li><a class="row" href="/s/${code}"><span class="name">${name}</span><span class="age">${age}</span><span class="code">/s/${code}</span><span class="go" aria-hidden="true">→</span></a></li>`).join('\n')}\n  </ul>`
      : `  <section class="empty"><h2>No canvas is registered on this endpoint.</h2><p>Open a design and it appears here.</p></section>`;
    return indexPage({ publicOrigin, count, body });
  };
  const entryByCode = code => {
    if (typeof code !== 'string' || !CODE.test(code)) return null;
    if (target?.code && safeEqual(target.code, code)) return target;
    for (const entry of guests.values()) {
      if (entry.code && safeEqual(entry.code, code)) return entry;
    }
    return null;
  };
  // Expire failure buckets so a corrected peer recovers without a restart.
  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const [key, bucket] of failures) {
      if (now - bucket.start >= failureWindowMs) failures.delete(key);
    }
  }, Math.min(60000, failureWindowMs));
  sweeper.unref();
  const server = http.createServer((req, res) => {
    const fail = status => {
      if (res.destroyed) return;
      let responseStatus = status;
      // Capability guesses (wrong host, origin, token or short code) are counted
      // per client address; past the limit the same rejection becomes a 429.
      // Legitimate requests are never counted, so they are never throttled.
      if (status === 421 || status === 403 || status === 404) {
        const key = req.socket.remoteAddress ?? 'unknown';
        const now = Date.now();
        let bucket = failures.get(key);
        if (!bucket || now - bucket.start >= failureWindowMs) {
          bucket = { start: now, count: 0 };
          failures.set(key, bucket);
        }
        bucket.count += 1;
        if (bucket.count > failureLimit) responseStatus = 429;
      }
      if (res.headersSent) { res.destroy(); return; }
      const body = responseStatus === 502 ? canvasDownPage : errors[responseStatus];
      res.writeHead(responseStatus, {
        'content-type': responseStatus === 502 ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        // Only the explained page declares a length; other error paths stay byte-identical.
        ...(responseStatus === 502 ? { 'content-length': Buffer.byteLength(body) } : {}),
      });
      res.end(body);
      req.resume();
    };
    if (req.headers.host !== external.host) return fail(421);
    // The index is a plain-text list of what is live. It never redirects and it
    // shows only what a viewer could already follow: a short code, never the
    // upstream token and never anything about the control plane.
    if ((req.url ?? '').split('?')[0] === '/') {
      if (req.method !== 'GET') return fail(404);
      const body = renderIndex();
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        // The page is ours and needs nothing: no fetches, no forms, no base.
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
        'content-length': Buffer.byteLength(body),
      });
      return res.end(body);
    }
    if ((req.url ?? '').startsWith('/s/')) {
      // Each code resolves to the canvas it belongs to, so two live canvases keep
      // two links instead of fighting over one.
      const found = entryByCode((req.url ?? '').split('?')[0].slice(3));
      if (!found?.path || req.method !== 'GET') return fail(target ? 404 : 502);
      res.writeHead(302, { location: `${publicOrigin}${found.path}`, 'cache-control': 'no-store' });
      return res.end();
    }
    // The forwarding target is chosen by the upstream token in the first path
    // segment, so every registered canvas is served by the same listener.
    const candidate = (req.url ?? '').split('?')[0].split('/')[1] ?? '';
    let current = null;
    if (target && safeEqual(target.token, candidate)) current = target;
    else {
      for (const entry of guests.values()) {
        if (safeEqual(entry.token, candidate)) { current = entry; break; }
      }
    }
    // Which unaddressed answer the endpoint gives depends on the owner's own
    // slot only: with no owner canvas the browser following the owner's old
    // link still gets the explained page, whatever guests are attached.
    if (!current) return fail(target ? 404 : 502);
    const remainder = remainderFor(req.url, current.token);
    if (remainder === null) return fail(404);
    const origin = req.headers.origin;
    const nullRead = req.method === 'GET' && (remainder.startsWith('files/') ||
      remainder === 'system.html' || remainder === 'assets/inspector.js');
    if (!(origin === publicOrigin || (origin === undefined && req.method === 'GET') ||
        (origin === 'null' && nullRead))) return fail(403);
    // A declared body over the cap is rejected before any upstream connection.
    const declared = Number.parseInt(req.headers['content-length'] ?? '', 10);
    if (Number.isInteger(declared) && declared > maxBodyBytes) return fail(413);

    const headers = cleanHeaders(req.headers);
    headers.host = new URL(current.origin).host;
    if (origin === publicOrigin) headers.origin = current.origin;
    // Guarded values cannot be removed by a malicious Connection nomination.
    if (origin === 'null') headers.origin = 'null';
    const upstream = http.request(current.origin, {
      path: req.url, method: req.method, headers, agent: false,
    });
    let response;
    const cancel = () => {
      clearTimeout(timer);
      upstream.destroy();
      response?.destroy();
      res.destroy();
      active.delete(handle);
    };
    const handle = { entry: current, cancel };
    active.add(handle);
    const timer = setTimeout(() => {
      fail(502);
      upstream.destroy();
    }, 5000);
    timer.unref();
    res.on('close', cancel);
    res.on('error', cancel);
    req.on('aborted', cancel);
    req.on('error', cancel);
    upstream.on('error', () => {
      clearTimeout(timer);
      fail(502);
    });
    upstream.on('response', incoming => {
      response = incoming;
      clearTimeout(timer); // No body inactivity timeout: healthy SSE can be idle indefinitely.
      incoming.on('error', () => fail(502));
      incoming.on('aborted', () => fail(502));
      const outgoing = cleanHeaders(incoming.headers);
      if (outgoing['content-security-policy']) {
        outgoing['content-security-policy'] = extendCsp(outgoing['content-security-policy'], current.origin, publicOrigin);
      }
      res.writeHead(incoming.statusCode, outgoing);
      incoming.pipe(res);
      res.on('finish', () => {
        // The response is complete; a client body still arriving then only
        // holds the upstream request open, so stop forwarding it. Open-ended
        // responses (SSE) never finish and keep streaming as before.
        if (!req.readableEnded) req.destroy();
      });
    });
    // Undeclared (chunked) bodies are counted while forwarding and cut at the cap.
    let forwarded = 0;
    req.on('data', chunk => {
      forwarded += chunk.length;
      if (forwarded > maxBodyBytes) {
        upstream.destroy();
        clearTimeout(timer);
        fail(413);
      }
    });
    req.pipe(upstream);
  });
  server.on('connection', socket => {
    // Beyond the cap a socket is destroyed before request handling; the cap
    // only has to be generous enough for the expected one or two viewers.
    if (sockets.size >= maxConnections) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  return {
    get port() { return boundPort; },
    setTarget(next, code) {
      const validated = validateTarget(next);
      const validCode = code === undefined ? undefined : validateCode(code);
      if (validated && target && validated.origin === target.origin &&
          validated.token === target.token && validated.path === target.path &&
          target.code === validCode) return;
      const previous = target;
      target = validated && { ...validated, ...(validCode ? { code: validCode } : {}), at: Date.now() };
      // Rotation retires the streams of the entry it replaced, not the others.
      if (previous) cancelActive(previous);
    },
    hasTarget(token) {
      return typeof token === 'string' && (target?.token === token || guests.has(token));
    },
    addGuest(entry) {
      if (!entry || typeof entry !== 'object' || typeof entry.canvasId !== 'string' ||
          typeof entry.instanceId !== 'string' || typeof entry.url !== 'string') {
        throw new Error('Invalid canvas registration');
      }
      const validated = validateTarget({ origin: entry.origin, token: entry.token, url: entry.url });
      // The owner's own capability is reserved: a guest with the same token is
      // refused upstream, so control-plane callers must not admit it here.
      if (target && safeEqual(target.token, validated.token)) throw new Error('Canvas target is owned');
      if (guests.has(validated.token)) throw new Error('Canvas target is registered');
      const stored = Object.freeze({ ...validated, code: validateCode(entry.code), canvasId: entry.canvasId, instanceId: entry.instanceId, at: Date.now() });
      guests.set(stored.token, stored);
      return stored;
    },
    removeGuest(token) {
      const stored = typeof token === 'string' ? guests.get(token) : null;
      if (!stored) return false;
      guests.delete(token);
      cancelActive(stored);
      return true;
    },
    async start() {
      if (server.listening) return boundPort;
      await new Promise((resolve, reject) => {
        const onError = error => { server.off('listening', onListening); reject(error); };
        const onListening = () => { server.off('error', onError); resolve(); };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      });
      boundPort = server.address().port;
      return boundPort;
    },
    async stop() {
      clearInterval(sweeper);
      const closed = new Promise(resolve => server.close(resolve));
      cancelActive();
      for (const socket of sockets) socket.destroy();
      await closed;
      boundPort = null;
    },
  };
}
