# Two sessions, one LAN endpoint

The canvas LAN endpoint is a per-machine singleton: one fixed `IP:PORT` from one
`config.json`. Two Pi sessions that both open a design therefore want the same
endpoint. Before this change the second one simply failed to bind and fell back to a
loopback link.

Now the first process **owns** it and later processes **attach** to that owner.

## Roles

```text
~/.config/gentle-canvas-lan/
├── config.json        settings, shared by every session (ip, port, publicOrigin)
└── lan-proxy.json     published by the OWNER only: instanceId, pid, ip, port,
                       controlPort, secret, startedAt
```

**Owner** — the process that bound the endpoint. It serves the data plane on the
configured address and a control plane on `127.0.0.1:<ephemeral>`, and publishes the
record.

**Client** — a process that could not bind because a live owner already had it. It
registers its canvas with that owner and serves nothing itself.

The control plane is loopback-only on purpose: a registration endpoint reachable from
the LAN would let any host on the network publish a target through the proxy.

## Control plane

| Route | Purpose |
| --- | --- |
| `GET /health` | Proves the recorded owner is still the owner it claims to be. |
| `POST /register` | Admits a canvas: loopback targets only, registry capped, a token held by another instance is refused. Answers `canvasId`, `token`, `lanUrl` and the short code it minted. |
| `POST /renew` | Extends a registration's lease. |
| `POST /unregister` | Withdraws it. |

Every route requires `authorization: Bearer <secret>` from the record, compared in
constant time **before** the body is parsed or anything happens. Rejections are plain
statuses that echo nothing: no URL, no token, no secret.

## Leases

A registration is a lease, not a fact. `GENTLE_CANVAS_LAN_LEASE_TTL_MS` (default
`30000`) is how long it survives without a renewal, and
`GENTLE_CANVAS_LAN_LEASE_RENEW_MS` (default `3000`, clamped below the TTL) is how often
the client renews.

When a lease lapses the owner releases the entry from the routing table, so forwarding,
the `/` index and the short code all stop at once. That is what handles a session that
dies without unregistering.

The owner's own canvas is not a leased registration and never expires.

A renewal that fails is a suspicion, not a verdict. The client asks the owner's own
`GET /health` on the control plane: an owner that answers keeps the registration, so a
hiccup (a timeout, a throttled address, a busy loopback socket) never detaches a live
session. An owner that does not answer is gone: the client stops advertising its link
and tries to take the endpoint over itself.

Taking the endpoint over is not a single attempt. If the bind is refused because
another session won the race, or because an unrelated program is holding the port, the
session retries with a capped backoff (250 ms to 5 s) and re-decides each time: a live
owner that has published its record is attached to, a freed port is taken over. A
machine running the endpoint therefore recovers on its own, without a command, at most
one renewal interval after the owner disappears. `stop` cancels the retries for good.

## Failure modes

| Situation | What happens |
| --- | --- |
| Second session, live owner | Attaches; both canvases serve through one listener, each with its own short code. |
| Record missing or for another address | The port belongs to something else. The notice names the error code and the address; nothing is killed and nothing is taken over. |
| Record present, pid dead or control plane silent | Reported as such, naming the pid. The record is removed only when that pid is verifiably dead. |
| Client stopped | Unregisters and leaves the owner serving. |
| Owner stopped, shut down or killed | The record is withdrawn (or proved stale), and a client that was attached takes the endpoint over on its own within about one renewal interval — no command, no restart. |
| Configuration directory not writable | The owner still serves its own canvas, `/canvas-lan:status` warns that the record could not be written, and other sessions cannot attach. |

## Exposure

`GET /` is unauthenticated by design and enumerates every live canvas with its short
link. Those links are capabilities: whoever can reach the port can see what is running
and follow a link to it. That is the point on a machine you control, and a reason to
keep the listener off untrusted networks.

## What this does not do

No TLS, no remote administration, no sharing across machines, no automatic port
selection. Nothing here kills or reaps another Pi process, and no request path takes
over a port that something else holds.
