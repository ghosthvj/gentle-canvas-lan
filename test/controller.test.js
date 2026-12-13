import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createController } from '../src/controller.js';
import { probeOwner, readDiscovery, writeDiscovery } from '../src/discovery.js';

const token = 'abcdefghijklmnop';
const url = `http://127.0.0.1:40123/${token}/d/demo/?view=1`;
const config = { host: '127.0.0.1', port: 0, publicOrigin: 'http://canvas.test:34316' };

async function scratch(t, label) {
  const dir = await mkdtemp(join(tmpdir(), `canvas-lan-${label}-`));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, path: join(dir, 'lan-proxy.json') };
}

function fake(start = async () => {}) {
  const calls = { starts: 0, stops: 0, targets: [] };
  return { calls, createProxy: () => ({
    port: 34316,
    setTarget: target => calls.targets.push(target),
    start: async () => { calls.starts++; await start(); },
    stop: async () => { calls.stops++; },
  }) };
}

test('register starts lazily; rotates target and preserves selected path on fixed listener', async t => {
  const { path } = await scratch(t, 'rotate');
  const f = fake();
  const c = createController({ config, createProxy: f.createProxy, discoveryPath: path });
  assert.equal(c.status().running, false);
  assert.equal(f.calls.starts, 0);
  const first = await c.openCanvas(url);
  assert.match(first.shortUrl, /\/s\/[0-9a-f]{16}$/);
  assert.equal(first.lanUrl, `http://canvas.test:34316/${token}/d/demo/?view=1`);
  const other = `http://127.0.0.1:40124/${'z'.repeat(32)}/`;
  const next = await c.openCanvas(other);
  assert.equal(next.port, first.port);
  assert.match(next.shortUrl, /\/s\/[0-9a-f]{16}$/);
  assert.notEqual(next.shortUrl, first.shortUrl, 'a new registration mints its own code');
  assert.equal(f.calls.starts, 1);
  assert.equal(f.calls.targets.at(-1).origin, 'http://127.0.0.1:40124');
  const before = c.status();
  await assert.rejects(c.openCanvas('http://evil.test/token/'), TypeError);
  assert.deepEqual(c.status(), before);
  c.clearCanvas();
  assert.equal(c.status().lanUrl, null);
  assert.equal(f.calls.targets.at(-1), null);
  await c.shutdown();
});

test('checkCanvas keeps a live registration and clears a dead one', async t => {
  const { path } = await scratch(t, 'probe');
  const f = fake();
  const probed = [];
  const c = createController({
    config,
    createProxy: f.createProxy,
    probeCanvas: async url => { probed.push(url); return probed.length === 1; },
    discoveryPath: path,
  });
  assert.equal(await c.checkCanvas(), false, 'nothing registered to probe');
  assert.deepEqual(probed, []);
  await c.openCanvas(url);
  assert.equal(await c.checkCanvas(), true);
  assert.equal(c.status().lanUrl, `http://canvas.test:34316/${token}/d/demo/?view=1`);
  assert.equal(await c.checkCanvas(), false);
  assert.equal(c.status().localUrl, null);
  assert.equal(c.status().lanUrl, null);
  assert.equal(f.calls.targets.at(-1), null, 'the proxy stops forwarding to the dead canvas');
  assert.equal(probed.length, 2);
  assert.match(probed[0], /^http:\/\/127\.0\.0\.1:40123\//);
  await c.shutdown();
});

test('explicit stop disables automatic start until explicit start; shutdown is terminal', async t => {
  const { path } = await scratch(t, 'stop');
  const f = fake();
  const c = createController({ config, createProxy: f.createProxy, discoveryPath: path });
  await c.openCanvas(url);
  await c.stop();
  await c.stop();
  assert.equal((await c.openCanvas(url)).running, false);
  assert.equal(f.calls.starts, 1);
  assert.equal((await c.start()).running, true);
  await c.shutdown();
  await c.shutdown();
  assert.equal((await c.start()).running, false);
  assert.equal((await c.openCanvas(url)).running, false);
  assert.equal(c.status().localUrl, null);
});

test('concurrent starts share one listener and stop cancels a pending start', async t => {
  const { path } = await scratch(t, 'race');
  let release;
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const f = fake(async () => { entered(); await gate; });
  // The control-plane gate below is disarmed until the second phase arms it,
  // so ordinary starts never wait on it.
  let armed = false;
  let releaseControl;
  let controlEntered;
  const controlGate = new Promise(resolve => { releaseControl = resolve; });
  const controlStarted = new Promise(resolve => { controlEntered = resolve; });
  let controlStops = 0;
  const c = createController({
    config, createProxy: f.createProxy, discoveryPath: path,
    createControl: () => ({
      port: 45678,
      start: async () => { if (armed) { controlEntered(); await controlGate; } },
      stop: async () => { controlStops++; },
    }),
  });
  const a = c.start();
  const b = c.start();
  await started;
  const stop = c.stop();
  release();
  await Promise.all([a, b, stop]);
  assert.equal(c.status().running, false);
  assert.equal(f.calls.starts, 1);
  assert.equal(f.calls.stops, 1);
  assert.equal((await c.start()).running, true);
  await c.stop();

  // The same cancellation must hold when the pause sits inside the owner's
  // control-plane startup rather than the proxy bind: a stop that lands while
  // ownership is being set up must never let the start resolve as an owner.
  armed = true;
  const cancelled = c.start();
  await controlStarted;
  const stopping = c.stop();
  releaseControl();
  const answer = await cancelled;
  await stopping;
  assert.equal(answer.running, false, 'ownership is never committed for a stale ticket');
  assert.equal(answer.role, null);
  assert.equal(c.status().running, false);
  assert.equal(f.calls.stops, 3, 'the proxy bound by the cancelled start is released');
  assert.equal(controlStops, 2, 'the control listener it opened is closed too');
  assert.equal(await readDiscovery(path), null, 'no record outlives the cancelled start');
  await c.shutdown();
});

test('a record-removal failure never strands the proxy listener past the stop', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'canvas-lan-strand-'));
  t.after(async () => {
    await chmod(dir, 0o700).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  const path = join(dir, 'lan-proxy.json');
  const f = fake();
  const c = createController({ config, createProxy: f.createProxy, discoveryPath: path });
  const started = await c.start();
  assert.equal(started.role, 'owner');
  const record = await readDiscovery(path);
  assert.notEqual(record, null);
  // Permissions revoked under the live session: the record stays readable
  // (so it is verifiably ours) but can no longer be removed. The removal is
  // best-effort, yet it must never cost the release of the listeners.
  await chmod(dir, 0o500);
  const stopped = await c.stop();
  assert.equal(stopped.running, false, 'a best-effort removal failure never fails the stop');
  assert.equal(f.calls.stops, 1, 'the proxy listener is released regardless');
  assert.equal(await probeOwner(record), false, 'the control listener is closed too');
  assert.equal(c.status().running, false);
  assert.equal(c.status().role, null);
});

