import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createCanvasProxy } from '../src/proxy.js';

const token = 'abcdefghijklmnop';
const publicOrigin = 'https://canvas.example.test';
const host = new URL(publicOrigin).host;
const requestTo = (port, path, options = {}) => new Promise((resolve, reject) => {
  const req = http.request({
    host: '127.0.0.1', port, path, method: options.method ?? 'GET',
    headers: { host, ...options.headers },
  }, res => {
    let body = '';
    res.on('data', chunk => { body += chunk; });
    res.on('error', reject);
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
  });
  req.on('error', reject);
  req.end(options.body);
});
const listen = async server => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
};
const close = server => new Promise(resolve => {
  server.close(resolve);
  server.closeAllConnections();
});
async function fixture(t) {
  const seen = [];
  let mutations = 0;
  const upstream = http.createServer(async (req, res) => {
    seen.push({ url: req.url, method: req.method, headers: req.headers });
    if (req.url.includes('/events')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: ready\n\n');
      return;
    }
    if (req.url.includes('/hang')) return;
    if (req.url.includes('/abort')) {
      res.writeHead(200);
      res.write('partial');
      setTimeout(() => res.destroy(), 20);
      return;
    }
    if (!['GET', 'POST'].includes(req.method)) {
      res.writeHead(405, { allow: 'GET, POST' });
      res.end('Method not allowed');
      return;
    }
    let body = '';
    try {
      for await (const chunk of req) body += chunk;
    } catch {
      return; // Aborted by the proxy (e.g. body cap): no mutation is counted.
    }
    if (req.method === 'POST') mutations++;
    res.writeHead(201, {
      'content-type': 'application/json',
      'content-security-policy': req.url.includes('/page')
        ? "default-src 'self'; frame-ancestors 'none'"
        : `default-src ${origin}; frame-ancestors 'self' ${origin}; img-src ${origin}`,
      connection: 'keep-alive, x-private',
      'x-private': 'hidden',
    });
    res.end(JSON.stringify({ url: req.url, method: req.method, body }));
  });
  const upstreamPort = await listen(upstream);
  const origin = `http://127.0.0.1:${upstreamPort}`;
  const proxy = createCanvasProxy({ host: '127.0.0.1', port: 0, publicOrigin });
  await proxy.start();
  proxy.setTarget({ origin, token });
  t.after(async () => { await proxy.stop(); await close(upstream); });
  const request = (path = `/${token}/`, options = {}) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: proxy.port, path, method: options.method ?? 'GET',
      headers: { host, ...options.headers },
    }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end(options.body);
  });
  return { proxy, upstream, origin, seen, request, mutations: () => mutations };
}

const errors = { 421: 'Misdirected Request\n', 404: 'Not Found\n', 403: 'Forbidden\n' };
const canvasDown = /Gentle Design canvas is not running/;
async function rejected(f, path, options, status) {
  const before = [f.seen.length, f.mutations()];
  const response = await f.request(path, options);
  assert.equal(response.status, status);
  if (options.method === 'HEAD') assert.equal(response.body, '');
  else if (status === 502) {
    assert.match(response.body, canvasDown);
    assert.match(response.headers['content-type'], /^text\/html/);
  } else assert.equal(response.body, errors[status]);
  assert.deepEqual([f.seen.length, f.mutations()], before);
}

test('guards reject hosts, origins and raw path tricks without upstream effects', async t => {
  const f = await fixture(t);
  await rejected(f, `/${token}/`, { headers: { host: 'evil.test', 'x-forwarded-host': host } }, 421);
  for (const path of [
    '/wrongtokenabcdef/', `http://${host}/${token}/`, `/%61${token.slice(1)}/`,
    `/${token}extra/`, `/${token}/../other`, `/${token}/%2e%2e/other`,
    `/${token}\\other`, `/${token}/%5cother`, `/${token}/./files/a`,
    `/${token}/%252e%252e/other`, `/%25${token.slice(1)}/`,
  ]) await rejected(f, path, {}, 404);
  for (const origin of ['https://evil.test', `${publicOrigin}/`, 'null']) {
    await rejected(f, `/${token}/`, { headers: { origin } }, 403);
    await rejected(f, `/${token}/comments`, { method: 'POST', headers: { origin }, body: '{}' }, 403);
  }
  for (const method of ['POST', 'HEAD', 'OPTIONS']) {
    await rejected(f, `/${token}/`, { method }, 403);
  }
  await rejected(f, `/${token}/files/a`, { method: 'POST', headers: { origin: 'null' } }, 403);
});

