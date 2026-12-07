import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  defaultDiscoveryPath, describeFailure, EndpointBusyError, isProcessAlive, probeOwner,
  readDiscovery, removeDiscovery, writeDiscovery,
} from '../src/discovery.js';

const secret = 's'.repeat(43);
const instanceId = 'instance-aaaaaaaa';
const record = { version: 1, instanceId, pid: 4242, ip: '192.0.2.10', port: 9898, controlPort: 41237, secret };

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'canvas-lan-discovery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, path: join(dir, 'lan-proxy.json') };
}

test('the record path follows XDG config beside the settings file', () => {
  assert.equal(defaultDiscoveryPath({ XDG_CONFIG_HOME: '/xdg' }), '/xdg/gentle-canvas-lan/lan-proxy.json');
  assert.equal(defaultDiscoveryPath({ HOME: '/home/person' }), '/home/person/.config/gentle-canvas-lan/lan-proxy.json');
});

test('a missing, malformed or future record behaves as absent', async t => {
  const { path } = await scratch(t);
  assert.equal(await readDiscovery(path), null, 'missing file');
  await writeFile(path, 'not json');
  assert.equal(await readDiscovery(path), null, 'unparseable file');
  await writeFile(path, JSON.stringify({ ...record, version: 2 }));
  assert.equal(await readDiscovery(path), null, 'future version');
  await writeFile(path, JSON.stringify(['not', 'an', 'object']));
  assert.equal(await readDiscovery(path), null, 'array payload');
});

test('a record missing any field used to connect is rejected', async t => {
  const { path } = await scratch(t);
  const mutations = {
    pid: { pid: '4242' },
    ip: { ip: '' },
    port: { port: 0 },
    controlPort: { controlPort: 70000 },
    instanceId: { instanceId: 'short' },
    secret: { secret: 'too-short' },
  };
  for (const [field, patch] of Object.entries(mutations)) {
    await writeFile(path, JSON.stringify({ ...record, ...patch }));
    assert.equal(await readDiscovery(path), null, `${field} must be validated`);
  }
  await writeFile(path, JSON.stringify(record));
  const parsed = await readDiscovery(path);
  assert.equal(parsed.controlPort, 41237);
  assert.equal(parsed.startedAt, null);
  assert.equal(Object.isFrozen(parsed), true);
});

test('publishing is atomic and user-only, and refuses a pre-planted symlink', async t => {
  const { dir, path } = await scratch(t);
  const written = await writeDiscovery(path, record);
  assert.equal(written.pid, 4242);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).instanceId, instanceId);

  const doomed = join(dir, 'other.json');
  const target = join(dir, 'target.json');
  await writeFile(target, 'keep');
  await symlink(target, `${doomed}.${process.pid}.tmp`);
  // A planted temp path is cleared, never written through, and the write recovers.
  await writeDiscovery(doomed, record);
  assert.equal(await readFile(target, 'utf8'), 'keep', 'the symlink target is never written through');
  assert.equal((await readDiscovery(doomed)).pid, 4242);

  await assert.rejects(writeDiscovery(join(dir, 'bad.json'), { ...record, secret: undefined }), TypeError);
});

test('removal never deletes a newer owner record', async t => {
  const { path } = await scratch(t);
  assert.equal(await removeDiscovery(path, instanceId), false, 'nothing to remove');
  await writeDiscovery(path, record);
  assert.equal(await removeDiscovery(path, 'someone-else'), false);
  assert.equal((await readDiscovery(path)).pid, 4242, 'another session keeps its record');
  assert.equal(await removeDiscovery(path, instanceId), true);
  assert.equal(await readDiscovery(path), null);
});

test('a record that exists but cannot be read is never removed', async t => {
  const { path } = await scratch(t);
  // A directory at the record path is present but unreadable: the read fails
  // for reasons other than absence, so removal must leave the entry alone.
  await mkdir(path, { recursive: true });
  assert.equal(await removeDiscovery(path, instanceId), false);
  assert.equal(await removeDiscovery(path, 'someone-else'), false);
  assert.equal((await stat(path)).isDirectory(), true, 'the unreadable entry still exists');
});