test('a listener-stop failure surfaces after every release step still ran', async t => {
  const { path } = await scratch(t, 'surface');
  const f = fake();
  let controlStops = 0;
  const c = createController({
    config, createProxy: f.createProxy, discoveryPath: path,
    createControl: () => ({
      port: 45678,
      start: async () => {},
      stop: async () => { controlStops++; throw new Error('control plane refused to close'); },
    }),
  });
  await c.start();
  await assert.rejects(c.stop(), /control plane refused to close/);
  assert.equal(controlStops, 1);
  assert.equal(f.calls.stops, 1, 'the proxy release runs even when the control stop failed');
  assert.equal(await readDiscovery(path), null, 'record removal still ran');
  assert.equal(c.status().running, false);
});

test('real occupied port fails without stealing it; later explicit start can recover', async t => {
  const { path } = await scratch(t, 'recover');
  const occupied = http.createServer();
  occupied.listen(0, '127.0.0.1');
  await once(occupied, 'listening');
  const port = occupied.address().port;
  const c = createController({ config: { ...config, port }, discoveryPath: path });
  t.after(async () => { await c.shutdown(); if (occupied.listening) await new Promise(r => occupied.close(r)); });
  await assert.rejects(c.start(), { code: 'EADDRINUSE' });
  assert.equal(c.status().running, false);
  assert.equal(occupied.listening, true);
  await new Promise(r => occupied.close(r));
  assert.equal((await c.start()).port, port);
  // The recovered owner publishes into the injected record path only, never
  // into the user's real configuration directory.
  assert.match((await readDiscovery(path)).instanceId, /^[A-Za-z0-9_-]{8,128}$/);
  await c.shutdown();
  assert.equal(await readDiscovery(path), null);
});

test('no short link is advertised while no canvas is registered', async t => {
  const { path } = await scratch(t, 'short');
  const f = fake();
  const c = createController({ config, createProxy: f.createProxy, discoveryPath: path });
  const running = await c.start();
  assert.equal(running.running, true);
  assert.equal(running.shortUrl, null, 'the shortcut needs a canvas to redirect to');
  assert.equal(running.lanUrl, null);
  const served = await c.openCanvas(url);
  assert.match(served.shortUrl, /\/s\/[0-9a-f]{16}$/);
  await c.shutdown();
});

test('an answering recorded owner takes the session as its client', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'canvas-lan-busy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'lan-proxy.json');
  const occupied = http.createServer();
  occupied.listen(0, '127.0.0.1');
  await once(occupied, 'listening');
  const port = occupied.address().port;
  await writeDiscovery(path, {
    instanceId: 'instance-aaaaaaaa', pid: process.pid, ip: '127.0.0.1', port,
    controlPort: 41237, secret: 's'.repeat(43),
  });
  const probed = [];
  const c = createController({
    config: { ...config, port }, discoveryPath: path,
    probeRecord: async record => { probed.push(record.pid); return true; },
  });
  t.after(async () => { await c.shutdown(); if (occupied.listening) await new Promise(r => occupied.close(r)); });
  // An owner that answers its control plane takes this session as a client:
  // the busy endpoint stops being a failure and becomes a route. The record
  // matching the endpoint plus a positive probe is the attach signal.
  const attached = await c.start();
  assert.equal(attached.running, true, 'an answered probe is never presented as a failure');
  assert.equal(attached.role, 'client');
  assert.deepEqual(probed, [process.pid], 'the owner is probed exactly once');
  assert.equal(occupied.listening, true, 'the foreign listener is never stolen');
  assert.equal((await readDiscovery(path))?.instanceId, 'instance-aaaaaaaa', 'the client never writes the record');
});

test('a record describing another endpoint never claims the occupied port', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'canvas-lan-foreign-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'lan-proxy.json');
  const occupied = http.createServer();
  occupied.listen(0, '127.0.0.1');
  await once(occupied, 'listening');
  const port = occupied.address().port;
  await writeDiscovery(path, {
    instanceId: 'instance-bbbbbbbb', pid: process.pid, ip: '127.0.0.1', port: 65000,
    controlPort: 41237, secret: 's'.repeat(43),
  });
  let probed = 0;
  const c = createController({
    config: { ...config, port }, discoveryPath: path,
    probeRecord: async () => { probed++; return true; },
  });
  t.after(async () => { await c.shutdown(); if (occupied.listening) await new Promise(r => occupied.close(r)); });
  await assert.rejects(c.start(), error => {
    assert.equal(error.code, 'EADDRINUSE');
    assert.equal(error.owner, null, 'an unrelated endpoint is not an owner');
    return true;
  });
  assert.equal(probed, 0);
  assert.equal(occupied.listening, true);
});

test('a non-EADDRINUSE bind failure is rethrown unchanged', async t => {
  const original = Object.assign(new Error('denied'), { code: 'EACCES' });
  // The fake bind always fails, so the record path is indeed never written;
  // injecting it purely keeps shutdown's removeDiscovery off the developer's
  // real configuration directory.
  const { path } = await scratch(t, 'denied');
  const c = createController({
    config,
    createProxy: () => ({ setTarget() {}, async start() { throw original; }, async stop() {} }),
    discoveryPath: path,
  });
  await assert.rejects(c.start(), error => error === original);
  await c.shutdown();
});

test('a record for a different address never classifies the endpoint', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'canvas-lan-ip-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'lan-proxy.json');
  const occupied = http.createServer();
  occupied.listen(0, '127.0.0.1');
  await once(occupied, 'listening');
  const port = occupied.address().port;
  let probed = 0;
  await writeDiscovery(path, {
    instanceId: 'instance-cccccccc', pid: process.pid, ip: '10.0.0.5', port,
    controlPort: 41237, secret: 's'.repeat(43),
  });
  const c = createController({
    config: { ...config, port }, discoveryPath: path,
    probeRecord: async () => { probed++; return true; },
  });
  t.after(async () => { await c.shutdown(); if (occupied.listening) await new Promise(r => occupied.close(r)); });
  await assert.rejects(c.start(), error => {
    assert.equal(error.code, 'EADDRINUSE');
    assert.equal(error.owner, null, 'a different address is not this endpoint');
    return true;
  });
  assert.equal(probed, 0);
  assert.equal(occupied.listening, true);
});

