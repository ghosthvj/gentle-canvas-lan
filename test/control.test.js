import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { registerCanvas, unregisterCanvas, createControlPlane } from '../src/control.js';
import { createCanvasProxy } from '../src/proxy.js';

const secret = 's'.repeat(43);
const instanceId = 'instance-aaaaaaaa';
const otherInstance = 'instance-bbbbbbbb';
const publicOrigin = 'http://canvas.test:34316';
const shortCode = 'AbCdEfGhIjKlMnOp';
const canvasUrl = 'http://127.0.0.1:40123/abcdefghijklmnop/d/demo/?view=1';
const canvasToken = 'abcdefghijklmnop';

const controlRequest = (port, path, { method = 'GET', auth, body, host } = {}) =>
  new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path, method,
      headers: {
        ...(host !== undefined ? { host } : { host: `127.0.0.1:${port}` }),
        ...(auth !== undefined ? { authorization: `Bearer ${auth}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
    }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    if (body !== undefined) req.end(body); else req.end();
  });

async function plane(t, options = {}) {
  const admissions = [];
  const releases = [];
  const p = createControlPlane({
    secret, instanceId, publicOrigin, shortCode,
    admit: entry => admissions.push(entry),
    release: entry => releases.push(entry.token),
    taken: () => false,
    ...options,
  });
  await p.start();
  t.after(() => p.stop());
  return { p, admissions, releases };
}

test('the control plane answers only on a loopback address with the bearer secret', async t => {
  const { p } = await plane(t);
  assert.equal(p.address, '127.0.0.1', 'the control listener is loopback-only by construction');
  assert.equal(Number.isInteger(p.port) && p.port > 0, true);

  const refused = await controlRequest(p.port, '/health');
  const wrong = await controlRequest(p.port, '/health', { auth: 'x'.repeat(43) });
  for (const answer of [refused, wrong]) {
    assert.equal(answer.status, 403);
    assert.equal(answer.text, 'Forbidden\n', 'a plain rejection names nothing');
    assert.doesNotMatch(answer.text, /Bearer|health|instance/i);
  }
  const allowed = await controlRequest(p.port, '/health', { auth: secret });
  assert.equal(allowed.status, 200);
  assert.deepEqual(JSON.parse(allowed.text), { instanceId });
});

test('misdirected hosts and unknown routes are rejected before any data is handled', async t => {
  const { p } = await plane(t);
  const redirected = await controlRequest(p.port, '/health', { auth: secret, host: 'canvas.test:34316' });
  assert.equal(redirected.status, 421);
  assert.equal(redirected.text, 'Misdirected Request\n');
  for (const path of ['/', '/register', '/register/other/renew', '/unregister']) {
    const answer = await controlRequest(p.port, path, { auth: secret, method: 'GET' });
    assert.equal(answer.status, 404, `GET ${path} is not a control route`);
    assert.equal(answer.text, 'Not Found\n');
  }
  const wrongMethod = await controlRequest(p.port, '/register', { auth: secret });
  assert.equal(wrongMethod.status, 404);
});

test('registration validates loopback targets and never echoes them back', async t => {
  const { p, admissions } = await plane(t);
  const answer = await controlRequest(p.port, '/register', {
    auth: secret, method: 'POST', body: JSON.stringify({ url: canvasUrl, instanceId }),
  });
  assert.equal(answer.status, 200);
  const payload = JSON.parse(answer.text);
  assert.match(payload.canvasId, /^[0-9a-f-]{36}$/);
  assert.equal(payload.token, canvasToken);
  assert.equal(payload.lanUrl, `${publicOrigin}/abcdefghijklmnop/d/demo/?view=1`);
  assert.match(payload.shortUrl, new RegExp(`^${publicOrigin}/s/[0-9a-f]{16}$`));
  assert.doesNotMatch(answer.text, /127\.0\.0\.1:40123/, 'the local origin never echoes');
  assert.equal(admissions.length, 1);
  assert.equal(admissions[0].instanceId, instanceId);
  assert.equal(admissions[0].url, canvasUrl);

  const invalid = await controlRequest(p.port, '/register', {
    auth: secret, method: 'POST', body: JSON.stringify({ url: 'http://evil.test/abcdefghijklmnop/', instanceId }),
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.text, 'Bad Request\n', 'the rejected target is never echoed');

  for (const body of [
    JSON.stringify({ url: canvasUrl, instanceId: 'short' }),
    JSON.stringify({ url: canvasUrl }),
    JSON.stringify({ instanceId }),
    'not json',
    JSON.stringify([canvasUrl, instanceId]),
  ]) {
    const rejection = await controlRequest(p.port, '/register', { auth: secret, method: 'POST', body });
    assert.equal(rejection.status, 400, JSON.stringify(body.slice(0, 40)));
  }
});

test('a target held by another instance is refused and a same-instance canvas rotates', async t => {
  const { p, admissions, releases } = await plane(t);
  const first = await controlRequest(p.port, '/register', {
    auth: secret, method: 'POST', body: JSON.stringify({ url: canvasUrl, instanceId }),
  });
  assert.equal(first.status, 200);
  const conflict = await controlRequest(p.port, '/register', {
    auth: secret, method: 'POST', body: JSON.stringify({ url: canvasUrl, instanceId: otherInstance }),
  });
  assert.equal(conflict.status, 409, 'the same target from a different instance is refused');
  assert.equal(conflict.text, 'Conflict\n');
  const sameToken = await controlRequest(p.port, '/register', {
    auth: secret, method: 'POST',
    body: JSON.stringify({ url: `http://127.0.0.1:40123/${canvasToken}/x`, instanceId: otherInstance }),
  });
  assert.equal(sameToken.status, 409, 'the same upstream token from a different instance is refused');

  const displaced = `http://127.0.0.1:40123/${'z'.repeat(16)}/d/demo/`;
  const rotate = await controlRequest(p.port, '/register', {
    auth: secret, method: 'POST', body: JSON.stringify({ url: displaced, instanceId }),
  });
  assert.equal(rotate.status, 200, 'the same instance re-registers instead of conflicting');
  assert.equal(admissions.length, 2);
  assert.deepEqual(releases, [canvasToken], 'the previous canvas of this instance is released');
  // A rotated-away token is genuinely free again, so another instance may claim it.
  const freed = await controlRequest(p.port, '/register', {
    auth: secret, method: 'POST', body: JSON.stringify({ url: canvasUrl, instanceId: otherInstance }),
  });
  assert.equal(freed.status, 200);
  const displacedAgain = await controlRequest(p.port, '/register', {
    auth: secret, method: 'POST', body: JSON.stringify({ url: displaced, instanceId: 'instance-cccccccc' }),
  });
  assert.equal(displacedAgain.status, 409, 'the same target cannot be registered by two instances');
});

