import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createController } from '../src/controller.js';

// A real second process: the owner in this file is a separate Node process with
// its own control plane, so nothing here is shared through module state.
const controllerUrl = new URL('../src/controller.js', import.meta.url).href;

const ownerScript = `
import http from 'node:http';
import { once } from 'node:events';
import { createController } from ${JSON.stringify(controllerUrl)};

const [port, discoveryPath, publicOrigin] = process.argv.slice(2);
const upstream = http.createServer((_req, res) => res.end('owner-canvas'));
upstream.listen(0, '127.0.0.1');
await once(upstream, 'listening');
const controller = createController({
  config: { host: '127.0.0.1', port: Number(port), publicOrigin },
  discoveryPath,
});
const state = await controller.openCanvas(
  'http://127.0.0.1:' + upstream.address().port + '/' + 'o'.repeat(16) + '/d/owner/?view=1');
process.stdout.write(JSON.stringify({ port: state.port, shortUrl: state.shortUrl }) + '\\n');
const stop = async () => { await controller.shutdown(); upstream.close(); process.exit(0); };
process.on('SIGTERM', stop);
process.stdin.on('end', stop);
process.stdin.resume();
`;

const freePort = async () => {
  const probe = http.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return port;
};

const get = (port, path) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path, headers: { host: `127.0.0.1:${port}` } }, res => {
    let body = '';
    res.on('data', chunk => { body += chunk; });
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
  }).on('error', reject);
});

test('a second process attaches to the owner it finds and serves through it', { timeout: 40000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'canvas-lan-multi-'));
  const discoveryPath = join(dir, 'lan-proxy.json');
  const scriptPath = join(dir, 'owner.mjs');
  await writeFile(scriptPath, ownerScript);
  const port = await freePort();
  const publicOrigin = `http://127.0.0.1:${port}`;

  const child = spawn(process.execPath, [scriptPath, String(port), discoveryPath, publicOrigin], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  t.after(async () => {
    child.stdin.end();
    child.kill('SIGTERM');
    if (child.exitCode === null) await once(child, 'exit');
    await rm(dir, { recursive: true, force: true });
  });

  const reported = await new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error('the owner never reported its port')), 20000);
    child.stdout.on('data', chunk => {
      buffer += chunk;
      if (!buffer.includes('\n')) return;
      clearTimeout(timer);
      resolve(JSON.parse(buffer.split('\n')[0]));
    });
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`the owner exited early with ${code}`)); });
  });
  assert.equal(reported.port, port, 'the owner bound the endpoint the test reserved');
  assert.match(reported.shortUrl, /\/s\/[0-9a-f]{16}$/);

  // This process is the second session: the endpoint is taken, so it must attach.
  const clientUpstream = http.createServer((_req, res) => res.end('client-canvas'));
  clientUpstream.listen(0, '127.0.0.1');
  await once(clientUpstream, 'listening');
  t.after(() => new Promise(resolve => clientUpstream.close(resolve)));
  const clientToken = 'c'.repeat(16);
  const client = createController({
    config: { host: '127.0.0.1', port, publicOrigin }, discoveryPath,
  });
  t.after(() => client.shutdown());

  const attached = await client.openCanvas(
    `http://127.0.0.1:${clientUpstream.address().port}/${clientToken}/d/client/?view=2`);
  assert.equal(attached.role, 'client', 'a busy endpoint with a live owner is not a failure');
  assert.equal(attached.running, true);
  assert.match(attached.shortUrl, /\/s\/[0-9a-f]{16}$/);
  assert.notEqual(attached.shortUrl, reported.shortUrl, 'each registration keeps its own code');

  assert.equal((await get(port, `/${clientToken}/d/client/?view=2`)).body, 'client-canvas',
    'the owner forwards to the attached canvas');
  assert.equal((await get(port, `/${'o'.repeat(16)}/d/owner/?view=1`)).body, 'owner-canvas',
    "attaching never displaces the owner's own canvas");

  const index = await get(port, '/');
  assert.equal(index.status, 200);
  assert.equal(index.headers['cache-control'], 'no-store');
  assert.match(index.headers['content-type'], /^text\/html/);
  assert.match(index.body, /<span class="name">owner<\/span>/);
  assert.match(index.body, /<span class="name">client<\/span>/);
  assert.match(index.body, /<span class="count">2 live<\/span>/);
  assert.equal((index.body.match(/href="\/s\/[0-9a-f]{16}"/g) ?? []).length, 2,
    'each live canvas contributes exactly one link');
  assert.doesNotMatch(index.body, new RegExp(clientToken), 'the index never prints a token');

  const clientShort = attached.shortUrl.replace(publicOrigin, '');
  const redirect = await get(port, clientShort);
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.location, `${publicOrigin}/${clientToken}/d/client/?view=2`);

  await client.stop();
  assert.equal((await get(port, `/${clientToken}/d/client/?view=2`)).status, 404,
    'a stopped client leaves the owner serving');
  assert.equal((await get(port, `/${'o'.repeat(16)}/d/owner/?view=1`)).body, 'owner-canvas');
});