const lanRequest = (port, path, headers = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path, method: 'GET',
    headers: { host: 'canvas.test:34316', ...headers } }, res => {
    res.setEncoding('utf8');
    let body = '';
    res.on('data', chunk => { body += chunk; });
    res.on('error', reject);
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
  });
  req.on('error', reject);
  req.end();
});

const ownerCanvasToken = 'yabajDuaisDhadnm';
const clientCanvasToken = 'z'.repeat(32);
const clientCanvasUrl = `http://127.0.0.1:40224/${clientCanvasToken}/?view=2`;
const listenUpstream = async handler => {
  const upstream = http.createServer(handler);
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  return [upstream, `http://127.0.0.1:${upstream.address().port}`];
};
const closeUpstream = async upstream => {
  if (upstream.listening) await new Promise(resolve => {
    upstream.close(resolve);
    upstream.closeAllConnections();
  });
};

// A real two-listener setup: the owner session holds the LAN endpoint while a
// second controller attaches through the published record and its control plane.
test('an owner publishes the discovery record and withdraws it on stop', async t => {
  const { path } = await scratch(t, 'publish');
  const c = createController({ config, discoveryPath: path });
  const started = await c.start();
  assert.equal(started.running, true);
  assert.equal(started.role, 'owner');
  assert.equal(started.lanUrl, null);
  const record = await readDiscovery(path);
  assert.equal(record.version, 1);
  assert.match(record.instanceId, /^[A-Za-z0-9_-]{8,128}$/);
  assert.equal(record.pid, process.pid);
  assert.equal(record.ip, '127.0.0.1');
  assert.equal(record.port, started.port);
  assert.equal(typeof record.controlPort, 'number');
  assert.notEqual(record.controlPort, started.port, 'the control plane has its own port');
  assert.match(record.secret, /^[A-Za-z0-9_-]{32,128}$/);
  assert.match(record.startedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(await probeOwner(record), true, 'the real control plane answers its own probe');

  // Control routes are unreachable on the configured LAN endpoint no matter
  // what the caller sends there, guard secret included: /health is not a data
  // plane route, and with no canvas registered the documented page answers.
  const lanHealth = await lanRequest(started.port, '/health', { authorization: `Bearer ${record.secret}` });
  assert.equal(lanHealth.status, 502);
  assert.match(lanHealth.headers['content-type'], /text\/html/, 'the data plane answered, not the control plane');
  for (const word of ['instanceId', JSON.stringify({})]) {
    assert.doesNotMatch(lanHealth.body, new RegExp(word), 'no control payload leaks on the LAN address');
  }

  await c.stop();
  assert.equal(await readDiscovery(path), null, 'the owner withdraws its record on stop');
  assert.equal(await probeOwner(record), false, 'the control listener is closed with the endpoint');
  const reuse = http.createServer();
  reuse.listen(started.port, '127.0.0.1');
  await once(reuse, 'listening');
  await closeUpstream(reuse);
});

test('a second session attaches through the live owner and both canvases serve', async t => {
  const { path } = await scratch(t, 'attach');
  const [ownerUpstream, ownerOrigin] = await listenUpstream((_req, res) => res.end('owner-canvas'));
  const [clientUpstream, clientOrigin] = await listenUpstream((_req, res) => res.end('client-canvas'));
  t.after(async () => { await closeUpstream(ownerUpstream); await closeUpstream(clientUpstream); });

  const owner = createController({
    config, discoveryPath: path,
  });
  t.after(() => owner.shutdown());
  const opened = await owner.openCanvas(`${ownerOrigin}/${ownerCanvasToken}/d/demo/?view=1`);
  assert.equal(opened.role, 'owner');
  assert.equal(await probeOwner(await readDiscovery(path)), true);
  // With a canvas registered the LAN data plane keeps rejecting control routes
  // exactly as it rejects every other unknown path.
  const secretProbe = await readDiscovery(path);
  const lanHealth = await lanRequest(opened.port, '/health', { authorization: `Bearer ${secretProbe.secret}` });
  assert.deepEqual({ status: lanHealth.status, body: lanHealth.body }, { status: 404, body: 'Not Found\n' });
  const lanPort = opened.port;
  const code = opened.shortUrl.split('/s/')[1];

  const client = createController({
    config: { ...config, port: opened.port }, discoveryPath: path,
  });
  t.after(() => client.shutdown());
  const attached = await client.openCanvas(`${clientOrigin}/${clientCanvasToken}/?view=2`);
  assert.equal(attached.running, true, 'a live sibling is never presented as a failure');
  assert.equal(attached.role, 'client');
  assert.equal(attached.localUrl, `${clientOrigin}/${clientCanvasToken}/?view=2`);
  assert.equal(attached.lanUrl, `http://canvas.test:34316/${clientCanvasToken}/?view=2`);
  assert.match(attached.shortUrl, /^http:\/\/canvas\.test:34316\/s\/[0-9a-f]{16}$/);
  assert.notEqual(attached.shortUrl, opened.shortUrl, "the guest gets its own code, not the owner's");

  const guestPage = await lanRequest(lanPort, `/${clientCanvasToken}/?view=2`);
  assert.equal(guestPage.status, 200);
  assert.equal(guestPage.body, 'client-canvas', 'the client canvas forwards through the owner');
  const ownerPage = await lanRequest(lanPort, `/${ownerCanvasToken}/d/demo/?view=1`);
  assert.equal(ownerPage.body, 'owner-canvas', "attaching never displaces the owner's own canvas");
  const shorts = await lanRequest(lanPort, `/s/${attached.shortUrl.split('/s/')[1]}`);
  assert.equal(shorts.status, 302);
  assert.equal(shorts.headers.location, `http://canvas.test:34316/${clientCanvasToken}/?view=2`,
    "a guest code resolves to the guest's own canvas");
  const ownShort = await lanRequest(lanPort, `/s/${opened.shortUrl.split('/s/')[1]}`);
  assert.equal(ownShort.headers.location, `http://canvas.test:34316/${ownerCanvasToken}/d/demo/?view=1`,
    "the owner's code still resolves to the owner's canvas");
  assert.equal((await lanRequest(lanPort, '/s/wrongwrongwrongwron')).status, 404);

  // Client stop unregisters and leaves the owner completely alive.
  const record = await readDiscovery(path);
  await client.stop();
  assert.equal(await probeOwner(record), true, 'the owner control plane survives a client stop');
  assert.equal((await readDiscovery(path))?.instanceId, record.instanceId, 'the owner record keeps its file');
  assert.deepEqual({ running: (await owner.status()).running, role: (await owner.status()).role },
    { running: true, role: 'owner' });
  assert.equal((await lanRequest(lanPort, `/${clientCanvasToken}/?view=2`)).status, 404,
    'the detached client canvas is no longer forwarded');
  assert.equal((await lanRequest(lanPort, `/${ownerCanvasToken}/d/demo/?view=1`)).body, 'owner-canvas');
  assert.equal((await client.status()).running, false);

  // A fresh design open re-attaches without user action (enabled opens are how
  // the extension opens a design after a stop).
  const again = await client.openCanvas(`${clientOrigin}/${clientCanvasToken}/?view=3`, { enable: true });
  assert.equal(again.role, 'client');
  assert.equal(again.lanUrl, `http://canvas.test:34316/${clientCanvasToken}/?view=3`);
  assert.equal((await lanRequest(lanPort, `/${clientCanvasToken}/?view=3`)).body, 'client-canvas');
});

test('a record without a live owner never attaches and keeps the classified failure', async t => {
  const { path } = await scratch(t, 'stale');
  const occupied = http.createServer();
  occupied.listen(0, '127.0.0.1');
  await once(occupied, 'listening');
  const port = occupied.address().port;
  await writeDiscovery(path, {
    instanceId: 'instance-deaddddd', pid: 42424242, ip: '127.0.0.1', port,
    controlPort: 41237, secret: 's'.repeat(43),
  });
  let probed = 0;
  const c = createController({
    config: { ...config, port }, discoveryPath: path,
    probeRecord: async () => { probed++; return true; },
  });
  t.after(async () => { await c.shutdown(); if (occupied.listening) await new Promise(r => occupied.close(r)); });
  await assert.rejects(c.openCanvas(url), error => {
    assert.equal(error.name, 'EndpointBusyError');
    assert.deepEqual(error.owner, { pid: 42424242, alive: false, answers: false },
      'a dead pid is never treated as a live owner');
    return true;
  });
  assert.equal(c.status().role, null);
  assert.equal(c.status().running, false);
});

test('a record whose secret does not match never lets the second controller attach', async t => {
  const { path: tamperedPath } = await scratch(t, 'mismatch');
  const ownedOwner = await scratch(t, 'owner-record');
  const owner = createController({ config, discoveryPath: ownedOwner.path });
  t.after(() => owner.shutdown());
  const started = await owner.start();
  assert.equal(started.role, 'owner');
  const ownerRecord = await readDiscovery(ownedOwner.path);
  assert.equal(await probeOwner(ownerRecord), true);
  // The endpoint and pid are real: only the secret in the copied record is
  // wrong, so every part of the attach decision looks valid except auth.
  await writeDiscovery(tamperedPath, {
    ...ownerRecord,
    secret: 't'.repeat(43),
  });
  const second = createController({
    config: { ...config, port: ownerRecord.port }, discoveryPath: tamperedPath,
  });
  t.after(() => second.shutdown());
  await assert.rejects(second.start(), error => {
    assert.equal(error.name, 'EndpointBusyError');
    assert.deepEqual(error.owner, { pid: ownerRecord.pid, alive: true, answers: false },
      'a secret mismatch makes the owner look alive but unanswering');
    return true;
  });
  assert.equal((await second.status()).running, false);
  assert.equal((await second.status()).role, null);
  assert.equal(await probeOwner(ownerRecord), true, 'the real owner still answers with its own secret');
});

test('stop then start re-owns with a fresh record; a newer owner record survives a stale stop', async t => {
  const { path } = await scratch(t, 'reown');
  const c = createController({ config, discoveryPath: path });
  t.after(() => c.shutdown());
  const first = await c.start();
  assert.equal(first.role, 'owner');
  const firstRecord = await readDiscovery(path);
  assert.equal(firstRecord.pid, process.pid);
  await c.stop();
  assert.equal(await readDiscovery(path), null, 'the owner withdraws its record with the endpoint');
  const second = await c.start();
  assert.equal(second.role, 'owner');
  const secondRecord = await readDiscovery(path);
  assert.equal(secondRecord.instanceId, firstRecord.instanceId, 'identity is per process, minted once');
  assert.equal(secondRecord.pid, process.pid);
  assert.ok(secondRecord.startedAt >= firstRecord.startedAt, 'the record is republished, not a stale leftover');
  assert.equal(await probeOwner(secondRecord), true, 'the control plane is freshly listening again');

  // A later owner overwrites the record with its own identity while this
  // process still holds its listener: this stop must never delete that file.
  await writeDiscovery(path, {
    ...secondRecord,
    instanceId: 'instance-newernewer', pid: 42424242,
    controlPort: 41237, secret: 'n'.repeat(43),
  });
  await c.stop();
  assert.equal((await readDiscovery(path)).instanceId, 'instance-newernewer',
    'the newer owner keeps its record');
});

test('a stop during a client re-registration never commits the rotation', async t => {
  const { path } = await scratch(t, 'client-cancel');
  const [ownerUpstream, ownerOrigin] = await listenUpstream((_req, res) => res.end('owner-canvas'));
  const [clientUpstream, clientOrigin] = await listenUpstream((_req, res) => res.end('client-canvas'));
  t.after(async () => { await closeUpstream(ownerUpstream); await closeUpstream(clientUpstream); });

  const owner = createController({ config, discoveryPath: path });
  t.after(() => owner.shutdown());
  const opened = await owner.openCanvas(`${ownerOrigin}/${ownerCanvasToken}/d/demo/?view=1`);

  // Gate only the rotation's registration, so the stop lands while it is pending.
  let gateNext = false;
  let releaseRotation;
  const rotationGate = new Promise(resolve => { releaseRotation = resolve; });
  let enteredRotation;
  const rotationStarted = new Promise(resolve => { enteredRotation = resolve; });
  const client = createController({
    config: { ...config, port: opened.port }, discoveryPath: path,
    fetchImpl: async (...args) => {
      if (gateNext) { enteredRotation(); await rotationGate; }
      return fetch(...args);
    },
  });
  t.after(() => client.shutdown());
  const attached = await client.openCanvas(`${clientOrigin}/${clientCanvasToken}/?view=2`);
  assert.equal(attached.role, 'client');

  gateNext = true;
  const pending = client.openCanvas(`${clientOrigin}/${clientCanvasToken}/?view=3`);
  await rotationStarted;
  const stopping = client.stop();
  releaseRotation();
  const settled = await pending;
  await stopping;

  assert.equal(settled.running, false, 'a cancelled rotation never resolves as running');
  assert.equal(settled.lanUrl, null, 'a cancelled rotation is never advertised');
  assert.equal((await client.status()).running, false);
  assert.equal((await lanRequest(opened.port, `/${clientCanvasToken}/?view=3`)).status, 404,
    'the cancelled rotation is withdrawn from the owner');
  assert.equal((await owner.status()).role, 'owner', 'the owner keeps serving');
  await client.shutdown();
});

test('a client keeps its lease alive and a stopped client leaves the book', async t => {
  const { path } = await scratch(t, 'lease');
  const [ownerUpstream, ownerOrigin] = await listenUpstream((_req, res) => res.end('owner-canvas'));
  const [clientUpstream, clientOrigin] = await listenUpstream((_req, res) => res.end('client-canvas'));
  t.after(async () => { await closeUpstream(ownerUpstream); await closeUpstream(clientUpstream); });

  const owner = createController({ config: { ...config, leaseTtlMs: 150 }, discoveryPath: path });
  t.after(() => owner.shutdown());
  const opened = await owner.openCanvas(`${ownerOrigin}/${ownerCanvasToken}/d/demo/?view=1`);

  const client = createController({
    config: { ...config, port: opened.port, leaseTtlMs: 150, leaseRenewMs: 40 }, discoveryPath: path,
  });
  t.after(() => client.shutdown());
  const attached = await client.openCanvas(`${clientOrigin}/${clientCanvasToken}/?view=2`);
  assert.equal(attached.role, 'client');

  // Three TTLs later the guest still forwards: the client renewed on its own.
  await new Promise(resolve => setTimeout(resolve, 450));
  assert.equal((await lanRequest(opened.port, `/${clientCanvasToken}/?view=2`)).status, 200,
    'a renewing client outlives its first lease');

  await client.stop();
  assert.equal((await lanRequest(opened.port, `/${clientCanvasToken}/?view=2`)).status, 404,
    'a stopped client leaves the book');
  assert.equal((await lanRequest(opened.port, `/${ownerCanvasToken}/d/demo/?view=1`)).body, 'owner-canvas',
    'the owner canvas is not a leased registration and never expires');
});

test('a dead local canvas withdraws its registration from the owner', async t => {
  const { path } = await scratch(t, 'dead-withdraw');
  const [ownerUpstream, ownerOrigin] = await listenUpstream((_req, res) => res.end('owner-canvas'));
  const [clientUpstream, clientOrigin] = await listenUpstream((_req, res) => res.end('client-canvas'));
  t.after(async () => { await closeUpstream(ownerUpstream); });

  const owner = createController({ config: { ...config, leaseTtlMs: 60000 }, discoveryPath: path });
  t.after(() => owner.shutdown());
  const opened = await owner.openCanvas(`${ownerOrigin}/${ownerCanvasToken}/d/demo/?view=1`);

  const client = createController({
    config: { ...config, port: opened.port, leaseTtlMs: 60000 }, discoveryPath: path,
  });
  t.after(() => client.shutdown());
  await client.openCanvas(`${clientOrigin}/${clientCanvasToken}/?view=2`);
  assert.equal((await lanRequest(opened.port, `/${clientCanvasToken}/?view=2`)).status, 200);

  // The local canvas dies. The owner must stop forwarding now, not when a lease
  // that will never lapse on its own finally expires.
  await closeUpstream(clientUpstream);
  assert.equal(await client.checkCanvas(), false);
  assert.equal((await lanRequest(opened.port, `/${clientCanvasToken}/?view=2`)).status, 404,
    'the registration is withdrawn at once, not left to the lease');
  assert.equal((await lanRequest(opened.port, `/${ownerCanvasToken}/d/demo/?view=1`)).body, 'owner-canvas');
});

test('status counts the owner canvas among the live canvases', async t => {
  const { path } = await scratch(t, 'count');
  const [ownerUpstream, ownerOrigin] = await listenUpstream((_req, res) => res.end('owner-canvas'));
  t.after(async () => { await closeUpstream(ownerUpstream); });
  const owner = createController({ config, discoveryPath: path });
  t.after(() => owner.shutdown());
  await owner.openCanvas(`${ownerOrigin}/${ownerCanvasToken}/d/demo/?view=1`);
  assert.equal(owner.status().canvases, 1, 'the owner canvas is a live canvas');
});

test('a client detaches its registration on both dead-canvas paths', async t => {
  const { path } = await scratch(t, 'detach');
  const [ownerUpstream, ownerOrigin] = await listenUpstream((_req, res) => res.end('owner-canvas'));
  const [clientUpstream, clientOrigin] = await listenUpstream((_req, res) => res.end('client-canvas'));
  t.after(async () => { await closeUpstream(ownerUpstream); await closeUpstream(clientUpstream); });
  const owner = createController({ config: { ...config, leaseTtlMs: 60000 }, discoveryPath: path });
  t.after(() => owner.shutdown());
  const opened = await owner.openCanvas(`${ownerOrigin}/${ownerCanvasToken}/d/demo/?view=1`);
  const client = createController({
    config: { ...config, port: opened.port, leaseTtlMs: 60000 }, discoveryPath: path,
  });
  t.after(() => client.shutdown());
  const attached = await client.openCanvas(`${clientOrigin}/${clientCanvasToken}/?view=2`);
  const code = attached.shortUrl.split('/s/')[1];

  // The design-stop path.
  await client.clearCanvas();
  assert.equal(client.status().role, null, 'a stopped design detaches the client');
  assert.equal((await lanRequest(opened.port, `/s/${code}`)).status, 404,
    'the owner stops advertising the dead canvas');

  // The status-probe path.
  const again = await client.openCanvas(`${clientOrigin}/${clientCanvasToken}/?view=3`, { enable: true });
  const code2 = again.shortUrl.split('/s/')[1];
  await closeUpstream(clientUpstream);
  assert.equal(await client.checkCanvas(), false);
  assert.equal((await lanRequest(opened.port, `/s/${code2}`)).status, 404,
    'checkCanvas withdraws the registration from the owner');
  assert.equal((await lanRequest(opened.port, `/${ownerCanvasToken}/d/demo/?view=1`)).body, 'owner-canvas');
});

test('a record whose pid is dead is withdrawn instead of being trusted', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'canvas-lan-stale-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'lan-proxy.json');
  const occupied = http.createServer();
  occupied.listen(0, '127.0.0.1');
  await once(occupied, 'listening');
  const port = occupied.address().port;
  await writeDiscovery(path, {
    instanceId: 'instance-deadbeef', pid: 1e9, ip: '127.0.0.1', port,
    controlPort: 41237, secret: 's'.repeat(43),
  });
  const c = createController({ config: { ...config, port }, discoveryPath: path });
  t.after(async () => { await c.shutdown(); if (occupied.listening) await new Promise(r => occupied.close(r)); });
  await assert.rejects(c.start(), error => {
    assert.equal(error.code, 'EADDRINUSE');
    assert.equal(error.owner.alive, false);
    return true;
  });
  assert.equal(await readDiscovery(path), null, 'a record whose pid is dead is withdrawn');
  assert.equal(occupied.listening, true, 'the foreign listener is untouched');
});

