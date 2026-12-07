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
  assert.equal(payload.shortUrl, `${publicOrigin}/s/${shortCode}`);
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
  assert.equal(answer.shortUrl, `${publicOrigin}/s/${shortCode}`);
  assert.equal(await unregisterCanvas(record, answer.canvasId, instanceId), true);

  await assert.rejects(registerCanvas({ controlPort: 1, secret: 't'.repeat(43) }, canvasUrl, instanceId));
  const garbage = createControlPlane({ secret, instanceId, publicOrigin, shortCode, admit() {}, release() {}, taken: () => false });
  await garbage.start();
  const brokenServer = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"unexpected":true}'); });
  brokenServer.listen(0, '127.0.0.1');
  await once(brokenServer, 'listening');
  await assert.rejects(registerCanvas({ controlPort: brokenServer.address().port, secret: 't'.repeat(43) }, canvasUrl, instanceId));
  await garbage.stop();
  await new Promise(resolve => { brokenServer.close(resolve); brokenServer.closeAllConnections(); });
});

test('a registered guest is served by the proxy while the owner canvas keeps its slot', async t => {
  const upstream = http.createServer((req, res) => res.end(`upstream:${req.url}`));
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const origin = `http://127.0.0.1:${upstream.address().port}`;
  const proxy = createCanvasProxy({ host: '127.0.0.1', port: 0, publicOrigin, shortCode });
  await proxy.start();
  t.after(async () => { await proxy.stop(); await new Promise(r => { upstream.close(r); upstream.closeAllConnections(); }); });
  proxy.setTarget({ origin, token: canvasToken, url: `${origin}/abcdefghijklmnop/d/demo/?view=1` });

  const p = createControlPlane({
    secret, instanceId, publicOrigin, shortCode,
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

  const shorts = await lan(`/s/${shortCode}`);
  assert.deepEqual(
    { status: shorts.status, location: shorts.headers.location },
    { status: 302, location: `${publicOrigin}/${guestToken}/d/demo/?v=2` },
    'the single short code follows the most recent registration',
  );

  const { canvasId } = JSON.parse(register.text);
  const detach = await controlRequest(p.port, '/unregister', {
    auth: secret, method: 'POST', body: JSON.stringify({ canvasId, instanceId: otherInstance }),
  });
  assert.equal(detach.status, 200);
  assert.equal((await lan(`/${guestToken}/`)).status, 404, 'the detached canvas is no longer forwarded to');
  assert.deepEqual(
    { status: (await lan(`/s/${shortCode}`)).status, location: (await lan(`/s/${shortCode}`)).headers.location },
    { status: 302, location: `${publicOrigin}/abcdefghijklmnop/d/demo/?view=1` },
    'the short code falls back to the remaining newest canvas',
  );
  assert.equal((await lan(`/${canvasToken}/`)).status, 200);
});
