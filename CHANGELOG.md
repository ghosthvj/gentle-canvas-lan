# Changelog

## [0.2.1] - 2026-12-10

- **Losing the endpoint to another session no longer strands a session.** A client whose
  takeover bind was refused used to drop its registration, keep no listener and never
  retry: it stayed LAN-less until somebody ran a command. Takeover is now a recovery
  loop with capped backoff that attaches to the session that won the race, waits out a
  foreign listener and takes the endpoint over once the port frees.
- **The owner's death is noticed by evidence, not by a second blind wait.** A failed
  renewal now asks the owner's `/health` before anything is dropped: an answering owner
  keeps its registration through a hiccup, an owner that cannot answer detaches the
  client on the spot. The renewal default drops from 10 s to 3 s, so the endpoint is
  served again about one interval after the owner disappears instead of ~20 s later.

- **The short link belongs to the canvas, not to the session that minted it.** `/s/<code>`
  is now derived from the canvas token, so it keeps working when another session becomes
  the owner and reopening the same design no longer invalidates a link already shared.
  It is still one code per live canvas, still 16 hex characters, and still released when
  the registration is revoked or reaped.

## [0.2.0] - 2026-12-07

- **Concurrent Pi sessions share one LAN endpoint.** The first session to bind owns it
  and publishes a discovery record beside its settings; a later session finds that
  record, attaches as a client and gets a working LAN link instead of a busy-port
  failure. Attaching never displaces the owner's own canvas.
- **Breaking: the short link is per canvas, not per machine.** `/s/<code>` used to follow
  whichever canvas registered last, so with two sessions it could point at somebody
  else's design. Every live registration now gets its own code, stable for that
  registration and released with it. A card's link no longer survives reopening a
  design; the new link replaces it.
- New index page at `GET /` listing the live canvases: slug, age and link. It never
  redirects, is `no-store`, carries a `default-src 'none'` policy, escapes every
  slug it renders, and shows only what a visitor could already follow.
- Attached registrations are **leases** (30 s by default, renewed every 10 s). A session
  that dies without unregistering — `kill -9`, closed terminal — is reaped instead of
  being forwarded to forever. Configurable through `GENTLE_CANVAS_LAN_LEASE_TTL_MS` and
  `GENTLE_CANVAS_LAN_LEASE_RENEW_MS`.
- A busy endpoint now reports **why**: the error code, the address, and the Pi process
  that owns it, instead of "check the configured address and port".
- `/canvas-lan:status` reports the session's role (owner or client of a given pid), how
  many canvases are live, and warns when the ownership record could not be published.
- A client session refuses `/canvas-lan:setup`: the endpoint belongs to the owning
  process, so changing the port there would create a second truth about one machine.
- A dead local canvas detaches a client's registration immediately instead of leaving a
  link that no longer works, and a failed lease renewal after two misses drops the dead
  registration and tries to take the endpoint over.
- Fixed: wiring the discovery record made the test suites write into and delete the
  developer's real configuration; every suite now injects a temporary path.

## [0.1.3] - 2026-12-03

- Opening a design starts the LAN proxy even after `/canvas-lan:stop`.
  Listing or refreshing the current canvas does not restart a stopped proxy.
- If `/reload` removes the Canvas LAN card, reopen the design in Pi and use the
  new LAN link. `/canvas-lan:start` starts the proxy, not the local canvas.

## [0.1.2] - 2026-11-10

Security hardening of the LAN-exposed proxy, from the 2026-11 security audit
(issues #4–#9, PRs #10–#16).

- Path segments are decoded iteratively before validation, so double-encoded dot
  segments such as `%252e%252e%252f` are rejected instead of forwarded; capability
  strings (token path prefix, short code) are compared with `timingSafeEqual`.
- Request bodies forwarded upstream are capped (default 50 MB): declared
  `content-length` over the cap answers `413` before any upstream connection, and
  chunked bodies are cut at the cap while streaming. A client body still arriving
  after the response finished no longer holds the upstream request open. The cap
  is configurable via `GENTLE_CANVAS_LAN_MAX_BODY_BYTES`.
- Concurrent client connections are capped (default 64, configurable via
  `GENTLE_CANVAS_LAN_MAX_CONNECTIONS`); sockets beyond the cap are destroyed
  before request handling.
- Capability failures (wrong host, origin, token or short code) are counted per
  client address; past 30 within a 60 s window the same rejection answers `429`.
  Legitimate requests are never counted, so valid traffic is never throttled.
- Persisted settings write their temp file exclusively: a pre-planted symlink at
  the temp path now fails the save instead of being written through.
- A hostname public origin must resolve when settings are saved, and
  `/canvas-lan:status` reports where it points — the bind IP (direct exposure),
  another private address (reverse proxy), or a public address (warning).
  Reverse-proxy topologies keep working. See `docs/public-origin.md`.
- Docs: `README.md` gained the two cap variables, and `docs/configuration.md`,
  `docs/proxy.md` and the new `docs/public-origin.md` document the guards.

## [0.1.1] - 2026-11-09

- Changing the bind port no longer drops the registered canvas: saving the setup
  modal rebuilds the listener and replays the current canvas onto it, so the next
  `/canvas-lan:start` serves it instead of answering `502`.
- The stable short link is only reported while a canvas is registered.

## [0.1.0] - 2026-11-09

First published version.

- Fixed LAN listener for the Gentle Design canvas, with a stable short link that
  redirects to whichever canvas is currently registered.
- Canvas registrations are probed before a link is advertised; a dead canvas is
  revoked instead of being forwarded to. Requests with no live canvas get a short
  page that explains the canvas is not running, instead of a bare `502`.
- Setup modal: `esc` cancels on terminals that report extended key sequences
  (kitty, modifyOtherKeys), and the `save` / `next` / `cancel` hints are clickable
  with the shell's shared hover treatment.
- Command feedback is durable in the TUI: status readouts, command results and
  errors are appended to the transcript instead of the single-slot status line.
- Commands are registered in lifecycle order: `setup`, `start`, `status`, `stop`.
- Breaking (development only): the bind variable is now `GENTLE_CANVAS_LAN_IP`
  (`GENTLE_CANVAS_LAN_HOST` is no longer read) and the persisted settings key is
  `ip`; an existing `host` key is read once and rewritten on the next save.
- Terminal text measurement counts text-presentation pictographs as one cell,
  keeping framed panels aligned.