test('a client that loses its owner takes the endpoint over on the first unanswered renewal', async t => {
  const { path } = await scratch(t, 'takeover');
  const [ownerUpstream, ownerOrigin] = await listenUpstream((_req, res) => res.end('owner-canvas'));
  const [clientUpstream, clientOrigin] = await listenUpstream((_req, res) => res.end('client-canvas'));
  t.after(async () => { await closeUpstream(ownerUpstream); await closeUpstream(clientUpstream); });

  const owner = createController({ config: { ...config, leaseTtlMs: 400 }, discoveryPath: path });
  const opened = await owner.openCanvas(`${ownerOrigin}/${ownerCanvasToken}/d/demo/?view=1`);
  const port = opened.port;

  const client = createController({
    config: { ...config, port, leaseTtlMs: 400, leaseRenewMs: 40 }, discoveryPath: path,
  });
  t.after(() => client.shutdown());
  assert.equal((await client.openCanvas(`${clientOrigin}/${clientCanvasToken}/?view=2`)).role, 'client');

  // The owner disappears without withdrawing this client's registration.
  await owner.shutdown();
  await new Promise(resolve => setTimeout(resolve, 500));

  const state = client.status();
  assert.equal(state.role, 'owner', 'the client takes the endpoint over once the owner is gone');
  assert.equal((await lanRequest(port, `/${clientCanvasToken}/?view=2`)).status, 200,
    'its own canvas is served by the listener it now owns');
});