test('a dead owner record is never mistaken for a live one', { timeout: 20000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'canvas-lan-dead-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const discoveryPath = join(dir, 'lan-proxy.json');
  const scriptPath = join(dir, 'owner.mjs');
  await writeFile(scriptPath, ownerScript);
  const port = await freePort();
  const publicOrigin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [scriptPath, String(port), discoveryPath, publicOrigin], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error('the owner never reported its port')), 20000);
    child.stdout.on('data', chunk => {
      buffer += chunk;
      if (buffer.includes('\n')) { clearTimeout(timer); resolve(); }
    });
  });
  // SIGKILL: the owner gets no chance to withdraw its record, which is exactly
  // the stale state a crashed process leaves behind.
  child.kill('SIGKILL');
  await once(child, 'exit');
  const stale = JSON.parse(await readFile(discoveryPath, 'utf8'));
  assert.equal(stale.pid, child.pid, 'the record outlives an owner that was killed');

  // The owner is gone but its record is still on disk. A new session must take the
  // endpoint over rather than trust a stale identity.
  const survivor = createController({ config: { host: '127.0.0.1', port, publicOrigin }, discoveryPath });
  t.after(() => survivor.shutdown());
  const upstream = http.createServer((_req, res) => res.end('survivor-canvas'));
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const token = 's'.repeat(16);
  const state = await survivor.openCanvas(
    `http://127.0.0.1:${upstream.address().port}/${token}/d/survivor/?view=1`);
  assert.equal(state.role, 'owner', 'a dead owner record never blocks the endpoint');
  assert.equal((await get(port, `/${token}/d/survivor/?view=1`)).body, 'survivor-canvas');
});

// The window a user actually feels: from the owner dying to the endpoint serving
// again, with the shipped lease timing and no test-only knobs. It was 20 061 ms
// when the owner's death was only noticed after two blind misses.
test('a killed owner hands the endpoint over in one renewal interval', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'canvas-lan-handover-'));
  const discoveryPath = join(dir, 'lan-proxy.json');
  const scriptPath = join(dir, 'owner.mjs');
  await writeFile(scriptPath, ownerScript);
  const port = await freePort();
  const publicOrigin = `http://127.0.0.1:${port}`;

  const child = spawn(process.execPath, [scriptPath, String(port), discoveryPath, publicOrigin], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  t.after(async () => {
    child.stdin.end();
    child.kill('SIGTERM');
    // SIGKILL leaves exitCode null while the process is verifiably gone, so the
    // wait has to consider the signal too or it waits for an exit already seen.
    if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
    await rm(dir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error('the owner never reported its port')), 20000);
    child.stdout.on('data', chunk => {
      buffer += chunk;
      if (buffer.includes('\n')) { clearTimeout(timer); resolve(); }
    });
  });

  const upstream = http.createServer((_req, res) => res.end('client-canvas'));
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise(resolve => { upstream.close(resolve); upstream.closeAllConnections(); }));
  const token = 'h'.repeat(16);
  const path = `/${token}/d/handover/?view=1`;
  // Shipped defaults: no lease timing is injected here on purpose.
  const client = createController({ config: { host: '127.0.0.1', port, publicOrigin }, discoveryPath });
  t.after(() => client.shutdown());
  const attached = await client.openCanvas(`http://127.0.0.1:${upstream.address().port}${path}`);
  assert.equal(attached.role, 'client');
  assert.equal((await get(port, path)).body, 'client-canvas');
  const code = attached.shortUrl.slice(publicOrigin.length);

  child.kill('SIGKILL');
  await once(child, 'exit');
  const killedAt = Date.now();
  let recovered = null;
  while (Date.now() - killedAt < 8000) {
    try {
      const answer = await get(port, path);
      if (answer.status === 200) { recovered = Date.now() - killedAt; break; }
    } catch { /* the endpoint has no listener until a session takes it over */ }
    await new Promise(resolve => setTimeout(resolve, 100));
  }

  assert.notEqual(recovered, null, 'the endpoint serves again without any command');
  assert.equal(client.status().role, 'owner', 'the surviving session owns what it took over');
  assert.ok(recovered < 4000, `one renewal interval, not twenty seconds (measured ${recovered} ms)`);
  assert.equal((await get(port, code)).status, 302, 'the link shared before the crash still resolves');
  assert.equal((await get(port, code)).headers.location, `${publicOrigin}${path}`);
});
