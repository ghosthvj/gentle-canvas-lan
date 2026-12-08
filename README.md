# Gentle Canvas LAN

Open the Gentle Design canvas from your phone or laptop on the same network while
[Gentle Shell](https://github.com/Gentleman-Programming/gentle-shell) runs on a headless machine.
No tunnels, no Tailscale, one stable address.

<p align="center">
  <img src="docs/assets/canvas-lan-card.png" alt="The Canvas LAN card in the Gentle Shell sidebar" width="430">
</p>

## What it does

- Keeps **one fixed LAN address** for a canvas whose real port and token change every time you reopen it.
- Shares that address between **concurrent Pi sessions**. The first session owns the listener and the other sessions attach to it, so a second design stays reachable instead of failing to bind.
- Gives **every live canvas its own short link** (`http://LAN_IP:PORT/s/<16-hex>`) in the sidebar card, and lists what is live at `http://LAN_IP:PORT/`. A link belongs to the canvas, not to the process serving it, so it survives another session taking the endpoint over and never fights with a sibling over one link. The full tokenized URL is still printed by `/canvas-lan:status` and in tool output.
- Proxies the canvas over the LAN with guarded upstream forwarding: exact Host/Origin rules, token paths, SSE streaming, and no forwarded-header trust.
- **Never advertises a dead link.** The registration is probed before a link is shown, and an attached registration is held by a lease that lapses if its session stops renewing; either way a canvas that stopped answering is revoked.
- **Explains an empty port.** With nothing live, a request shows a short page saying the canvas is not running instead of a bare `Bad Gateway`.

## Requirements

- [Gentle Shell](https://github.com/Gentleman-Programming/gentle-shell) (`gentle-pi`) and Node.js 22+.
- Gentle Design running in that session — the canvas it serves locally is what gets exposed.
- The other device on the same trusted network.

## Install

```sh
pi install npm:@ghosthvj/gentle-canvas-lan
```

From a git checkout instead:

```sh
pi install git:github.com/ghosthvj/gentle-canvas-lan
```

To try it once without touching your settings: `pi -e npm:@ghosthvj/gentle-canvas-lan`.

## Configure

Run `/canvas-lan:setup`.

<p align="center">
  <img src="docs/assets/canvas-lan-setup.png" alt="The Canvas LAN setup modal with IP, port and public origin fields" width="520">
</p>

It writes `~/.config/gentle-canvas-lan/config.json` (mode `0600`, atomic replace) and rebuilds the proxy. The two optional caps can also be saved there as plain JSON keys, e.g. `{ "ip": "192.168.1.20", "port": "34316", "maxBodyBytes": "10485760" }`.

| Setting | Environment variable | Notes |
| --- | --- | --- |
| Bind IP | `GENTLE_CANVAS_LAN_IP` | Required. A concrete IPv4/IPv6 address of this host, never `0.0.0.0`, `::` or a hostname. |
| Port | `GENTLE_CANVAS_LAN_PORT` | Defaults to `34316`. |
| Public origin | `GENTLE_CANVAS_LAN_PUBLIC_ORIGIN` | Optional exact `http(s)://host[:port]` origin when a reverse proxy terminates TLS. |
| Max body size | `GENTLE_CANVAS_LAN_MAX_BODY_BYTES` | Optional cap in bytes for request bodies forwarded to the canvas. Defaults to `52428800` (50 MB). |
| Max connections | `GENTLE_CANVAS_LAN_MAX_CONNECTIONS` | Optional cap on concurrent client connections. Defaults to `64`. |
| Lease TTL | `GENTLE_CANVAS_LAN_LEASE_TTL_MS` | How long an attached session's registration survives without a renewal, in milliseconds. Defaults to `30000`. |
| Lease renewal | `GENTLE_CANVAS_LAN_LEASE_RENEW_MS` | How often an attached session renews its lease. Clamped below the TTL. Defaults to `3000`. |

Environment variables win per key over saved values.

## Commands

<table>
<thead>
<tr><th width="230" align="left">Command</th><th align="left">What it does</th></tr>
</thead>
<tbody>
<tr><td width="230"><code>/canvas-lan:setup</code></td><td>Configure the bind IP, port and optional public origin.</td></tr>
<tr><td width="230"><code>/canvas-lan:start</code></td><td>Enable the listener. The card appears only while the registered canvas answers.</td></tr>
<tr><td width="230"><code>/canvas-lan:status</code></td><td>Show the effective IP and port with their source (<code>env</code>/<code>saved</code>), the listener state and the current LAN link.</td></tr>
<tr><td width="230"><code>/canvas-lan:stop</code></td><td>Stop listening. Opening a design or running <code>/canvas-lan:start</code> starts it again.</td></tr>
</tbody>
</table>

In the TUI, command results and errors stay in the transcript instead of the one-line status slot that the next notification would replace.

## Troubleshooting

- **The card disappeared after `/reload`.** Reopen the design in Pi and use the new LAN link. `/canvas-lan:start` starts the proxy, not the design canvas.
- **The browser shows "Gentle Design canvas is not running".** The port is still reserved but the local canvas stopped. Open a design in Gentle Shell and reload the page.
- **No card, and `status` says the proxy is running with no URL.** There is no live canvas registration yet; opening a design registers it and starts the listener.
- **Port already in use.** The endpoint belongs to whichever Pi process bound it first. `/canvas-lan:status` says whether this session is the owner or a client of another Pi process, and a client's canvas is served through the owner. To change the port, run `/canvas-lan:setup` in the owning session; a client refuses, because changing it there would not move the endpoint. A conflict with a program that is not Pi is reported with its code and address, and never kills the other process.
- **`status` warns the ownership record could not be written.** The session still serves its own canvas, but other sessions cannot discover it to attach. The record lives beside the settings file, so check that the configuration directory is writable.

## Security

Traffic is plain HTTP and there is no authentication. Tokenized URLs and the short link are **capabilities**: anyone on your network who has one can view the canvas and send comments to the agent. The index at `GET /` lists every live canvas and its short link to anyone who can reach the port, so it hands out the capabilities that the token path otherwise requires you to know. That is what makes it useful on a shared machine and what makes it a liability on an untrusted network: keep the listener on devices you trust. Use it only on a trusted network, never forward the port to the internet, and stop the listener when you are done.

## Docs

- [`docs/multi-session.md`](docs/multi-session.md) — how two sessions share one endpoint.


[Configuration](docs/configuration.md) · [Public origin trust](docs/public-origin.md) · [Proxy](docs/proxy.md) · [Controller](docs/controller.md) · [Sidebar adapter](docs/sidebar-adapter.md) · [Card](docs/lan-panel.md) · [Changelog](CHANGELOG.md)

## License

MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for the upstream attribution.

<p align="center">
  <a href="https://github.com/Gentleman-Programming/gentle-ai">
    <img width="220" src="https://raw.githubusercontent.com/Gentleman-Programming/gentle-ai/main/docs/assets/brand/built-with-gentle-ai.png" alt="Built with Gentle-AI">
  </a>
</p>