// A takeover that loses the bind is the one handover outcome nothing used to
// survive: the session dropped its registration, failed to bind and stayed LAN-less
// until a human ran a command. Recovery has to re-decide on evidence instead.
const settleFor = async (predicate, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return predicate();
};
const occupy = async port => {
  const server = http.createServer((_req, res) => res.end('foreign-listener'));
  const failed = new Promise((_, reject) => server.once('error', reject));
  server.listen(port, '127.0.0.1');
  await Promise.race([once(server, 'listening'), failed]);
  return server;
};

test('a client whose takeover bind hits a foreign listener keeps recovering', async t => {
  const { path } = await scratch(t, 'recover-retry');
  const [ownerUpstream, ownerOrigin] = await listenUpstream((_req, res) => res.end('owner-canvas'));
  const [clientUpstream, clientOrigin] = await listenUpstream((_req, res) => res.end('client-canvas'));
  t.after(async () => { await closeUpstream(ownerUpstream); await closeUpstream(clientUpstream); });

  const owner = createController({ config: { ...config, leaseTtlMs: 400 }, discoveryPath: path });
  const opened = await owner.openCanvas(`${ownerOrigin}/${ownerCanvasToken}/d/demo/?view=1`);
  const port = opened.port;
  const client = createController({
    config: { ...config, port, leaseTtlMs: 400, leaseRenewMs: 100 }, discoveryPath: path,
  });
  t.after(() => client.shutdown());
  assert.equal((await client.openCanvas(`${clientOrigin}/${clientCanvasToken}/?view=2`)).role, 'client');

  await owner.shutdown();
  // Another program grabs the freed endpoint before the client's misses fire, so
  // the takeover bind is refused and there is no owner record to attach to.
  const foreign = await occupy(port);
  t.after(async () => { if (foreign.listening) await new Promise(resolve => foreign.close(resolve)); });

  assert.equal(await settleFor(() => client.status().running === false), true,
    'nothing is served while the endpoint belongs to someone else');
  assert.equal(client.status().role, null);

  // The endpoint frees later. No command, no design open: the session must take it
  // over on its own, because a lost bind is a delay and never a terminal state.
  await new Promise(resolve => foreign.close(resolve));
  assert.equal(await settleFor(() => client.status().role === 'owner'), true,
    'the recovering session takes the endpoint over once the port frees');
  assert.equal((await lanRequest(port, `/${clientCanvasToken}/?view=2`)).status, 200,
    'the recovered session serves its own canvas');
});