test('forwards GET/query, JSON POST, exact origins and upstream method errors', async t => {
  const f = await fixture(t);
  const path = `/${token}/files/a?q=%2F&x=1`;
  const get = await f.request(path);
  assert.equal(get.status, 201);
  assert.equal(get.body, JSON.stringify({ url: path, method: 'GET', body: '' }));
  const body = '{"comment":"hello"}';
  const post = await f.request(`/${token}/comments`, {
    method: 'POST', headers: { origin: publicOrigin, 'content-type': 'application/json' }, body,
  });
  assert.equal(post.status, 201);
  assert.equal(post.body, JSON.stringify({ url: `/${token}/comments`, method: 'POST', body }));
  assert.equal(f.mutations(), 1);
  assert.equal(f.seen[1].headers.origin, f.origin);
  assert.equal(f.seen[1].headers['content-type'], 'application/json');
  const method = await f.request(`/${token}/`, { method: 'DELETE', headers: { origin: publicOrigin } });
  assert.equal(method.status, 405);
  assert.equal(method.body, 'Method not allowed');
  assert.equal(method.headers.allow, 'GET, POST');
  for (const remainder of ['files/a.svg', 'system.html', 'assets/inspector.js']) {
    assert.equal((await f.request(`/${token}/${remainder}?x=1`, { headers: { origin: 'null' } })).status, 201);
    assert.equal(f.seen.at(-1).headers.origin, 'null');
  }
});

test('encoded spaces, hashes and UTF-8 resource filenames reach the canvas unchanged', async t => {
  const f = await fixture(t);
  for (const name of ['my%20board.html', 'section%23one.svg', 'caf%C3%A9.css']) {
    const path = `/${token}/files/demo/${name}`;
    const response = await f.request(path, { headers: { origin: 'null' } });
    assert.equal(response.status, 201);
    assert.equal(response.body, JSON.stringify({ url: path, method: 'GET', body: '' }));
    assert.equal(f.seen.at(-1).url, path);
  }
  await rejected(f, `/${token}/files/demo/raw#fragment`, {}, 404);
  assert.equal(f.mutations(), 0);
});

