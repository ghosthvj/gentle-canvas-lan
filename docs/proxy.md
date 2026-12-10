# Guarded canvas proxy

`src/proxy.js` provides a fixed, explicitly bound HTTP listener for one registered
loopback canvas. It uses Node builtins only: no discovery, no commands, no
configuration and no socket until `start()` is called.

## Interface

```js
const proxy = createCanvasProxy({ host, port, publicOrigin,
  maxBodyBytes?, maxConnections?, failureLimit?, failureWindowMs? });
proxy.setTarget({ origin, token, url? }, code?);
proxy.addGuest({ canvasId, instanceId, code, origin, token, url? });
proxy.removeGuest(token);
const actualPort = await proxy.start();
await proxy.stop();
```

`port` is the bound port, or `null` while stopped. Bind errors propagate without
selecting another port or killing another process; the controller serializes
start/stop.

`setTarget()` validates before replacing the current registration. The origin must be
exact IPv4 loopback HTTP with a port in `1`–`65535` (a canonical `http://127.0.0.1`
means port 80). Credentials, paths, queries, fragments and other hosts are rejected,
and tokens match `[A-Za-z0-9_-]{16,128}`. Invalid descriptors throw
`Invalid canvas target`. Changing the target, or setting `null`, closes active
streams; an equivalent registration leaves them running.

When a code is supplied with a registration, `GET /s/<code>` answers `302` to that
registration's canvas path without reaching upstream. **Codes are per canvas**, so
two live canvases keep two links: the code is derived from the canvas token, which makes
it independent of the process that serves it — the link a session advertised keeps
working when another session becomes the owner. It is released when the registration is
revoked or reaped. A missing or unknown code is `404`, no owner canvas is `502`, and only
`GET` redirects.

`GET /` answers a small HTML index of the live canvases — slug, age and short link —
with `cache-control: no-store` and a `default-src 'none'` policy. It is emitted from
this module as one string, the same way the explained `502` page is, because the
package has no frontend build. Every rendered field is HTML-escaped: a design slug
arrives from an upstream canvas path and is not ours to trust. It never redirects, it obeys the same `Host` gate as
every other request, and it shows only what a visitor could already follow: never the
upstream token and never anything about the control plane.

Forwarding selects its target by the token in the first path segment, so one listener
serves every registered canvas. The owner's own registration (`setTarget`) and the ones
attached by sibling sessions (`addGuest`) live in the same routing table, and a guest
can never take the owner's token.

## Request boundary

| Check | Policy | Failure |
| --- | --- | --- |
| Host | Exact host of `publicOrigin` | `421` |
| Registration | A trusted target is required | `502` page |
| Path | Raw first segment equals the token; no absolute form, traversal or backslash tricks | `404` |
| Origin | Exact public origin, except the reads below | `403` |
| Body size | Declared or streamed request bodies within `maxBodyBytes` (default 50 MB) | `413` |
| Upstream | Response headers within five seconds | `502` page |

Checks run in that order. Only `GET` may omit `Origin`. `Origin: null` is accepted
only for `files/...`, `system.html` and `assets/inspector.js`, and stays `null`
upstream; every other allowed request needs the exact public origin, which is
rewritten to the upstream origin. Methods, status codes and bodies stay
upstream-owned, including `405`/`Allow`.

Path checks decode each segment iteratively (up to five rounds) before accepting it,
so double-encoded dot segments such as `%252e%252e%252f` are rejected rather than
forwarded for the upstream server to decode again. Capability strings (the token
path prefix and the short code) are compared with `timingSafeEqual`.

Error responses carry only the table text plus a newline, with no request or target
details, and have no body on `HEAD`. The `502` is the exception: the port stays
reserved while the local canvas is gone, so a browser gets a short `text/html` page
saying the canvas is not running and how to bring it back.

The full token path, query, method and body are forwarded. `Host` is rewritten to the
upstream host. `Referer`, `Forwarded`, `X-Forwarded-*`, `X-Real-IP` and hop-by-hop
headers (including `Connection`-nominated fields) are stripped in both directions,
and no CORS permission is added. Only a CSP `frame-ancestors` directive that contains
the upstream origin gains the public origin; other directives are untouched,
including `frame-ancestors 'none'`.

## Streams and limits

Responses are piped without buffering. The header deadline is cleared once headers
arrive, so an idle SSE stream stays open. A client disconnect cancels the upstream
request; an upstream abort after the response started terminates it instead of
injecting an error body. When a response finishes while the client request body is
still streaming, the client request is destroyed so a late body cannot hold the
upstream open.

Concurrent client sockets above `maxConnections` (default 64) are destroyed before
request handling. Capability failures (wrong host, origin, token or short code) are
counted per client address; above `failureLimit` (default 30) within `failureWindowMs`
(default 60 s) the same rejection answers `429`. Legitimate requests are never
counted, so they are never throttled, and expired buckets recover without a restart.

An `https` public origin allows TLS termination in front of this listener: the
reverse proxy must forward that external `Host` and the browser's `Origin`. Forwarded
headers never establish trust, and this module serves HTTP only.

There is no authentication and sharing is not read-only. Keep capability URLs
private, restrict the listener to trusted devices and never expose it publicly.