test('a recovering client attaches to the sibling that won the endpoint', async t => {
  const { path } = await scratch(t, 'recover-attach');
  const [ownerUpstream, ownerOrigin] = await listenUpstream((_req, res) => res.end('owner-canvas'));
  const [clientUpstream, clientOrigin] = await listenUpstream((_req, res) => res.end('client-canvas'));
  const [winnerUpstream, winnerOrigin] = await listenUpstream((_req, res) => res.end('winner-canvas'));
  t.after(async () => {
    await closeUpstream(ownerUpstream); await closeUpstream(clientUpstream); await closeUpstream(winnerUpstream);
  });

  const owner = createController({ config: { ...config, leaseTtlMs: 400 }, discoveryPath: path });
  const opened = await owner.openCanvas(`${ownerOrigin}/${ownerCanvasToken}/d/demo/?view=1`);
  const port = opened.port;
  const client = createController({
    config: { ...config, port, leaseTtlMs: 400, leaseRenewMs: 100 }, discoveryPath: path,
  });
  t.after(() => client.shutdown());
  assert.equal((await client.openCanvas(`${clientOrigin}/${clientCanvasToken}/?view=2`)).role, 'client');

  await owner.shutdown();
  const foreign = await occupy(port);
  assert.equal(await settleFor(() => client.status().running === false), true);

  // The foreign listener gives way to a real sibling session, which publishes the
  // record the loser could not see when its own bind was refused.
  await new Promise(resolve => foreign.close(resolve));
  const winner = createController({ config: { ...config, port, leaseTtlMs: 400 }, discoveryPath: path });
  t.after(() => winner.shutdown());
  assert.equal((await winner.openCanvas(`${winnerOrigin}/${'w'.repeat(32)}/?view=9`)).role, 'owner');

  assert.equal(await settleFor(() => client.status().role === 'client'), true,
    'a live owner that publishes its record is attached to, not fought over');
  assert.equal(client.status().ownerPid, process.pid);
  assert.equal((await lanRequest(port, `/${clientCanvasToken}/?view=2`)).body, 'client-canvas',
    'the recovered client is served through the sibling that won the endpoint');
});