test('strips unsafe headers and changes only eligible CSP directive', async t => {
  const f = await fixture(t);
  const response = await f.request(`/${token}/files/a`, { headers: {
    origin: publicOrigin, referer: 'https://secret.test/',
    connection: 'keep-alive, x-secret', 'x-secret': 'hidden',
    forwarded: 'host=evil', 'x-forwarded-host': 'evil', 'x-forwarded-proto': 'http',
    'x-real-ip': 'evil',
  } });
  const headers = f.seen[0].headers;
  for (const name of ['referer', 'x-secret', 'forwarded', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip']) {
    assert.equal(headers[name], undefined);
  }
  assert.equal(headers.host, new URL(f.origin).host);
  assert.equal(response.headers['x-private'], undefined);
  assert.equal(response.headers['access-control-allow-origin'], undefined);
  assert.equal(response.headers['content-security-policy'],
    `default-src ${f.origin}; frame-ancestors 'self' ${f.origin} ${publicOrigin}; img-src ${f.origin}`);
  assert.equal((await f.request(`/${token}/page`)).headers['content-security-policy'],
    "default-src 'self'; frame-ancestors 'none'");
});

test('request bodies larger than the cap are rejected without upstream effects', async t => {
  const f = await fixture(t);
  const big = 'x'.repeat(60 * 1024 * 1024);
  const before = [f.seen.length, f.mutations()];
  const response = await f.request(`/${token}/comments`, {
    method: 'POST', headers: { origin: publicOrigin, 'content-type': 'text/plain' }, body: big,
  });
  assert.equal(response.status, 413);
  assert.equal(response.body, 'Payload Too Large\n');
  assert.deepEqual([f.seen.length, f.mutations()], before, 'declared oversize body never reaches upstream');
  // Legitimate bodies below the cap still forward.
  const ok = await f.request(`/${token}/comments`, {
    method: 'POST', headers: { origin: publicOrigin, 'content-type': 'text/plain' }, body: 'small',
  });
  assert.equal(ok.status, 201);
});

test('capability failures are rate-limited per address with 429, legit traffic unaffected', { timeout: 4000 }, async t => {
  const f = await fixture(t);
  const limited = createCanvasProxy({
    host: '127.0.0.1', port: 0, publicOrigin,
    failureLimit: 3, failureWindowMs: 60000,
  });
  await limited.start();
  t.after(() => limited.stop());
  limited.setTarget({ origin: f.origin, token });
  const probe = (path, options = {}) => requestTo(limited.port, path, options).then(r => r.status);
  // Three wrong-token attempts pass with 404; the fourth is rejected as 429.
  assert.equal(await probe('/wrongtokenabcdef/'), 404);
  assert.equal(await probe('/wrongtokenabcdef/'), 404);
  assert.equal(await probe('/wrongtokenabcdef/'), 404);
  assert.equal(await probe('/wrongtokenabcdef/'), 429);
  assert.equal(await probe(`/s/wrongwrongwrongwrong`), 429, 'short-code guesses share the bucket');
  // A legitimate request from the same address is never throttled by failures.
  assert.equal(await probe(`/${token}/`), 201);
});

test('failure window expiry restores normal rejections', { timeout: 4000 }, async t => {
  const f = await fixture(t);
  const limited = createCanvasProxy({
    host: '127.0.0.1', port: 0, publicOrigin,
    failureLimit: 2, failureWindowMs: 60,
  });
  await limited.start();
  t.after(() => limited.stop());
  limited.setTarget({ origin: f.origin, token });
  const probe = path => requestTo(limited.port, path).then(r => r.status);
  assert.equal(await probe('/wrongtokenabcdef/'), 404);
  assert.equal(await probe('/wrongtokenabcdef/'), 404);
  assert.equal(await probe('/wrongtokenabcdef/'), 429);
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(await probe('/wrongtokenabcdef/'), 404, 'bucket expired, counting restarts');
});

function stream(f, remainder = 'events') {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: f.proxy.port, path: `/${token}/${remainder}`, headers: { host } });
    req.on('error', reject);
    req.on('response', res => {
      res.on('error', () => {});
      res.once('data', chunk => resolve({ req, res, chunk: chunk.toString() }));
    });
  });
}

test('SSE streams immediately, survives header deadline, disconnect cancels upstream', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  const incoming = once(f.upstream, 'request');
  const s = await stream(f);
  assert.equal(s.chunk, 'data: ready\n\n');
  assert.equal(s.res.statusCode, 200);
  f.proxy.setTarget({ origin: f.origin, token });
  await new Promise(resolve => setTimeout(resolve, 5100));
  assert.equal(s.res.destroyed, false);
  const [upReq, upRes] = await incoming;
  const nextChunk = once(s.res, 'data');
  upRes.write('data: later\n\n');
  assert.equal((await nextChunk)[0].toString(), 'data: later\n\n');
  const ended = once(upReq.socket, 'close');
  s.req.destroy();
  await ended;
});