test('the registry size is capped', async t => {
  const { p } = await plane(t, { maxRegistrations: 2 });
  for (const [index, instance] of [instanceId, otherInstance].entries()) {
    const url = `http://127.0.0.1:40123/${'x'.repeat(15)}${'ab'[index]}/d/demo/${index}`;
    const answer = await controlRequest(p.port, '/register', {
      auth: secret, method: 'POST', body: JSON.stringify({ url, instanceId: instance }),
    });
    assert.equal(answer.status, 200);
  }
  const third = await controlRequest(p.port, '/register', {
    auth: secret, method: 'POST',
    body: JSON.stringify({ url: `http://127.0.0.1:40123/${'y'.repeat(16)}/`, instanceId: 'instance-cccccccc' }),
  });
  assert.equal(third.status, 429);
  assert.equal(third.text, 'Too Many Requests\n');
});

test('a token the owner already serves is never displaced by a registration', async t => {
  const { p } = await plane(t, { taken: () => true });
  const answer = await controlRequest(p.port, '/register', {
    auth: secret, method: 'POST', body: JSON.stringify({ url: canvasUrl, instanceId }),
  });
  assert.equal(answer.status, 409);
  assert.equal(answer.text, 'Conflict\n');
});

test('unregister removes a registration only for its owning instance', async t => {
  const { p, admissions, releases } = await plane(t, { taken: () => false });
  const registered = await controlRequest(p.port, '/register', {
    auth: secret, method: 'POST', body: JSON.stringify({ url: canvasUrl, instanceId }),
  });
  const { canvasId } = JSON.parse(registered.text);
  assert.deepEqual(releases, []);

  for (const body of [JSON.stringify({ canvasId, instanceId: otherInstance }), JSON.stringify({ instanceId }),
    JSON.stringify({ canvasId: '0'.repeat(36) }), 'broken']) {
    const attempt = await controlRequest(p.port, '/unregister', { auth: secret, method: 'POST', body });
    assert.deepEqual(releases, [], `nothing is released for ${JSON.stringify(body)}`);
    if (attempt.status !== 200) assert.equal(attempt.status, 400);
  }
  const removed = await controlRequest(p.port, '/unregister', {
    auth: secret, method: 'POST', body: JSON.stringify({ canvasId, instanceId }),
  });
  assert.equal(removed.status, 200);
  assert.deepEqual(releases, [canvasToken], 'the owning instance detaches its own canvas');

  const again = await controlRequest(p.port, '/unregister', {
    auth: secret, method: 'POST', body: JSON.stringify({ canvasId, instanceId }),
  });
  assert.equal(again.status, 200, 'unregister is idempotent');
  assert.deepEqual(releases, [canvasToken]);
  assert.equal(admissions.length, 1);
});

