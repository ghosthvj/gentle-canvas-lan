import http from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { parseCanvasUrl } from './config.js';
import { INSTANCE_ID_PATTERN, SECRET_PATTERN } from './discovery.js';

// Plain statuses with no explanation, the same posture as the data plane: the
// control surface is secret-authenticated, so any detail in a rejection body
// would only help a caller learn the endpoint from which it was rejected.
const errors = {
  400: 'Bad Request\n', 403: 'Forbidden\n', 404: 'Not Found\n',
  409: 'Conflict\n', 413: 'Payload Too Large\n', 421: 'Misdirected Request\n',
  429: 'Too Many Requests\n', 500: 'Internal Server Error\n',
};

/**
 * A short code is a capability for a canvas, not for the process that minted it:
 * deriving it from the canvas token is what lets a link outlive a handover, when
 * another session becomes the owner and mints its own codes. It gives nothing away
 * that following the link did not already reveal — `/s/<code>` redirects to the
 * token path — and 64 bits of a hash over 16+ characters of caller entropy is not
 * the weak side of that pair.
 */
export const canvasCode = token => createHash('sha256').update(String(token)).digest('hex').slice(0, 16);

export class RegistrationError extends Error {
  constructor(status) {
    super('Registration rejected.');
    this.name = 'RegistrationError';
    this.status = status;
  }
}

/**
 * The control plane is the loopback socket where sibling sessions discover the
 * owner: `GET /health`, `POST /register`, `POST /unregister`, all behind the
 * discovery record's secret. It is bound exclusively to `127.0.0.1:0`, so a
 * register endpoint is unreachable from the LAN by construction.
 *
 * `admit`/`release` wire registrations into the data plane (the proxy registry),
 * and `taken` reserves a token the owner already serves — attaching must never
 * displace the owner's own canvas, and the book never overrides the proxy.
 */