test('target validation preserves registration; rotation closes streams and rejects old token', { timeout: 2000 }, async t => {
  const f = await fixture(t);
  for (const origin of ['http://localhost:1234', 'https://127.0.0.1:1234',
    'http://127.0.0.1:0', 'http://user@127.0.0.1:1234', `${f.origin}/path`]) {
    assert.throws(() => f.proxy.setTarget({ origin, token }), /Invalid canvas target/);
  }
  for (const invalidToken of ['short', 'x'.repeat(129), 'x'.repeat(15) + '%']) {
    assert.throws(() => f.proxy.setTarget({ origin: f.origin, token: invalidToken }), /Invalid canvas target/);
  }
  assert.equal((await f.request()).status, 201);
  assert.doesNotThrow(() => f.proxy.setTarget({ origin: f.origin, token: 'x'.repeat(128) }));
  assert.doesNotThrow(() => f.proxy.setTarget({ origin: 'http://127.0.0.1', token }));
  assert.doesNotThrow(() => f.proxy.setTarget({ origin: 'http://127.0.0.1:80', token }));
  f.proxy.setTarget({ origin: f.origin, token });
  assert.equal((await f.request()).status, 201);
  const s = await stream(f);
  const closed = new Promise(resolve => s.res.once('close', resolve));
  const replacement = 'qrstuvwxyzABCDEF';
  f.proxy.setTarget({ origin: f.origin, token: replacement });
  await closed;
  await rejected(f, `/${token}/`, {}, 404);
  assert.equal((await f.request(`/${replacement}/`)).status, 201);
  f.proxy.setTarget({ origin: f.origin, token });
  const cleared = await stream(f);
  const clearClosed = new Promise(resolve => cleared.res.once('close', resolve));
  f.proxy.setTarget(null);
  await clearClosed;
  await rejected(f, `/${replacement}/`, {}, 502);
  f.proxy.setTarget({ origin: f.origin, token });
  const rotated = await stream(f);
  const rotateClosed = new Promise(resolve => rotated.res.once('close', resolve));
  const second = http.createServer((_req, res) => res.end('new upstream'));
  const secondPort = await listen(second);
  t.after(() => close(second));
  const listenerPort = f.proxy.port;
  f.proxy.setTarget({ origin: `http://127.0.0.1:${secondPort}`, token });
  await rotateClosed;
  assert.equal(f.proxy.port, listenerPort);
  const changed = await f.request();
  assert.equal(changed.status, 200);
  assert.equal(changed.body, 'new upstream');
});

test('each registration keeps its own short code and never upstreams', async t => {
  const f = await fixture(t);
  const shortCode = 'AbCdEfGhIjKlMnOp';
  const proxy = createCanvasProxy({ host: '127.0.0.1', port: 0, publicOrigin });
  await proxy.start();
  t.after(() => proxy.stop());
  const get = path => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: proxy.port, path, headers: { host } }, res => {
      res.resume();
      resolve({ status: res.statusCode, location: res.headers.location });
    }).on('error', reject);
  });
  assert.equal((await get(`/s/${shortCode}`)).status, 502, 'with no canvas the code answers the explained page');
  proxy.setTarget({ origin: f.origin, token, url: `${f.origin}/${token}/d/demo/?view=2` }, shortCode);
  const before = f.seen.length;
  assert.deepEqual(await get(`/s/${shortCode}`),
    { status: 302, location: `${publicOrigin}/${token}/d/demo/?view=2` });
  assert.equal(f.seen.length, before, 'the redirect never reaches upstream');
  assert.equal((await get('/s/wrongwrongwrong')).status, 404);
  assert.equal((await get(`/s/${shortCode}X`)).status, 404, 'prefix-extended code must not redirect');
  assert.equal((await get(`/s/${shortCode.slice(0, -1)}`)).status, 404, 'truncated code must not redirect');
  assert.equal((await get(`/s/${shortCode}/extra`)).status, 404, 'code with suffix path must not redirect');

  // A new registration gets a new code: the replaced one stops resolving, so a
  // card never advertises a link that follows someone else's canvas.
  const rotated = 'QqWwEeRrTtYyUuIi';
  proxy.setTarget({ origin: f.origin, token, url: `${f.origin}/${token}/d/demo/?view=3` }, rotated);
  assert.equal((await get(`/s/${shortCode}`)).status, 404, 'a replaced registration loses its code');
  assert.deepEqual(await get(`/s/${rotated}`),
    { status: 302, location: `${publicOrigin}/${token}/d/demo/?view=3` });
  proxy.setTarget({ origin: f.origin, token }, rotated);
  assert.equal((await get(`/s/${rotated}`)).status, 404, 'target without a public path cannot redirect');
  await proxy.stop();
});