test('request bodies beyond the cap and wrong hosts are rejected without handling', async t => {
  const { p } = await plane(t);
  const declared = await controlRequest(p.port, '/register', {
    auth: secret, method: 'POST', body: JSON.stringify({ url: canvasUrl, instanceId, pad: 'x'.repeat(9000) }),
  });
  assert.equal(declared.status, 413);
  const streamed = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: p.port, path: '/register', method: 'POST',
      headers: { host: `127.0.0.1:${p.port}`, authorization: `Bearer ${secret}` },
    }, res => { res.resume(); resolve({ status: res.statusCode }); });
    req.on('error', reject);
    const payload = JSON.stringify({ url: canvasUrl, instanceId, pad: 'x'.repeat(20000) });
    req.write(payload.slice(0, 1));
    req.end(payload.slice(1));
  });
  assert.equal(streamed.status, 413, 'an undeclared oversize body is cut while streaming');
});

test('a request that dies mid-body settles its handler instead of pending forever', async t => {
  const { p, admissions } = await plane(t, { requestTimeoutMs: 150 });
  const body = JSON.stringify({ url: canvasUrl, instanceId });
  // A request whose declared length is never completed is destroyed by the
  // request timeout: no 'end' is ever emitted. The handler must exit, and a body
  // that never arrived in full must never be admitted.
  await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: p.port, path: '/register', method: 'POST',
      headers: {
        host: `127.0.0.1:${p.port}`, authorization: `Bearer ${secret}`,
        'content-type': 'application/json', 'content-length': String(body.length + 1),
      },
    }, res => { res.resume(); res.on('end', resolve); });
    req.on('error', resolve); // the destroyed connection is the expected outcome
    req.write(body);
    // The declared length is never completed, so only the timeout ends it.
  });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(admissions.length, 0, 'a truncated body never registers a canvas');
  assert.equal(p.entries().length, 0);
  const health = await controlRequest(p.port, '/health', { auth: secret });
  assert.equal(health.status, 200, 'the plane keeps serving after a dead request');

  // A client that aborts mid-body (connection reset after its bytes were
  // flushed) must never mutate the registry, and must not strand its handler
  // either: the same terminal paths settle it.
  await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: p.port, path: '/register', method: 'POST',
      headers: {
        host: `127.0.0.1:${p.port}`, authorization: `Bearer ${secret}`,
        'content-type': 'application/json', 'content-length': String(body.length + 1),
      },
    });
    req.on('error', resolve);
    req.write(body, () => req.destroy());
  });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(admissions.length, 0, 'a reset client never registers a canvas');
  assert.equal(p.entries().length, 0);
  assert.equal((await controlRequest(p.port, '/health', { auth: secret })).status, 200);
});