export function createControlPlane({
  secret, instanceId, publicOrigin,
  maxRegistrations = 16, maxBodyBytes = 8192, maxConnections = 16,
  failureLimit = 30, failureWindowMs = 60000, requestTimeoutMs = 5000,
  leaseTtlMs = 30000,
  admit = () => {}, release = () => {}, taken = () => false,
}) {
  if (typeof secret !== 'string' || !SECRET_PATTERN.test(secret)) {
    throw new Error('Invalid control plane secret');
  }
  if (typeof instanceId !== 'string' || !INSTANCE_ID_PATTERN.test(instanceId)) {
    throw new Error('Invalid control plane instance');
  }
  const external = new URL(publicOrigin);
  if (!['http:', 'https:'].includes(external.protocol) || external.origin !== publicOrigin) {
    throw new Error('Invalid public origin');
  }
  for (const [name, value] of [['maxRegistrations', maxRegistrations], ['maxBodyBytes', maxBodyBytes],
    ['maxConnections', maxConnections], ['failureLimit', failureLimit],
    ['failureWindowMs', failureWindowMs], ['requestTimeoutMs', requestTimeoutMs]]) {
    if (!Number.isInteger(value) || value < 1) throw new Error(`Invalid ${name}`);
  }

  // The book is the single registry of guest canvases; the proxy holds the very
  // same entry objects via `admit`, so forwarding and bookkeeping cannot drift.
  const book = new Map();
  const register = (url, instance) => {
    if (typeof url !== 'string' || typeof instance !== 'string' || !INSTANCE_ID_PATTERN.test(instance)) {
      throw new RegistrationError(400);
    }
    let parsed;
    try { parsed = parseCanvasUrl(url); } catch (error) {
      if (error instanceof TypeError) throw new RegistrationError(400);
      throw error;
    }
    const entries = [...book.values()];
    const mine = entries.find(entry => entry.instanceId === instance);
    if (entries.some(entry => entry.instanceId !== instance && (entry.token === parsed.token || entry.url === parsed.url))) {
      throw new RegistrationError(409);
    }
    if (taken(parsed.token) && (!mine || mine.token !== parsed.token)) {
      throw new RegistrationError(409);
    }
    if (!mine && book.size >= maxRegistrations) {
      throw new RegistrationError(429);
    }
    const location = new URL(parsed.url);
    const entry = Object.freeze({
      canvasId: randomUUID(), instanceId: instance,
      url: parsed.url, origin: parsed.origin, token: parsed.token,
      path: `${location.pathname}${location.search}`,
      // One code per canvas: the endpoint holds a link per live canvas instead of
      // one pointing at whichever registered last, and the same canvas keeps its
      // link when another session takes the endpoint over.
      code: canvasCode(parsed.token),
      // A registration is a lease, not a fact: a client that stops renewing is
      // reaped instead of being forwarded to forever.
      leaseUntil: Date.now() + leaseTtlMs,
    });
    if (mine) {
      book.delete(mine.token);
      release(mine);
    }
    admit(entry);
    book.set(entry.token, entry);
    armExpiry(entry);
    return entry;
  };
  const unregister = (canvasId, instance) => {
    if (typeof canvasId !== 'string' || typeof instance !== 'string') return false;
    const entry = [...book.values()].find(candidate =>
      candidate.canvasId === canvasId && candidate.instanceId === instance);
    if (!entry) return false;
    book.delete(entry.token);
    release(entry);
    return true;
  };
  // Expiry is a property of the book, not of a request: a client killed without
  // unregistering disappears once its lease lapses. Each entry carries its own
  // expiry timer, so the removal happens at the deadline instead of at the next
  // sweep, and revocation is immediate rather than "within one interval".
  const expiry = new Map();
  const revoke = entry => {
    const timer = expiry.get(entry.token);
    if (timer) { clearTimeout(timer); expiry.delete(entry.token); }
    if (!book.delete(entry.token)) return;
    release(entry);
  };
  const armExpiry = entry => {
    const timer = expiry.get(entry.token);
    if (timer) clearTimeout(timer);
    // The floor only guards a pathological TTL; it is not a correctness bound.
    const delay = Math.max(0, entry.leaseUntil - Date.now());
    const handle = setTimeout(() => {
      const live = book.get(entry.token);
      if (live && live.leaseUntil <= Date.now()) revoke(live);
      else if (live) armExpiry(live);
    }, delay);
    handle.unref?.();
    expiry.set(entry.token, handle);
  };
  const renew = (canvasId, instance) => {
    if (typeof canvasId !== 'string' || typeof instance !== 'string') return false;
    const entry = [...book.values()].find(candidate =>
      candidate.canvasId === canvasId && candidate.instanceId === instance);
    // An expired lease is not renewable: resurrecting it would keep a dead
    // registration routable past the contract that just revoked it.
    if (!entry || entry.leaseUntil <= Date.now()) {
      if (entry) revoke(entry);
      return false;
    }
    const renewed = Object.freeze({ ...entry, leaseUntil: Date.now() + leaseTtlMs });
    book.set(renewed.token, renewed);
    armExpiry(renewed);
    return true;
  };
  // A sweep stays as a net for a lost timer, but correctness no longer depends on it.
  const reap = () => {
    const now = Date.now();
    for (const entry of [...book.values()]) {
      if (entry.leaseUntil <= now) revoke(entry);
      else armExpiry(entry);
    }
  };
  const reaper = setInterval(reap, Math.min(10000, Math.max(25, Math.floor(leaseTtlMs / 3))));
  reaper.unref();
  const entries = () => [...book.values()].filter(entry => entry.leaseUntil > Date.now());

  const boundPort = { current: null };
  const sockets = new Set();
  const failures = new Map();
  // The failure-bucket policy is deliberately parallel to the data plane's
  // (src/proxy.js): same per-address bucket, same window accounting, same
  // limit-to-429 conversion, same sweeper reset. It is restated here instead
  // of shared because the data plane is frozen 0.1.2 behaviour this branch
  // must not touch, and the control plane must not grow a dependency on it.
  // The two implementations must change together — a caller can probe either
  // plane from the same address, and diverging windows, limits or resets would
  // make one plane a softer target than the other.
  // Expire failure buckets so a corrected caller recovers without a restart.
  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const [key, bucket] of failures) {
      if (now - bucket.start >= failureWindowMs) failures.delete(key);
    }
  }, Math.min(60000, failureWindowMs));
  sweeper.unref();
  const server = http.createServer(handler);
  server.on('connection', socket => {
    // Beyond the cap a socket is destroyed before request handling, matching
    // the data plane's connection discipline.
    if (sockets.size >= maxConnections) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  async function handler(req, res) {
    const timer = setTimeout(() => req.destroy(), requestTimeoutMs);
    timer.unref();
    const settle = () => clearTimeout(timer);
    res.on('finish', settle);
    res.on('close', settle);
    const respond = (status, payload) => {
      if (res.destroyed || res.headersSent) return;
      res.writeHead(status, {
        'content-type': typeof payload === 'string' ? 'text/plain; charset=utf-8' : 'application/json',
        'cache-control': 'no-store',
      });
      res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    };
    const fail = (status, counted = false) => {
      if (res.destroyed || res.headersSent) return req.resume();
      let responseStatus = status;
      // Capability guesses (wrong host, secret or route) count per address
      // like the data plane; legitimate requests are never converted to 429.
      // The bucket update mirrors the data plane's — see the note at the
      // sweeper above: the two must change together.
      if (counted) {
        const address = req.socket.remoteAddress ?? 'unknown';
        const now = Date.now();
        let bucket = failures.get(address);
        if (!bucket || now - bucket.start >= failureWindowMs) {
          bucket = { start: now, count: 0 };
          failures.set(address, bucket);
        }
        bucket.count += 1;
        if (bucket.count > failureLimit) responseStatus = 429;
      }
      respond(responseStatus, errors[responseStatus] ?? 'Rejected\n');
      req.resume();
    };
    if (req.headers.host !== `127.0.0.1:${boundPort.current}`) return fail(421, true);
    const provided = Buffer.from(String(req.headers.authorization ?? ''), 'utf8');
    const expected = Buffer.from(`Bearer ${secret}`, 'utf8');
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
      return fail(403, true);
    }
    const route = `${req.method} ${req.url}`;
    if (route === 'GET /health') return respond(200, { instanceId });
    if (route !== 'POST /register' && route !== 'POST /unregister' && route !== 'POST /renew') return fail(404, true);

    const declared = Number.parseInt(req.headers['content-length'] ?? '', 10);
    if (Number.isInteger(declared) && declared > maxBodyBytes) return fail(413);
    const chunks = [];
    let received = 0;
    let rejected = false;
    const failure = () => { rejected = true; fail(413); };
    req.on('data', chunk => {
      received += chunk.length;
      if (received > maxBodyBytes) return failure();
      chunks.push(chunk);
    });
    req.on('error', failure);
    // An aborted or timed-out request never emits 'end': settle on every
    // terminal path so the handler always exits instead of pending forever
    // with its chunks and closures retained. The bytes already received then
    // flow through the same validation as a completed request; a connection
    // reset mid-body still marks the request rejected, so a dead client never
    // mutates the registry.
    // Only a body that arrived in full may be admitted. A request that aborted,
    // timed out, or closed short of its declared length is dropped: an
    // authenticated caller must not be able to park a live registration by
    // sending valid JSON and then dying before the rest of it.
    const complete = await new Promise(resolve => {
      req.on('end', () => resolve(true));
      req.on('error', () => resolve(false));
      req.on('close', () => resolve(false));
      req.resume();
    });
    if (!complete || rejected) return;
    if (Number.isInteger(declared) && received !== declared) return;
    let payload;
    try {
      payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return fail(400);
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return fail(400);
    try {
      if (route === 'POST /register') {
        // The register answer is the one place URLs are returned on purpose: an
        // authenticated session needs the owner's link to build its own. Every
        // rejection path stays an unexplained plain status instead.
        const entry = register(payload.url, payload.instanceId);
        return respond(200, {
          canvasId: entry.canvasId, token: entry.token,
          lanUrl: `${publicOrigin}${entry.path}`,
          shortUrl: `${publicOrigin}/s/${entry.code}`,
        });
      }
      if (route === 'POST /renew') {
        // Renewal carries no payload of its own: the book is the only authority
        // on what a canvas id belongs to.
        if (!renew(payload.canvasId, payload.instanceId)) throw new RegistrationError(404);
        return respond(200, { ok: true });
      }
      unregister(payload.canvasId, payload.instanceId);
      return respond(200, { ok: true });
    } catch (error) {
      if (error instanceof RegistrationError) return fail(error.status);
      if (error instanceof TypeError) return fail(400);
      return fail(500);
    }
  }

  return {
    get port() { return boundPort.current; },
    get address() { return server.address()?.address ?? null; },
    entries,
    async start() {
      if (server.listening) return boundPort.current;
      await new Promise((resolve, reject) => {
        const onError = error => { server.off('listening', onListening); reject(error); };
        const onListening = () => { server.off('error', onError); resolve(); };
        server.once('error', onError);
        server.once('listening', onListening);
        // Loopback only, always ephemeral: the control plane is never bound to
        // the configured LAN endpoint and never competes for its port.
        server.listen(0, '127.0.0.1');
      });
      boundPort.current = server.address().port;
      return boundPort.current;
    },
    async stop() {
      clearInterval(reaper);
      for (const timer of expiry.values()) clearTimeout(timer);
      expiry.clear();
      clearInterval(sweeper);
      const closed = new Promise(resolve => server.close(resolve));
      for (const socket of sockets) socket.destroy();
      await closed;
      boundPort.current = null;
    },
  };
}


// A link from the owner is only usable when it parses as an absolute http(s) URL
// with no embedded credentials, fragment or query surprises.
function linkUrl(value) {
  if (typeof value !== 'string') return null;
  let parsed;
  try { parsed = new URL(value); } catch { return null; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  // The canvas link legitimately carries the design query; credentials and a
  // fragment never belong in an advertised link.
  if (parsed.username || parsed.password || parsed.hash) return null;
  return parsed;
}

/**
 * Client side of the control plane: ask the recorded owner to host a canvas.
 * The answer is validated so a malformed owner response never becomes a link.
 */
export async function registerCanvas(record, url, instanceId, { fetchImpl = fetch, timeoutMs = 2000 } = {}) {
  if (!record || typeof url !== 'string') throw new TypeError('Control registration needs a record and a canvas URL.');
  const response = await fetchImpl(`http://127.0.0.1:${record.controlPort}/register`, {
    method: 'POST', redirect: 'error',
    headers: { authorization: `Bearer ${record.secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ url, instanceId }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    try { await response.body?.cancel(); } catch {}
    throw new Error('Control registration was rejected.');
  }
  const body = await response.json().catch(() => null);
  const token = new URL(url).pathname.split('/')[1];
  if (!body || body.token !== token || typeof body.canvasId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.canvasId)) {
    throw new Error('Control registration was malformed.');
  }
  // The links we advertise come from the owner, so they are validated like any
  // other untrusted input: same origin, and the paths that URL is supposed to have.
  const lan = linkUrl(body.lanUrl);
  const short = linkUrl(body.shortUrl);
  if (!lan || !short || lan.origin !== short.origin) throw new Error('Control registration was malformed.');
  if (!lan.pathname.startsWith(`/${token}/`)) throw new Error('Control registration was malformed.');
  if (!/^\/s\/[A-Za-z0-9_-]{16,128}$/.test(short.pathname)) throw new Error('Control registration was malformed.');
  return { canvasId: body.canvasId, token: body.token, lanUrl: body.lanUrl, shortUrl: body.shortUrl };
}

export async function unregisterCanvas(record, canvasId, instanceId, { fetchImpl = fetch, timeoutMs = 2000 } = {}) {
  if (!record || typeof canvasId !== 'string') return false;
  try {
    const response = await fetchImpl(`http://127.0.0.1:${record.controlPort}/unregister`, {
      method: 'POST', redirect: 'error',
      headers: { authorization: `Bearer ${record.secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ canvasId, instanceId }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    try { await response.body?.cancel(); } catch {}
    return response.ok;
  } catch {
    return false;
  }
}

/** Keep this session's registration alive on the owner's book. */
export async function renewCanvas(record, canvasId, instanceId, { fetchImpl = fetch, timeoutMs = 2000 } = {}) {
  if (!record || typeof canvasId !== 'string') return false;
  try {
    const response = await fetchImpl(`http://127.0.0.1:${record.controlPort}/renew`, {
      method: 'POST', redirect: 'error',
      headers: { authorization: `Bearer ${record.secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ canvasId, instanceId }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    try { await response.body?.cancel(); } catch {}
    return response.ok;
  } catch {
    return false;
  }
}