test('the index lists live canvases as an html page and never redirects', async t => {
  const f = await fixture(t);
  const own = 'AbCdEfGhIjKlMnOp';
  f.proxy.setTarget({ origin: f.origin, token, url: `${f.origin}/${token}/d/own-canvas/?view=1` }, own);
  const guestCode = 'GvstAbCdEfGhIjKl';
  const guestToken = 'g'.repeat(16);
  f.proxy.addGuest({
    canvasId: '11111111-1111-1111-1111-111111111111', instanceId: 'instance-bbbbbbbb',
    code: guestCode, origin: f.origin, token: guestToken,
    url: `${f.origin}/${guestToken}/d/guest-canvas/?v=2`,
  });
  const index = await f.request('/', {});
  assert.equal(index.status, 200);
  assert.match(index.headers['content-type'], /^text\/html/);
  assert.equal(index.headers['cache-control'], 'no-store');
  assert.match(index.headers['content-security-policy'], /default-src 'none'/);
  assert.equal(index.headers.location, undefined, 'the index never redirects');
  assert.match(index.body, /<span class="name">own-canvas<\/span>/);
  assert.match(index.body, /<span class="name">guest-canvas<\/span>/);
  assert.match(index.body, /href="\/s\/AbCdEfGhIjKlMnOp"/);
  assert.match(index.body, /href="\/s\/GvstAbCdEfGhIjKl"/);
  assert.match(index.body, /<span class="count">2 live<\/span>/);
  assert.match(index.body, /Served from <code>https:\/\/canvas\.example\.test<\/code>/);
  assert.doesNotMatch(index.body, new RegExp(token), 'the index never exposes the upstream token');
  assert.equal(f.seen.length, 0, 'the index never reaches upstream');
  assert.equal((await f.request('/', { method: 'POST' })).status, 404, 'only GET shows the index');
  assert.equal((await f.request('/', { headers: { host: 'evil.test' } })).status, 421);
  assert.match((await f.request('/', {})).body, /own-canvas/i);
  await f.proxy.setTarget(null);
  assert.match((await f.request('/', {})).body, /guest-canvas/, 'a guest outlives the owner canvas');
  f.proxy.removeGuest(guestToken);
  const empty = await f.request('/', {});
  assert.equal(empty.status, 200);
  assert.match(empty.body, /No canvas is registered on this endpoint\./);
  assert.match(empty.body, /Open a design and it appears here\./);
  assert.match(empty.body, /<span class="count">0 live<\/span>/);
});

test('missing/unreachable target, bounded headers and aborted response are contained', { timeout: 12000 }, async t => {
  const f = await fixture(t);
  f.proxy.setTarget(null);
  await rejected(f, `/${token}/`, {}, 502);
  const unused = http.createServer();
  const port = await listen(unused);
  await close(unused);
  f.proxy.setTarget({ origin: `http://127.0.0.1:${port}`, token });
  await rejected(f, `/${token}/`, {}, 502);
  f.proxy.setTarget({ origin: f.origin, token });
  const hung = await f.request(`/${token}/hang`);
  assert.equal(hung.status, 502);
  assert.match(hung.body, canvasDown);
  const s = await stream(f, 'abort');
  assert.equal(s.chunk, 'partial');
  await new Promise(resolve => s.res.once('close', resolve));
  assert.equal((await f.request()).status, 201);
});

test('stop closes active streams, releases listener and is idempotent', { timeout: 2000 }, async t => {
  const f = await fixture(t);
  const port = f.proxy.port;
  const s = await stream(f);
  const closed = new Promise(resolve => s.res.once('close', resolve));
  await f.proxy.stop();
  await closed;
  await f.proxy.stop();
  assert.equal(f.proxy.port, null);
  const probe = http.createServer();
  probe.listen(port, '127.0.0.1');
  await once(probe, 'listening');
  await close(probe);
});