test('secret guesses are rate-limited while real traffic is not', async t => {
  const { p } = await plane(t, { failureLimit: 2 });
  assert.equal((await controlRequest(p.port, '/health', { auth: 'guess' })).status, 403);
  assert.equal((await controlRequest(p.port, '/health', { auth: 'guess' })).status, 403);
  assert.equal((await controlRequest(p.port, '/health', { auth: 'guess' })).status, 429, 'the third guess is throttled');
  assert.equal((await controlRequest(p.port, '/health', { auth: secret })).status, 200, 'legitimate requests are never throttled');
});

test('registerCanvas and unregisterCanvas only accept a well-formed answer', async t => {
  const { p } = await plane(t);
  const record = { controlPort: p.port, secret };
  const answer = await registerCanvas(record, canvasUrl, instanceId);
  assert.match(answer.canvasId, /^[0-9a-f-]{36}$/);
  assert.equal(answer.token, canvasToken);
  assert.equal(answer.lanUrl, `${publicOrigin}/abcdefghijklmnop/d/demo/?view=1`);
  assert.match(answer.shortUrl, new RegExp(`^${publicOrigin}/s/[0-9a-f]{16}$`));
  assert.equal(await unregisterCanvas(record, answer.canvasId, instanceId), true);

  await assert.rejects(registerCanvas({ controlPort: 1, secret: 't'.repeat(43) }, canvasUrl, instanceId));
  const brokenServer = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"unexpected":true}'); });
  brokenServer.listen(0, '127.0.0.1');
  await once(brokenServer, 'listening');
  await assert.rejects(registerCanvas({ controlPort: brokenServer.address().port, secret: 't'.repeat(43) }, canvasUrl, instanceId));
  await new Promise(resolve => { brokenServer.close(resolve); brokenServer.closeAllConnections(); });
});

test('a registered guest is served by the proxy while the owner canvas keeps its slot', async t => {
  const upstream = http.createServer((req, res) => res.end(`upstream:${req.url}`));
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const origin = `http://127.0.0.1:${upstream.address().port}`;
  const ownCode = 'AbCdEfGhIjKlMnOp';
  const proxy = createCanvasProxy({ host: '127.0.0.1', port: 0, publicOrigin });
  await proxy.start();
  t.after(async () => { await proxy.stop(); await new Promise(r => { upstream.close(r); upstream.closeAllConnections(); }); });
  proxy.setTarget({ origin, token: canvasToken, url: `${origin}/abcdefghijklmnop/d/demo/?view=1` }, ownCode);

  const p = createControlPlane({
    secret, instanceId, publicOrigin,
    admit: entry => proxy.addGuest(entry),
    release: entry => proxy.removeGuest(entry.token),
    taken: token => proxy.hasTarget(token),
  });
  await p.start();
  t.after(() => p.stop());
  const guestToken = 'GvstAbCdEfGhIjKl';
  const register = await controlRequest(p.port, '/register', {
    auth: secret, method: 'POST',
    body: JSON.stringify({ url: `${origin}/${guestToken}/d/demo/?v=2`, instanceId: otherInstance }),
  });
  assert.equal(register.status, 200);
  const lan = async path => controlRequest(proxy.port, path, { host: 'canvas.test:34316' });

  const guestPage = await lan(`/${guestToken}/d/demo/?v=2`);
  assert.equal(guestPage.status, 200);
  assert.match(guestPage.text, /\/d\/demo\/\?v=2/, 'the guest canvas forwards');
  const ownerPage = await lan(`/${canvasToken}/`);
  assert.equal(ownerPage.status, 200, "the owner's own canvas is never displaced");

  const shorts = await lan(`/s/${JSON.parse(register.text).shortUrl.split('/s/')[1]}`);
  assert.deepEqual(
    { status: shorts.status, location: shorts.headers.location },
    { status: 302, location: `${publicOrigin}/${guestToken}/d/demo/?v=2` },
    'the code minted for that registration resolves to it',
  );

  const { canvasId } = JSON.parse(register.text);
  const detach = await controlRequest(p.port, '/unregister', {
    auth: secret, method: 'POST', body: JSON.stringify({ canvasId, instanceId: otherInstance }),
  });
  assert.equal(detach.status, 200);
  assert.equal((await lan(`/${guestToken}/`)).status, 404, 'the detached canvas is no longer forwarded to');
  assert.equal((await lan(`/s/${JSON.parse(register.text).shortUrl.split('/s/')[1]}`)).status, 404,
    'a detached registration loses its code');
  assert.equal((await lan(`/${canvasToken}/`)).status, 200);
});