test('stop during recovery cancels the retries for good', async t => {
  const { path } = await scratch(t, 'recover-stop');
  const [ownerUpstream, ownerOrigin] = await listenUpstream((_req, res) => res.end('owner-canvas'));
  const [clientUpstream, clientOrigin] = await listenUpstream((_req, res) => res.end('client-canvas'));
  t.after(async () => { await closeUpstream(ownerUpstream); await closeUpstream(clientUpstream); });

  const owner = createController({ config: { ...config, leaseTtlMs: 400 }, discoveryPath: path });
  const opened = await owner.openCanvas(`${ownerOrigin}/${ownerCanvasToken}/d/demo/?view=1`);
  const port = opened.port;
  const client = createController({
    config: { ...config, port, leaseTtlMs: 400, leaseRenewMs: 100 }, discoveryPath: path,
  });
  t.after(() => client.shutdown());
  await client.openCanvas(`${clientOrigin}/${clientCanvasToken}/?view=2`);

  await owner.shutdown();
  const foreign = await occupy(port);
  t.after(async () => { if (foreign.listening) await new Promise(resolve => foreign.close(resolve)); });
  assert.equal(await settleFor(() => client.status().running === false), true);

  await client.stop();
  await new Promise(resolve => foreign.close(resolve));
  // Several recovery delays later, a stopped session must still be stopped: the
  // ticket, not the retry loop, decides whether a takeover may happen.
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(client.status().running, false, 'a stopped session never comes back on its own');
  assert.equal(client.status().role, null);
  await assert.rejects(lanRequest(port, `/${clientCanvasToken}/?view=2`),
    'the stopped session never binds the endpoint again');
});

// Counting blind misses makes the client wait a second interval for evidence it
// could have asked for on the first one: the owner answers health or it does not.
test('one unanswered renewal is enough to detach, and an answering owner never is', async t => {
  const { path } = await scratch(t, 'probe-miss');
  const [ownerUpstream, ownerOrigin] = await listenUpstream((_req, res) => res.end('owner-canvas'));
  const [clientUpstream, clientOrigin] = await listenUpstream((_req, res) => res.end('client-canvas'));
  t.after(async () => { await closeUpstream(ownerUpstream); await closeUpstream(clientUpstream); });

  // A dead owner: the first renewal fails and the health probe confirms it is gone.
  const dead = createController({ config: { ...config, leaseTtlMs: 400 }, discoveryPath: path });
  const deadOpened = await dead.openCanvas(`${ownerOrigin}/${ownerCanvasToken}/d/demo/?view=1`);
  const renewals = [];
  const heir = createController({
    config: { ...config, port: deadOpened.port, leaseTtlMs: 400, leaseRenewMs: 100 },
    discoveryPath: path,
    fetchImpl: (url, init) => {
      if (String(url).endsWith('/renew')) renewals.push(String(url));
      return fetch(url, init);
    },
  });
  t.after(() => heir.shutdown());
  await heir.openCanvas(`${clientOrigin}/${clientCanvasToken}/?view=2`);
  await dead.shutdown();
  assert.equal(await settleFor(() => heir.status().role === 'owner', 4000), true,
    'the client takes the endpoint over');
  assert.equal(renewals.length, 1,
    'one failed renewal plus one health probe replaces the blind second wait');

  // A live owner whose renewal hiccups: the probe answers, so the registration is
  // kept — no detach, no unregister, no re-register with a new link.
  const live = createController({ config, discoveryPath: path });
  const opened = await live.openCanvas(`${ownerOrigin}/${ownerCanvasToken}/d/demo/?view=1`);
  const probes = [];
  const flaky = createController({
    config: { ...config, port: opened.port, leaseTtlMs: 30000, leaseRenewMs: 100 },
    discoveryPath: path,
    fetchImpl: (url, init) => String(url).endsWith('/renew')
      ? Promise.reject(new Error('transient renew failure'))
      : fetch(url, init),
    probeRecord: async record => { probes.push(record); return true; },
  });
  t.after(async () => { await flaky.shutdown(); await live.shutdown(); });
  const attached = await flaky.openCanvas(`${clientOrigin}/${clientCanvasToken}/?view=3`);
  assert.equal(attached.role, 'client');
  await new Promise(resolve => setTimeout(resolve, 450));
  assert.ok(probes.length >= 2, 'every failed renewal is resolved by asking the owner');
  assert.equal(flaky.status().role, 'client', 'an answering owner keeps the client attached');
  assert.equal(flaky.status().shortUrl, attached.shortUrl,
    'a hiccup never costs the registration, so the advertised link survives it');
  assert.equal((await lanRequest(opened.port, `/${clientCanvasToken}/?view=3`)).status, 200,
    'the canvas keeps forwarding through the hiccup');
});

