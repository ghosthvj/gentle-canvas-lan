import { mkdir, readFile, rename, open, chmod, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

// The record is how a session discovers the sibling that already owns the LAN
// endpoint. Every field it drives a connection with is validated before use: the
// control port decides where a probe connects, and the secret decides what the
// owner accepts.
const VERSION = 1;
export const INSTANCE_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
export const SECRET_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
const PROBE_TIMEOUT_MS = 1000;

export const defaultDiscoveryPath = (env = process.env) =>
  join(env.XDG_CONFIG_HOME ?? join(env.HOME ?? homedir(), '.config'), 'gentle-canvas-lan', 'lan-proxy.json');

const normalize = value => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.version !== VERSION) return null;
  if (!Number.isInteger(value.pid) || value.pid < 1) return null;
  if (typeof value.ip !== 'string' || !value.ip) return null;
  for (const key of ['port', 'controlPort']) {
    if (!Number.isInteger(value[key]) || value[key] < 1 || value[key] > 65535) return null;
  }
  if (typeof value.instanceId !== 'string' || !INSTANCE_ID_PATTERN.test(value.instanceId)) return null;
  if (typeof value.secret !== 'string' || !SECRET_PATTERN.test(value.secret)) return null;
  return Object.freeze({
    version: VERSION,
    instanceId: value.instanceId,
    pid: value.pid,
    ip: value.ip,
    port: value.port,
    controlPort: value.controlPort,
    secret: value.secret,
    startedAt: typeof value.startedAt === 'string' ? value.startedAt : null,
  });
};

/** The owner's record. A missing, malformed or future-version file behaves as absent. */
export async function readDiscovery(path = defaultDiscoveryPath()) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  let parsed;
  try { parsed = JSON.parse(text); } catch { return null; }
  return normalize(parsed);
}

/** Publish the record atomically: exclusive temp file, user-only mode, rename. */
export async function writeDiscovery(path, values = {}) {
  const record = normalize({ ...values, version: VERSION });
  if (!record) throw new TypeError('Discovery record is incomplete.');
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  const attempt = async () => {
    // 'wx' refuses to create through a pre-planted symlink or leftover temp file.
    let handle;
    try {
      handle = await open(temporary, 'wx', 0o600);
      await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`);
      await handle.close();
      handle = undefined;
      await chmod(temporary, 0o600); // Mode is a request with 'wx'; enforce it after creation.
      await rename(temporary, path);
    } catch (error) {
      if (handle) await handle.close().catch(() => {});
      await unlink(temporary).catch(() => {}); // unlink never follows a symlink
      throw error;
    }
  };
  try {
    await attempt();
  } catch (error) {
    // A temp file left behind by a crashed write of this same pid would block the
    // exclusive create forever. It is ours by naming convention, and unlinking it
    // still never writes through a symlink, so retry exactly once.
    if (error.code !== 'EEXIST') throw error;
    await attempt();
  }
  return record;
}

/** Remove only our own record: a newer owner must never lose its file. */
export async function removeDiscovery(path, instanceId) {
  // A record that exists but cannot be read (permissions, IO error) is not ours
  // to destroy: absence here is never proven, so the safe answer is no removal.
  let record;
  try {
    record = await readDiscovery(path);
  } catch {
    return false;
  }
  if (record && record.instanceId !== instanceId) return false;
  try {
    await unlink(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

/** `kill(pid, 0)` proves liveness without signalling; EPERM still means it exists. */
export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** Ask the recorded control plane whether it is still the owner it claims to be. */
export async function probeOwner(record, { timeoutMs = PROBE_TIMEOUT_MS, fetchImpl = fetch } = {}) {
  if (!record) return false;
  try {
    const response = await fetchImpl(`http://127.0.0.1:${record.controlPort}/health`, {
      headers: { authorization: `Bearer ${record.secret}` },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return false;
    const body = await response.json().catch(() => null);
    return body?.instanceId === record.instanceId;
  } catch {
    return false;
  }
}

/**
 * A busy endpoint that is not a failure to explain away: it keeps the bind error's
 * `code` so existing callers keep working, and carries what classification learned.
 */
export class EndpointBusyError extends Error {
  constructor(host, port, owner = null) {
    super(`LAN endpoint ${host}:${port} is already in use.`);
    this.name = 'EndpointBusyError';
    this.code = 'EADDRINUSE';
    this.address = `${host}:${port}`;
    this.owner = owner;
  }
}

const endpointLabel = endpoint => (endpoint ? `${endpoint.host}:${endpoint.port}` : 'the configured endpoint');

/**
 * Turn a start failure into something actionable. Config errors are already
 * sanitized by the config module and pass through; everything else names the code
 * and the endpoint, because a generic sentence told nobody what happened.
 */
export function describeFailure(error, endpoint = null, action = 'start the LAN canvas proxy') {
  if (error instanceof TypeError) return error.message;
  const address = endpointLabel(endpoint);
  const code = typeof error?.code === 'string' ? error.code : null;
  const owner = error?.owner ?? null;
  const head = `Could not ${action}: `;
  if (code === 'EADDRINUSE') {
    if (owner?.pid && owner.alive && owner.answers) {
      return `${head}EADDRINUSE for ${address} — already served by another Pi session (pid ${owner.pid}). `
        + 'Run /canvas-lan:status to see it, or pick another port in /canvas-lan:setup.';
    }
    if (owner?.pid && owner.alive) {
      return `${head}EADDRINUSE for ${address} — the ownership record points at pid ${owner.pid}, `
        + 'which is running but does not answer on its control port. Close it or pick another port in /canvas-lan:setup.';
    }
    if (owner?.pid) {
      return `${head}EADDRINUSE for ${address} — the ownership record points at pid ${owner.pid}, `
        + 'which is no longer running. Close the program holding the port or pick another port in /canvas-lan:setup.';
    }
    return `${head}EADDRINUSE for ${address} — already in use by another program. Pick another port in /canvas-lan:setup.`;
  }
  return `${head}${address} reported ${code ?? 'an unknown error'}.`;
}