test('an endpoint whose owner has no canvas still explains itself to a browser', async t => {
  const upstream = http.createServer((_req, res) => res.end('upstream-body'));
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const origin = `http://127.0.0.1:${upstream.address().port}`;
  t.after(async () => { await upstream.close(); upstream.closeAllConnections(); });
  const proxy = createCanvasProxy({ host: '127.0.0.1', port: 0, publicOrigin });
  await proxy.start();
  t.after(() => proxy.stop());
  const guestToken = 'GvstAbCdEfGhIjKl';
  const guestCode = 'GuStAbCdEfGhIjKl';
  proxy.addGuest({ canvasId: '11111111-1111-1111-1111-111111111111', instanceId: otherInstance,
    code: guestCode, origin, token: guestToken, url: `${origin}/${guestToken}/?v=2` });
  const lan = async path => controlRequest(proxy.port, path, { host: 'canvas.test:34316' });

  // With no owner canvas an unaddressed request still gets the explained
  // page, never a bare 404: the decision reads the owner's own slot only,
  // whatever guests are attached.
  const unknown = await lan('/unknownunknown123456/');
  assert.equal(unknown.status, 502);
  assert.match(unknown.headers['content-type'], /text\/html/);
  assert.match(unknown.text, /not running/);
  const wrongCode = await lan('/s/wrongwrongwrongwro');
  assert.equal(wrongCode.status, 502,
    'an unknown short code with no owner canvas falls back to the explained page');

  // A registered guest keeps its documented redirect and forwards normally.
  const shorts = await lan(`/s/${guestCode}`);
  assert.equal(shorts.status, 302);
  assert.equal(shorts.headers.location, `${publicOrigin}/${guestToken}/?v=2`);
  assert.equal((await lan(`/${guestToken}/?v=2`)).status, 200);

  // Once the owner owns a canvas, the same requests answer as documented.
  const ownCode = 'AbCdEfGhIjKlMnOp';
  proxy.setTarget({ origin, token: canvasToken, url: `${origin}/${canvasToken}/d/demo/?view=1` }, ownCode);
  const hosted = await lan(`/s/${ownCode}`);
  assert.equal(hosted.status, 302);
  assert.equal(hosted.headers.location, `${publicOrigin}/abcdefghijklmnop/d/demo/?view=1`,
    "the owner's code points at the owner's canvas");
  assert.equal((await lan(`/s/${guestCode}`)).headers.location, `${publicOrigin}/${guestToken}/?v=2`,
    'a guest keeps its own code alongside the owner');
  assert.equal((await lan('/unknownunknown123456/')).status, 404);
  assert.equal((await lan(`/${canvasToken}/d/demo/?view=1`)).status, 200,
    "the owner's own canvas forwards through its own slot");
});