test('guest targets share the listener without displacing the owner canvas', async t => {
  const upstream = http.createServer((req, res) => res.end(`upstream:${req.url}`));
  const upstreamPort = await listen(upstream);
  t.after(() => close(upstream));
  const origin = `http://127.0.0.1:${upstreamPort}`;
  const shortCode = 'ShGtAbCdEfGhIjKl';
  const guestCode = 'GuStAbCdEfGhIjKl';
  const proxy = createCanvasProxy({ host: '127.0.0.1', port: 0, publicOrigin });
  await proxy.start();
  t.after(() => proxy.stop());
  const url = path => `${origin}${path}`;
  proxy.setTarget({ origin, token, url: url(`/${token}/d/demo/?view=1`) }, shortCode);
  const registered = 'GvstAbCdEfGhIjKl';
  const entry = proxy.addGuest({
    canvasId: '11111111-1111-1111-1111-111111111111', instanceId: 'instance-bbbbbbbb',
    code: guestCode, origin, token: registered, url: url(`/${registered}/d/demo/?v=2`),
  });
  assert.equal(entry.token, registered);
  const request = (path, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxy.port, path, method: 'GET',
      headers: { host, ...headers } }, res => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: '' }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal((await request(`/${registered}/`)).status, 200);
  assert.equal((await request(`/${token}/`)).status, 200, 'owner canvas still forwards');
  assert.throws(() => proxy.addGuest({
    canvasId: '11111111-1111-1111-1111-111111111112', instanceId: 'instance-cccccccc',
    origin, token, url: url(`/${token}/`),
  }), /owned/, "a guest never takes the owner's token");
  assert.throws(() => proxy.addGuest({
    canvasId: '11111111-1111-1111-1111-111111111113', instanceId: 'instance-cccccccc',
    origin, token: registered, url: url(`/${registered}/`),
  }), /registered/, 'a duplicate guest token is refused');
  for (const bad of [null, { canvasId: 'x' }, { canvasId: 1, instanceId: 'i', origin, token: 't', url: 123 }]) {
    assert.throws(() => proxy.addGuest(bad), /Invalid/);
  }
  assert.equal(proxy.hasTarget(token), true);
  assert.equal(proxy.hasTarget(registered), true);
  assert.equal(proxy.hasTarget('unknownunknown'), false);

  assert.deepEqual(
    { status: (await request(`/s/${guestCode}`)).status, location: (await request(`/s/${guestCode}`)).headers.location },
    { status: 302, location: `${publicOrigin}/${registered}/d/demo/?v=2` },
    "the guest code resolves to the guest's own canvas",
  );
  assert.deepEqual(
    { status: (await request(`/s/${shortCode}`)).status, location: (await request(`/s/${shortCode}`)).headers.location },
    { status: 302, location: `${publicOrigin}/${token}/d/demo/?view=1` },
    "the owner's code keeps pointing at the owner's canvas",
  );
  assert.equal(proxy.removeGuest(registered), true);
  assert.equal(await request(`/${registered}/`).then(r => r.status), 404, 'the guest exits the registry');
  assert.equal((await request(`/s/${guestCode}`)).status, 404, 'a removed guest loses its code');
  assert.deepEqual(
    { status: (await request(`/s/${shortCode}`)).status, location: (await request(`/s/${shortCode}`)).headers.location },
    { status: 302, location: `${publicOrigin}/${token}/d/demo/?view=1` },
    "removing a guest never disturbs the owner's code",
  );
  assert.equal(proxy.removeGuest(registered), false, 'second removal is a no-op');
});

test('index refusals are counted by the failure bucket without throttling reads', async t => {
  const proxy = createCanvasProxy({ host: '127.0.0.1', port: 0, publicOrigin, failureLimit: 3 });
  await proxy.start();
  t.after(() => proxy.stop());
  const request = method => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxy.port, path: '/', method, headers: { host } }, res => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });

  const statuses = [];
  for (let attempt = 0; attempt < 5; attempt += 1) statuses.push((await request('POST')).status);
  assert.deepEqual(statuses, [404, 404, 404, 429, 429],
    'a refused index request counts like any other capability failure');
  assert.equal((await request('GET')).status, 200,
    'a legitimate read is never throttled by refusals around it');
});

test('an ampersand in a design slug is escaped instead of reaching the markup raw', async t => {
  const f = await fixture(t);
  // `&` is one of the few metacharacters a URL preserves verbatim in a path, so it
  // is the one that can actually reach the renderer from here.
  f.proxy.setTarget({ origin: f.origin, token, url: `${f.origin}/${token}/d/a&b&c/?v=1` }, 'AbCdEfGhIjKlMnOp');
  const index = await f.request('/', {});
  assert.equal(index.status, 200);
  assert.match(index.body, /<span class="name">a&amp;b&amp;c<\/span>/, 'the slug is escaped at render');
  assert.doesNotMatch(index.body, /a&b&c/, 'no raw ampersand sequence survives into the page');
  assert.match(index.body, /<span class="age">\d+s<\/span>/, 'the age column is still rendered');
});