// A link the user already has open must outlive the process that minted it.
// Minting the code per process meant every handover silently invalidated it.
test('a canvas keeps its short link across a handover, and reopening it keeps it too', async t => {
  const { path } = await scratch(t, 'stable-code');
  const [ownerUpstream, ownerOrigin] = await listenUpstream((_req, res) => res.end('owner-canvas'));
  const [clientUpstream, clientOrigin] = await listenUpstream((_req, res) => res.end('client-canvas'));
  t.after(async () => { await closeUpstream(ownerUpstream); await closeUpstream(clientUpstream); });

  const owner = createController({ config: { ...config, leaseTtlMs: 400 }, discoveryPath: path });
  const opened = await owner.openCanvas(`${ownerOrigin}/${ownerCanvasToken}/d/demo/?view=1`);
  const port = opened.port;
  const client = createController({
    config: { ...config, port, leaseTtlMs: 400, leaseRenewMs: 100 }, discoveryPath: path,
  });
  t.after(() => client.shutdown());
  const canvasUrl = `${clientOrigin}/${clientCanvasToken}/?view=2`;
  const attached = await client.openCanvas(canvasUrl);
  const code = attached.shortUrl.split('/s/')[1];
  assert.equal((await lanRequest(port, `/s/${code}`)).status, 302, 'the owner redirects the link');

  // The same canvas opened again by the same session is the same link: a link is
  // a capability for a canvas, not for a moment in time.
  assert.equal((await client.openCanvas(canvasUrl)).shortUrl, attached.shortUrl,
    'reopening the same canvas never invalidates the link already shared');

  await owner.shutdown();
  assert.equal(await settleFor(() => client.status().role === 'owner', 4000), true);
  const redirected = await lanRequest(port, `/s/${code}`);
  assert.equal(redirected.status, 302, 'the link survives the process that minted it');
  assert.equal(redirected.headers.location, `${config.publicOrigin}/${clientCanvasToken}/?view=2`,
    'and it still points at the same canvas under the new owner');
  assert.equal(client.status().shortUrl, attached.shortUrl, 'the session advertises the same link');
});

// A probe that answers only proves the owner is alive. It does not extend the lease,
// and the owner still revokes a registration nobody renews: staying "attached" to a
// dead registration is worse than detaching, because the link keeps being advertised.
test('a renewing failure against a live owner restores the lease instead of advertising it dead', async t => {
  const { path } = await scratch(t, 'lease-restore');
  const [ownerUpstream, ownerOrigin] = await listenUpstream((_req, res) => res.end('owner-canvas'));
  const [clientUpstream, clientOrigin] = await listenUpstream((_req, res) => res.end('client-canvas'));
  t.after(async () => { await closeUpstream(ownerUpstream); await closeUpstream(clientUpstream); });

  const restores = [];
  const owner = createController({ config: { ...config, leaseTtlMs: 400 }, discoveryPath: path });
  t.after(() => owner.shutdown()); // this owner must outlive the assertions
  const opened = await owner.openCanvas(`${ownerOrigin}/${ownerCanvasToken}/d/demo/?view=1`);
  const client = createController({
    config: { ...config, port: opened.port, leaseTtlMs: 400, leaseRenewMs: 100 }, discoveryPath: path,
    fetchImpl: (url, init) => {
      if (String(url).endsWith('/renew')) return Promise.reject(new Error('renewal rejected'));
      if (String(url).endsWith('/register')) restores.push(String(url));
      return fetch(url, init);
    },
  });
  t.after(() => client.shutdown());
  const attached = await client.openCanvas(`${clientOrigin}/${clientCanvasToken}/?view=2`);
  assert.equal(attached.role, 'client');

  // The renewal route stays broken for good while the owner keeps answering health,
  // so its TTL expires the registration unless the client puts it back.
  await new Promise(resolve => setTimeout(resolve, 700));
  assert.ok(restores.length >= 2, 'a lease that is not being renewed is restored, not just missed');
  assert.equal((await lanRequest(opened.port, `/${clientCanvasToken}/?view=2`)).status, 200,
    'the restored registration keeps forwarding, so the advertised link is alive');
  assert.equal(client.status().role, 'client', 'restoring the lease never detaches the session');
  assert.equal(client.status().shortUrl, attached.shortUrl,
    'and the restored registration advertises the same link');
});

// The recovery guard has to belong to the generation it recovers, not to the
// session: a loop sleeping under a generation that was stopped and replaced must
// never silence the loop the new generation needs.
test('a recovery still sleeping from a stopped generation never suppresses the next one', async t => {
  const { path } = await scratch(t, 'stale-recovery');
  const [ownerUpstream, ownerOrigin] = await listenUpstream((_req, res) => res.end('owner-canvas'));
  const [clientUpstream, clientOrigin] = await listenUpstream((_req, res) => res.end('client-canvas'));
  t.after(async () => { await closeUpstream(ownerUpstream); await closeUpstream(clientUpstream); });

  const first = createController({ config: { ...config, leaseTtlMs: 400 }, discoveryPath: path });
  const opened = await first.openCanvas(`${ownerOrigin}/${ownerCanvasToken}/d/demo/?view=1`);
  const port = opened.port;
  const client = createController({
    config: { ...config, port, leaseTtlMs: 400, leaseRenewMs: 100 }, discoveryPath: path,
  });
  t.after(() => client.shutdown());
  const canvasUrl = `${clientOrigin}/${clientCanvasToken}/?view=2`;
  await client.openCanvas(canvasUrl);

  await first.shutdown();
  const foreign = await occupy(port);
  // Far enough into the backoff that the loop sits in its longest sleep (5 s),
  // which is the window a stale guard could silence a new generation for.
  await new Promise(resolve => setTimeout(resolve, 4500));
  assert.equal(client.status().running, false, 'the session is waiting between attempts');

  await client.stop();
  await new Promise(resolve => foreign.close(resolve));
  const second = createController({ config: { ...config, port, leaseTtlMs: 400 }, discoveryPath: path });
  t.after(() => second.shutdown());
  assert.equal((await second.openCanvas(`${ownerOrigin}/${ownerCanvasToken}/d/second/?view=3`)).role, 'owner',
    'a sibling takes the endpoint that was just freed');
  assert.equal((await client.openCanvas(canvasUrl, { enable: true })).role, 'client',
    'the reopened session attaches to the new owner');
  await second.shutdown();

  // The new owner dies while the old loop is still asleep. The session must recover
  // again; the stale loop cannot be the reason it stays LAN-less.
  assert.equal(await settleFor(() => client.status().role === 'owner', 3000), true,
    'the detached session recovers instead of inheriting a stale guard');
  assert.equal((await lanRequest(port, `/${clientCanvasToken}/?view=2`)).status, 200);
});