test('liveness reads the pid table without signalling', () => {
  assert.equal(isProcessAlive(process.pid), true);
  assert.equal(isProcessAlive(0), false);
  assert.equal(isProcessAlive('123'), false);
  assert.equal(isProcessAlive(1e9), false, 'no such process');
});

test('the owner probe needs a matching instance behind the secret', async t => {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.headers.authorization ?? '');
    if (req.headers.authorization !== `Bearer ${secret}`) {
      res.writeHead(401).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ instanceId }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const live = { ...record, controlPort: server.address().port };

  assert.equal(await probeOwner(live), true);
  assert.equal(await probeOwner({ ...live, secret: 'x'.repeat(43) }), false, 'wrong secret');
  assert.equal(await probeOwner({ ...live, instanceId: 'other-instance' }), false, 'wrong instance');
  assert.equal(await probeOwner({ ...live, controlPort: 1 }), false, 'nothing listening');
  assert.equal(await probeOwner(null), false);
  assert.ok(seen.length >= 3);
});

test('failure messages name the endpoint, the code and the recorded owner', () => {
  const endpoint = { host: '192.0.2.10', port: 9898 };
  const served = describeFailure(new EndpointBusyError('192.0.2.10', 9898, { pid: 4242, alive: true, answers: true }), endpoint);
  assert.match(served, /192\.0\.2\.10:9898/);
  assert.match(served, /EADDRINUSE/);
  assert.match(served, /pid 4242/);
  assert.match(served, /already served by another Pi session/);
  assert.match(served, /\/canvas-lan:status/);

  const silent = describeFailure(new EndpointBusyError('192.0.2.10', 9898, { pid: 4242, alive: true, answers: false }), endpoint);
  assert.match(silent, /does not answer/);

  const stale = describeFailure(new EndpointBusyError('192.0.2.10', 9898, { pid: 4242, alive: false, answers: false }), endpoint);
  assert.match(stale, /no longer running/);

  const foreign = describeFailure(new EndpointBusyError('192.0.2.10', 9898, null), endpoint);
  assert.match(foreign, /already in use by another program/);

  const denied = describeFailure(Object.assign(new Error('denied'), { code: 'EACCES' }), endpoint);
  assert.match(denied, /EACCES/);
  assert.match(denied, /192\.0\.2\.10:9898/);
  assert.doesNotMatch(denied + served + silent + stale + foreign, new RegExp(secret), 'the secret is never echoed');

  assert.equal(describeFailure(new TypeError('IP must be a concrete unicast address.')), 'IP must be a concrete unicast address.');
  assert.match(describeFailure(new Error('boom')), /the configured endpoint/);
});

test('a symlink at the record path itself is replaced, never written through', async t => {
  const { dir, path } = await scratch(t);
  const victim = join(dir, 'victim.txt');
  await writeFile(victim, 'keep');
  await symlink(victim, path);
  await writeDiscovery(path, record);
  assert.equal(await readFile(victim, 'utf8'), 'keep');
  assert.equal((await stat(path)).isFile(), true);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test('a throw after the temp file exists leaves no temp and no partial record', async t => {
  const { dir, path } = await scratch(t);
  await writeDiscovery(path, record);
  const before = await readFile(path, 'utf8');
  const blocked = join(dir, 'blocked.json');
  await mkdir(blocked); // renaming onto a directory fails
  await assert.rejects(writeDiscovery(blocked, record));
  assert.deepEqual((await readdir(dir)).filter(name => name.endsWith('.tmp')), []);
  assert.equal(await readFile(path, 'utf8'), before);
});

test('liveness treats EPERM as alive and only ever sends signal 0', () => {
  const signals = [];
  const original = process.kill;
  process.kill = (_pid, signal) => {
    signals.push(signal);
    throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
  };
  try {
    assert.equal(isProcessAlive(1234), true);
  } finally {
    process.kill = original;
  }
  assert.deepEqual(signals, [0], 'liveness never signals the inspected process');
});