test('authentication rejects before any body parsing or registry mutation', async t => {
  const { p, admissions } = await plane(t);
  const oversized = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: p.port, path: '/register', method: 'POST',
      headers: { host: `127.0.0.1:${p.port}`, 'content-type': 'application/json' },
    }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end('x'.repeat(32768));
  });
  assert.equal(oversized.status, 403, 'an unauthenticated body is refused as a secret failure, not parsed');
  assert.equal(oversized.text, 'Forbidden\n');
  assert.equal(oversized.text.length < 40, true, 'the unauthenticated route never exists');
  assert.equal(admissions.length, 0, 'nothing is admitted without the secret');
  assert.equal(p.entries().length, 0, 'the registry stays empty');

  const root = await controlRequest(p.port, '/');
  assert.equal(root.status, 403, 'there is no unauthenticated page, / included');
  const rootAuthed = await controlRequest(p.port, '/', { auth: secret });
  assert.equal(rootAuthed.status, 404, 'an authenticated caller learns the route does not exist');
  assert.equal((await controlRequest(p.port, '/health')).status, 403);
});

test('a registration answer is minted by the owner, never copied from the caller', async t => {
  const { p, admissions } = await plane(t);
  const answer = await controlRequest(p.port, '/register', {
    auth: secret, method: 'POST',
    body: JSON.stringify({
      url: canvasUrl, instanceId,
      shortCode: 'ForgedCode12345',
      token: 'forgedforgedforg1',
      canvasId: '22222222-2222-2222-2222-222222222222',
      lanUrl: `${publicOrigin}/forged/forged/`,
      instanceField: 'ignored',
    }),
  });
  assert.equal(answer.status, 200);
  const payload = JSON.parse(answer.text);
  assert.match(payload.canvasId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.notEqual(payload.canvasId, '22222222-2222-2222-2222-222222222222',
    'the canvas id is server-minted');
  assert.equal(payload.token, canvasToken, 'the token is derived from the validated URL');
  assert.equal(payload.lanUrl, `${publicOrigin}/abcdefghijklmnop/d/demo/?view=1`,
    'the LAN URL is built from the registered path');
  assert.match(payload.shortUrl, new RegExp(`^${publicOrigin}/s/[0-9a-f]{16}$`),
    'the caller never supplies the short code');
  assert.notEqual(payload.shortUrl.split('/s/')[1], 'ForgedCode12345', 'a forged code is never adopted');
  assert.equal(admissions.length, 1);
  assert.equal(admissions[0].token, canvasToken);
  assert.equal(admissions[0].canvasId, payload.canvasId, 'the admitted entry is the minted one');
});

test('a registration is a lease: it expires without renewal and renewal extends it', async t => {
  const { p, releases } = await plane(t, { leaseTtlMs: 120 });
  const first = await controlRequest(p.port, '/register', {
    auth: secret, method: 'POST', body: JSON.stringify({ url: canvasUrl, instanceId }),
  });
  assert.equal(first.status, 200);
  const { canvasId } = JSON.parse(first.text);
  assert.equal(p.entries().length, 1, 'a fresh registration is live');

  // Renewal keeps it: wait past the TTL with a renewal in the middle.
  await new Promise(resolve => setTimeout(resolve, 70));
  const renewed = await controlRequest(p.port, '/renew', {
    auth: secret, method: 'POST', body: JSON.stringify({ canvasId, instanceId }),
  });
  assert.equal(renewed.status, 200);
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.equal(p.entries().length, 1, 'a renewed lease survives past the original expiry');

  // Without renewal it lapses and the owner releases the canvas.
  await new Promise(resolve => setTimeout(resolve, 220));
  assert.equal(p.entries().length, 0, 'an unrenewed lease is reaped');
  assert.deepEqual(releases, [canvasToken], 'the reaped entry leaves the data plane');
});

test('renewal is refused for a canvas the book does not know', async t => {
  const { p } = await plane(t);
  const unknown = await controlRequest(p.port, '/renew', {
    auth: secret, method: 'POST',
    body: JSON.stringify({ canvasId: '99999999-9999-9999-9999-999999999999', instanceId }),
  });
  assert.equal(unknown.status, 404);
  const foreign = await controlRequest(p.port, '/renew', {
    auth: secret, method: 'POST', body: JSON.stringify({ canvasId: 42, instanceId }),
  });
  assert.equal(foreign.status, 404, 'a malformed canvas id never renews anything');
  const unauthenticated = await controlRequest(p.port, '/renew', {
    method: 'POST', body: JSON.stringify({ canvasId: 42, instanceId }),
  });
  assert.equal(unauthenticated.status, 403, 'the secret still gates renewal');
});

test('an expired lease is revoked at its deadline and cannot be renewed back', async t => {
  const { p, releases } = await plane(t, { leaseTtlMs: 80 });
  const registered = await controlRequest(p.port, '/register', {
    auth: secret, method: 'POST', body: JSON.stringify({ url: canvasUrl, instanceId }),
  });
  const { canvasId } = JSON.parse(registered.text);
  assert.equal(p.entries().length, 1);

  // No sweep window: the deadline itself revokes.
  await new Promise(resolve => setTimeout(resolve, 130));
  assert.equal(p.entries().length, 0, 'expiry revokes without waiting for a sweep');
  assert.deepEqual(releases, [canvasToken]);

  const late = await controlRequest(p.port, '/renew', {
    auth: secret, method: 'POST', body: JSON.stringify({ canvasId, instanceId }),
  });
  assert.equal(late.status, 404, 'a revoked registration is never resurrected');
  assert.equal(p.entries().length, 0);
});

test('registerCanvas refuses a forged or cross-origin answer', async t => {
  const forged = [
    ['another origin', { lanUrl: 'http://evil.test/abcdefghijklmnop/d/demo/?view=1', shortUrl: `${publicOrigin}/s/0123456789abcdef` }],
    ['a foreign token path', { lanUrl: `${publicOrigin}/other/abcdefghijklmnop/?view=1`, shortUrl: `${publicOrigin}/s/0123456789abcdef` }],
    ['a non-code short path', { lanUrl: `${publicOrigin}/abcdefghijklmnop/d/demo/?view=1`, shortUrl: `${publicOrigin}/short/0123456789abcdef` }],
    ['embedded credentials', { lanUrl: 'http://user:pw@127.0.0.1:34316/abcdefghijklmnop/d/demo/', shortUrl: `${publicOrigin}/s/0123456789abcdef` }],
    ['a fragment', { lanUrl: `${publicOrigin}/abcdefghijklmnop/d/demo/#x`, shortUrl: `${publicOrigin}/s/0123456789abcdef` }],
  ];
  for (const [label, body] of forged) {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        canvasId: '11111111-1111-1111-1111-111111111111', token: canvasToken, ...body,
      }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await assert.rejects(
      registerCanvas({ controlPort: server.address().port, secret }, canvasUrl, instanceId),
      /Control registration was malformed/,
      `${label} must never become a link`,
    );
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  }
});

test('a short code belongs to the canvas token, not to the registration moment', async t => {
  const { p } = await plane(t);
  const register = url => controlRequest(p.port, '/register', {
    auth: secret, method: 'POST', body: JSON.stringify({ url, instanceId }),
  });
  const first = JSON.parse((await register(canvasUrl)).text);
  const again = JSON.parse((await register(canvasUrl)).text);
  assert.equal(again.shortUrl, first.shortUrl,
    're-registering the same canvas keeps the link already shared');
  assert.notEqual(again.canvasId, first.canvasId, 'the registration itself is new');

  const other = JSON.parse((await register('http://127.0.0.1:40124/z'.concat('z'.repeat(31), '/?view=2'))).text);
  assert.notEqual(other.shortUrl, first.shortUrl, 'two canvases never share a link');
  assert.match(other.shortUrl, /^http.*\/s\/[0-9a-f]{16}$/);
});
