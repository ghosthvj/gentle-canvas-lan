import { randomBytes } from 'node:crypto';
import { createCanvasRegistry } from './config.js';
import { createCanvasProxy } from './proxy.js';
import { canvasCode, createControlPlane, registerCanvas, renewCanvas, unregisterCanvas } from './control.js';
import {
  defaultDiscoveryPath, EndpointBusyError, isProcessAlive, probeOwner,
  readDiscovery, removeDiscovery, writeDiscovery,
} from './discovery.js';

// Any HTTP answer proves the local canvas server is alive; only a refused
// connection or a timeout means an advertised link would now fail. A dead
// loopback port refuses instantly, so the timeout only guards a hung server and
// stays generous to avoid revoking a live-but-busy canvas.
const probeCanvasLiveness = async url => {
  try {
    const response = await fetch(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(1500) });
    try { await response.body?.cancel(); } catch {}
    return true;
  } catch {
    return false;
  }
};

/**
 * Session-scoped controller. A session is either the endpoint's owner or a
 * client behind a sibling owner; stop invalidates starts immediately, before
 * queueing cleanup.
 */
export function createController({ config, createProxy = createCanvasProxy, probeCanvas = probeCanvasLiveness,
  discoveryPath = defaultDiscoveryPath(), isAlive = isProcessAlive, probeRecord = probeOwner,
  fetchImpl = fetch, createControl = createControlPlane, maxRegistrations }) {
  const registry = createCanvasRegistry();
  // Short capability for the canvas this session serves. It is derived from the
  // canvas token, not minted per process: a rotated canvas gets its own link
  // instead of inheriting one that pointed at the canvas it replaced, and the link
  // survives a handover to another session serving the same canvas.
  let shortCode = canvasCode(randomBytes(8).toString('hex'));
  // Per-process identity: the record an owner publishes and the identity a
  // client presents to the owner's control plane are the same session marker.
  const instanceId = randomBytes(12).toString('base64url');
  // Owner capability: only this process knows the secret it publishes to the
  // discovery record; the control plane authenticates every route with it.
  const secret = randomBytes(32).toString('base64url');
  let proxy = null;
  let control = null;
  let client = null;
  let lease = null;
  // Publishing the record is what makes this session discoverable as an owner.
  // When it fails the session still serves, so the state has to be reportable.
  let published = false;
  let owning = false;
  let enabled = true;
  let disposed = false;
  let generation = 0;
  let tail = Promise.resolve();

  const enqueue = work => {
    const next = tail.then(work);
    tail = next.catch(() => {}); // A bind failure must not poison subsequent explicit starts.
    return next;
  };
  const status = () => {
    const current = registry.current;
    const local = current && new URL(current.url);
    if (client) {
      // A client owns no listener: its LAN link is the owner's answer, built
      // from what the control plane minted at registration time.
      return {
        running: true, enabled: enabled && !disposed,
        role: 'client',
        port: null,
        ownerPid: client.record?.pid ?? null,
        canvases: null,
        published: false,
        localUrl: current?.url ?? null,
        lanUrl: client.lanUrl ?? null,
        shortUrl: client.shortUrl ?? null,
      };
    }
    return {
      running: owning, enabled: enabled && !disposed,
      // A session either owns the endpoint or has no LAN access of its own.
      role: owning ? 'owner' : null,
      port: owning ? proxy.port : null,
      ownerPid: null,
      // The owner's own canvas lives in the proxy target, not on the control
      // plane's book, so it has to be counted here or the readout is short by one.
      canvases: owning ? (current ? 1 : 0) + (typeof control?.entries === 'function' ? control.entries().length : 0) : null,
      published,
      localUrl: current?.url ?? null,
      lanUrl: owning && local ? `${config.publicOrigin}${local.pathname}${local.search}` : null,
      shortUrl: owning && current ? `${config.publicOrigin}/s/${shortCode}` : null,
    };
  };
  // The owner admits a registration as a lease, so the client has to keep it
  // alive. A renewal that failed is only a suspicion: the owner answers its own
  // health route, so one loopback probe replaces the blind interval that used to
  // be spent waiting for a second miss.
  const stopLease = () => {
    if (lease) { clearInterval(lease); lease = null; }
  };
  // Recovery delays are capped, not capped in count: a session that lost the bind
  // must never become a LAN-less process waiting for a human, and another session
  // winning the endpoint is an ordinary outcome this loop resolves by attaching.
  const RECOVERY_DELAYS = [250, 500, 1000, 2000, 5000];
  const pause = ms => new Promise(resolve => { const timer = setTimeout(resolve, ms); timer.unref?.(); });
  // One recovery loop per generation: an overlapping lease tick may detach again
  // while a probe is in flight, and two loops would fight over the same port. The
  // guard names the generation it recovers, never the session, so a loop still
  // sleeping under a generation that was stopped and reopened cannot silence the
  // loop the new generation needs.
  let recovering = null;
  const recover = async ticket => {
    if (recovering === ticket) return;
    recovering = ticket;
    try {
      for (let attempt = 0; enabled && !disposed && ticket === generation; attempt++) {
        const state = await ensure(ticket).catch(() => null);
        if (state?.running) return;
        await pause(RECOVERY_DELAYS[Math.min(attempt, RECOVERY_DELAYS.length - 1)]);
      }
    } finally {
      if (recovering === ticket) recovering = null;
    }
  };
  const startLease = attached => {
    stopLease();
    if (!attached?.canvasId || !attached.record) return;
    const ttl = config.leaseTtlMs ?? 30000;
    const every = Math.max(25, Math.min(config.leaseRenewMs ?? 3000, Math.floor(ttl / 2)));
    let hiccups = 0;
    lease = setInterval(() => {
      void renewCanvas(attached.record, attached.canvasId, instanceId, { fetchImpl })
        .then(ok => ok, () => false)
        .then(async ok => {
          if (ok) { hiccups = 0; return; }
          // A renewal can fail for a bucket limit, a timeout or a busy loopback
          // socket while the owner is perfectly alive. Witness it instead of
          // counting: an owner that answers health is never declared gone.
          if (!await probeRecord(attached.record).catch(() => false)) return detach(attached);
          // An answering owner still revokes a registration nobody renews, so a
          // lease that keeps failing cannot be waited on: two confirmed hiccups is
          // the point to put the registration back instead of advertising a link
          // the owner is about to drop. One hiccup never costs a re-registration.
          if (++hiccups < 2) return;
          hiccups = 0;
          if (!await restoreRegistration()) detach(attached);
        });
    }, every);
    lease.unref?.();
  };
  // A detach is only ever the death of *this* registration: a rotation that
  // replaced it while the tick was in flight already owns a fresh lease.
  const detach = attached => {
    if (!client || client.canvasId !== attached.canvasId) return;
    stopLease();
    // Stop advertising a registration nobody renews, then try to take the
    // endpoint over ourselves. A refused bind is retried rather than swallowed:
    // the sibling that won the race is attached to on the next attempt, and a
    // foreign listener is waited out until it lets go.
    client = null;
    if (enabled && !disposed) void recover(generation);
  };
  // A lease the owner no longer holds cannot be renewed back to life: the book is
  // the authority, so the client registers again. The same instance replaces its
  // own entry, so nothing is displaced and the canvas keeps the link it had.
  const restoreRegistration = async () => {
    const attached = client;
    if (!attached?.canvasId || !attached.record) return false;
    try {
      const answer = await registerCanvas(attached.record, attached.registeredUrl, instanceId, { fetchImpl });
      // A stop or a rotation that landed while this was pending wins: the
      // registration just committed is withdrawn instead of advertised by nobody.
      if (!client || client.canvasId !== attached.canvasId || !enabled || disposed) {
        await unregisterCanvas(attached.record, answer.canvasId, instanceId, { fetchImpl }).catch(() => {});
        return false;
      }
      client = { ...attached, ...answer };
      startLease(client);
      return true;
    } catch {
      return false;
    }
  };
  // Client detach is best-effort: an owner that already lost this session must
  // not fail the caller's stop, and the lease reaper covers the silent-death case
  // anyway. Record removal gets the same tolerance: a
  // directory whose permissions changed under a live session must not cost
  // the release of the listeners. Listener stops are the opposite: a genuine
  // stop failure surfaces, but only after every release step has been
  // attempted, so no earlier failure can strand a listener, a record or a
  // registration past the caller's stop.
  const closeAll = async () => {
    stopLease();
    const attached = client;
    client = null;
    if (attached?.canvasId) {
      await unregisterCanvas(attached.record, attached.canvasId, instanceId, { fetchImpl }).catch(() => {});
    }
    let stopFailure = null;
    const surface = error => { stopFailure ??= error; };
    const nextControl = control;
    control = null;
    published = false;
    if (nextControl) await nextControl.stop().catch(surface);
    // Remove only our own record; a newer owner must never lose its file.
    await removeDiscovery(discoveryPath, instanceId).catch(() => {});
    const current = proxy;
    proxy = null;
    owning = false;
    if (current) await current.stop().catch(surface);
    if (stopFailure) throw stopFailure;
  };
  // A busy port is not automatically a failure to hide behind a generic message:
  // classify it so the notice can name the endpoint and its owner. Classification
  // is advisory and never replaces the bind error with a guess.
  const classifyOwner = async () => {
    let owner = null;
    try {
      const record = await readDiscovery(discoveryPath);
      if (record && record.ip === config.host && record.port === config.port) {
        const alive = isAlive(record.pid);
        // S8: a record whose pid is verifiably dead is stale, so it is withdrawn
        // here rather than left to mislead the next session. A live pid is never
        // touched, and no process is ever signalled to find this out.
        if (!alive) await removeDiscovery(discoveryPath, record.instanceId).catch(() => {});
        owner = { record, pid: record.pid, alive, answers: alive ? await probeRecord(record) : false };
      }
    } catch { owner = null; }
    return owner;
  };
  const classify = async error => {
    if (error?.code !== 'EADDRINUSE') return error;
    const owner = await classifyOwner();
    return new EndpointBusyError(config.host, config.port, owner &&
      { pid: owner.pid, alive: owner.alive, answers: owner.answers });
  };
  // A live sibling that answers its control plane takes this session as a
  // client instead of letting the session die with a busy-port error.
  const becomeClient = async record => {
    try {
      const current = registry.current;
      const answer = current ? await registerCanvas(record, current.url, instanceId, { fetchImpl }) : null;
      client = {
        record,
        ...(answer ?? { canvasId: null, lanUrl: null, shortUrl: null }),
        registeredUrl: current?.url ?? null,
      };
      startLease(client);
      return true;
    } catch {
      client = null;
      return false;
    }
  };
  // Publish step by step so a halfway failure never leaves a listener or a
  // record dangling: control listener first, record second, commit last.
  const becomeOwner = async bound => {
    let nextControl = null;
    try {
      nextControl = createControl({
        secret, instanceId, publicOrigin: config.publicOrigin,
        ...(maxRegistrations !== undefined ? { maxRegistrations } : {}),
        ...(config.leaseTtlMs !== undefined ? { leaseTtlMs: config.leaseTtlMs } : {}),
        admit: entry => { bound.addGuest(entry); },
        release: entry => { bound.removeGuest(entry.token); },
        taken: token => bound.hasTarget(token),
      });
      await nextControl.start();
      try {
        // Publishing is what turns "another program" into a sibling session:
        // without the record every real user is refused, so it is always wired.
        // It is not fatal, though: a configuration directory the session can
        // serve but not write to (the same tolerance the settings loader
        // applies) still leaves this session a working LAN endpoint. Sibling
        // attach then degrades back to the classified busy failure instead of a
        // half-published identity.
        await writeDiscovery(discoveryPath, {
          instanceId, pid: process.pid,
          ip: config.host, port: bound.port,
          controlPort: nextControl.port, secret,
          startedAt: new Date().toISOString(),
        });
        control = nextControl;
        published = true;
      } catch {
        await nextControl.stop().catch(() => {});
      }
    } catch (error) {
      if (nextControl) await nextControl.stop().catch(() => {});
      throw error;
    }
  };
  const ensure = ticket => enqueue(async () => {
    if (disposed || !enabled || ticket !== generation) return status();
    if (client) {
      // Re-register whenever this session opened a different canvas behind the
      // same owner; registration is per instance on the owner's book.
      const current = registry.current;
      if (current && current.url !== client.registeredUrl) {
        const answer = await registerCanvas(client.record, current.url, instanceId, { fetchImpl });
        // Registration is asynchronous too: a stop that landed while it was
        // pending must win, exactly like the owner path below. The rotation it
        // just committed is withdrawn so the owner does not keep an entry this
        // session will never advertise.
        if (disposed || !enabled || ticket !== generation) {
          await unregisterCanvas(client.record, answer.canvasId, instanceId, { fetchImpl }).catch(() => {});
          // Every one of those conditions means a stop was requested, so this
          // session must stop looking live immediately rather than after the
          // queued cleanup drains.
          client = null;
          return status();
        }
        client = { ...client, ...answer, registeredUrl: current.url };
        startLease(client);
      }
      return status();
    }
    if (owning && proxy) return status();
    const next = createProxy({ ...config });
    next.setTarget(registry.current, shortCode);
    proxy = next;
    try {
      await next.start();
      if (disposed || !enabled || ticket !== generation) {
        await closeAll();
      } else {
        await becomeOwner(next);
        // Ownership setup is asynchronous: a stop or shutdown that landed
        // during control startup or record publication must still win, so the
        // ticket is rechecked before ownership is committed.
        if (disposed || !enabled || ticket !== generation) {
          await closeAll();
          return status();
        }
        owning = true;
      }
    } catch (error) {
      if (error?.code === 'EADDRINUSE' && !disposed && enabled && ticket === generation) {
        // One probe decides both the classification and the attach attempt, so a
        // dying owner is never asked twice and a live one is never asked at all
        // beyond its control plane.
        const owner = await classifyOwner();
        if (owner?.alive && owner.answers && await becomeClient(owner.record)) {
          if (disposed || !enabled || ticket !== generation) {
            await closeAll(); // Unregister before the queued close runs.
            return status();
          }
          return status();
        }
        if (disposed || !enabled || ticket !== generation) { await closeAll(); return status(); }
        await closeAll();
        throw new EndpointBusyError(config.host, config.port, owner &&
          { pid: owner.pid, alive: owner.alive, answers: owner.answers });
      }
      await closeAll();
      throw await classify(error);
    }
    return status();
  });

  return {
    status,
    start() {
      if (disposed) return Promise.resolve(status());
      enabled = true;
      return ensure(generation);
    },
    async openCanvas(url, { enable = false } = {}) {
      if (disposed) return status();
      const target = registry.register(url);
      if (enable) enabled = true;
      shortCode = canvasCode(target.token);
      proxy?.setTarget(target, shortCode);
      return enabled ? ensure(generation) : status();
    },
    async checkCanvas() {
      const current = registry.current;
      if (!current || disposed) return false;
      if (await probeCanvas(current.url)) return true;
      // A registration only means "the canvas answered once". Never keep
      // advertising a link that forwards to a dead local server.
      if (registry.current === current) {
        registry.clear();
        proxy?.setTarget(null);
        // A client's LAN link points at this local canvas. Once the canvas is
        // known dead, advertising the link is a lie, and dropping it only here
        // would leave the owner forwarding to a dead loopback target until the
        // lease lapses — so the registration is withdrawn from the owner too.
        if (client && client.registeredUrl === current.url) {
          const attached = client;
          stopLease();
          client = null;
          if (attached.canvasId) {
            await unregisterCanvas(attached.record, attached.canvasId, instanceId, { fetchImpl }).catch(() => {});
          }
        }
      }
      return false;
    },
    async clearCanvas() {
      registry.clear();
      proxy?.setTarget(null);
      // The design-stop path: this session's local canvas is gone, so the owner
      // must stop forwarding to it now. Leaving the registration behind keeps it
      // advertised and renewing a link that cannot work.
      stopLease();
      const attached = client;
      client = null;
      if (attached?.canvasId) {
        await unregisterCanvas(attached.record, attached.canvasId, instanceId, { fetchImpl }).catch(() => {});
      }
    },
    stop() {
      enabled = false;
      generation++;
      return enqueue(async () => { await closeAll(); return status(); });
    },
    shutdown() {
      disposed = true;
      registry.clear();
      return this.stop();
    },
  };
}
