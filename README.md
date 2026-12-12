# Dsh Remote

> End-to-end encrypted remote control for **DeepSeek Harness (dsh)** from any phone browser.
> Read conversation history, switch workspaces, pick models, and send streaming messages —
> every hop in between (relay, gateway, network) sees ciphertext only.

![license](https://img.shields.io/badge/license-MIT-blue) ![node](https://img.shields.io/badge/node-%3E%3D22.13-green) ![deps](https://img.shields.io/badge/runtime%20deps-3-brightgreen)

**[Live mobile page](https://chimven.github.io/chimven-dsh-remote/)** · [Companion article (zh)](https://chimven.github.io/post.html?slug=dsh-remote-control) · [中文说明](README.zh-CN.md) · [Architecture](docs/ARCHITECTURE.md) · [Security](docs/SECURITY.md) · [API notes](docs/dsh-api-notes.md)

---

## Why this exists

dsh ships a web UI, but it binds to `127.0.0.1` only, so a phone on the internet cannot reach it. The official IM plugin relays messages through a chat service rather than giving you the full client.

Dsh Remote takes the opposite approach: **the dsh plugin on your PC is the server**, and your phone browser talks to it directly. The fastest available path is chosen automatically; the public tunnel is only the fallback for when you are away from home:

```
① Same WiFi     phone ──HTTPS (self-signed)──> PC gateway ──> dsh     fastest, no public net needed
② P2P direct    phone ──WebRTC DataChannel (UDP)──> PC gateway ──> dsh   point-to-point; signaling uses the relay once
③ Public relay  phone ──WSS (ciphertext)──> tunnel ──WS (loopback)──> PC gateway ──> dsh   away-from-home fallback
```

All three paths carry the same encrypted envelopes — switching paths never affects pairing or features, only speed. GitHub Pages only hosts static HTML; all business logic and access to dsh live on your own machine. See [ARCHITECTURE.md](docs/ARCHITECTURE.md).

The session key is negotiated over ECDH (P-256) during pairing and never leaves the two endpoints, so even a tunnel operator who logs every packet learns nothing about your conversations.

---

## Features

- **Conversation history** — sessions grouped by workspace, full message history, with dsh system-injected messages filtered out
- **Workspace switching** — switch the active workspace; new sessions land in the right one
- **Model selection** — reads the model list from dsh config and selects a model
- **Reasoning effort** — per-model effort level written into the dsh config's `defaultEffort` (restart dsh to apply)
- **Full chat** — stream messages both ways, collapsible reasoning, token usage, Markdown and code blocks
- **Deliverables** — files presented in a session are listed by name and description
- **Connection state** — connected / reconnecting / PC offline, exponential backoff auto-reconnect
- **End-to-end encryption** — ECDH P-256 + HKDF-SHA256 + AES-256-GCM; a short-lived one-time code is negotiated automatically, never typed by the user
- **In-app QR scanner** — the phone page can open the camera and scan a pairing QR directly (jsQR loaded on demand; works under the page's CSP)
- **dsh sidebar panel** — a "远程连接" panel on the left sidebar shows the QR, the **PC address** and LAN address (with copy buttons), connection status and a **public-relay on/off switch** (away-from-home fallback) with red/amber/green status lamps. State is cached at module level so switching panels never flashes a false "disconnected".

### The phone page

A zero-dependency single file, `app/index.html` (922 KB, measured):

- **Fonts** — four faces embedded as data URIs: Anthropic Sans (115 KB), Anthropic Serif (161 KB), plus subsetted Noto Serif SC (157 KB) and Noto Sans SC (116 KB) for CJK. The whole font budget is 548 KB of the 922 KB.
- **Nothing is fetched** — grepping the file for absolute URLs finds only `127.0.0.1`/`localhost` placeholders and the SVG XML namespace. No CDN, no Google Fonts, no analytics.
- **Icon** — the official DeepSeek whale logo, rendered in black.
- **Brand** — the UI uses the full name "DeepSeek Harness".

The gateway also serves this page itself from `/` when it is bundled (see below), so pairing works with **no GitHub Pages at all** — page, API and WebSocket are all same-origin.

---

## How it works

### Pairing

1. Plugin starts → generates a one-time code (5-minute TTL) → builds a QR URL (tunnel host + PC public key)
2. Phone opens the page (by scanning or by entering the PC address) → the page fetches the current code from `GET /api/pair/code` automatically → WebCrypto generates an ECDH P-256 keypair → `POST /api/pair {code, clientPublic, clientId}`
3. PC validates the code, runs ECDH with its private key and the phone's public key, derives an AES-256 session key with HKDF-SHA256, and returns its public key
4. Both sides derive the same 32-byte session key (HKDF-SHA256 over the same ECDH point on the same curve)

A deliberate detail: the QR embeds only `h` (tunnel host) and `k` (PC public key) plus a cache-busting `v=2` — **no pairing code**. The page fetches the code live from `GET /api/pair/code` on that host, because codes expire after 5 minutes. A QR you scanned twenty minutes ago still pairs. (Older QRs carrying `p` are still accepted for compatibility.)

On the way back, `/api/pair` returns `serverPublic`, and the page compares it against the `k` it read from the QR — a mismatch (man-in-the-middle) **aborts the pairing** before any key is derived or stored. After a successful pairing the code is consumed and the plugin immediately rotates a fresh one.

### Requests and responses

Every WebSocket frame is an envelope `{v:1, iv, ct, tag}`:

```
phone seal ──> tunnel passthrough ──> PC open ──> whitelist check ──> call dsh ──> seal result ──> back ──> phone open
```

Requests are correlated by `id`: `{v:1, type:'req', id, method, params}` ↔ `{v:1, type:'res', id, ok, result}`.

### Streaming messages

The PC subscribes to `agent/assistant-stream` and `session/event`, filters by `agent.session.id`, merges text every 30 ms, and pushes `{v:1,type:'stream',id,frame:{kind:'text.delta',text}}`. On `turn/end` it sends the usage frame plus the final response. The phone appends deltas to the last assistant bubble with a blinking cursor.

### Reading history — three tiers, not one

dsh persists sessions as compressed blobs, and "fetch a conversation" means something different depending on which session you mean. The bridge therefore tries three sources in order:

| Tier | Source | Used for | Cost |
|---|---|---|---|
| 1 | `sessions.get(id).snapshotEvents()` | sessions live in the host's memory | cheapest; already in memory |
| 2 | `sessionQuery.readSurface()` | the live clone of the *currently streaming* session | medium; needs a live agent |
| 3 | `session.v4.jsonl.zstd` from disk | older sessions, decompressed with fzstd | most expensive; real decompression |

An **empty** tier-1 snapshot does not count as a hit — the reader falls through to the next tier instead of returning an empty history. The session-file index is cached in memory and invalidated on directory mtime, so repeated history reads don't rescan every workspace (measured: 2.6 s → 0.25 s, and messages actually appear). Tier 3 mirrors the dsh session-file format: the fzstd blob is decompressed line by line, then projected to `{role, text}`. That is also why `session.history` exists as a *separate* method rather than being folded into `session.list` — a list that silently decompressed every old session on every reconnect would be a latency bomb.

### HTTP and WebSocket routes

The gateway listens on `127.0.0.1:37891`:

| Route | Method | Purpose |
|---|---|---|
| `/api/health` | GET | liveness + connected client count |
| `/api/pair/code` | GET | current valid pairing code (shared with the sidebar, stable across polls) |
| `/api/status` | GET | code, QR data URL, public URL, connection state (used by the dsh sidebar panel); `?refresh=1` rotates the code |
| `/api/tunnel/status` | GET | tunnel on/off, reachability, public URL, provider |
| `/api/tunnel/start` | POST | start the public tunnel (used by the sidebar switch) |
| `/api/tunnel/stop` | POST | stop the public tunnel; preference persists across dsh restarts |
| `/api/pair` | POST | `{code, clientPublic, clientId}` → `{clientId, serverPublic}` |
| `/`, `/index.html` | GET | the bundled phone page, if present |
| `/ws` | WS upgrade | encrypted frame transport |

---

## The whitelist

The bridge is the only layer that can reach dsh internals. It exposes **exactly 11 methods**, and `invoke()` rejects anything else with `E_FORBIDDEN_METHOD`:

| Method | What it does |
|---|---|
| `status` | service version, session count, active workspace, whether command execution is on |
| `session.list` | sessions with workspaces and the active workspace id |
| `session.history` | full history for one session, capped by `maxHistoryMessages` |
| `session.new` | create a session in the active workspace |
| `session.archive` | archive a session |
| `session.prompt` | send a prompt and stream the reply |
| `session.cancel` | abort the in-flight prompt |
| `workspace.list` | list workspaces (last path segment only) |
| `workspace.switch` | switch the active workspace |
| `model.list` | model list from dsh config |
| `model.select` | select a model |

There is deliberately **no** shell, PTY, or environment-variable access, and no way to run code. The only file reads are dsh's own session history (see below).

A note on `canExecuteCommands`: it is *reported* by `status()`, but no method consults it to allow or deny anything — there is no command-execution path behind it to switch on. It stays `false` in `cordis.patch.yml`.

---

## Quick start

### 0. Try the UI without dsh (demo mode)

The fastest way to see the interface is the bundled mock server — pairing, E2E encryption, session switching and streaming are all real, only dsh itself is faked:

```bash
cd bridge && npm install && cd ..
node scripts/dev-server.mjs --port 37891
```

Open `http://127.0.0.1:37891/` — the demo page fetches its pairing info automatically; just click Connect. Demo mode provides 2 workspaces, 3 sessions and a canned streaming reply.

> Browsers only expose `crypto.subtle` on **HTTPS or localhost**. Reaching the gateway over plain HTTP on a LAN IP will fail to encrypt. The plugin now auto-generates a self-signed cert (with LAN IP SAN) and serves HTTPS on port `37892`; phones on the same WiFi probe and prefer it, bypassing the rate-limited tunnel. Trust the cert once in the phone browser; until then it falls back to the tunnel.

### Network requirements (important)

After pairing, the plugin attempts a **WebRTC P2P DataChannel** (UDP direct) so chat traffic flows phone↔PC without the tunnel; only SDP/ICE signaling (a few hundred bytes) uses the tunnel once.

**P2P requires outbound UDP and will NOT work on:**

- ❌ **Campus networks, corporate/enterprise LANs** (UDP blocked or P2P restricted)
- ❌ Many public WiFi networks (hotels, airports, cafés)
- ❌ Networks behind strict firewalls/proxies

**Recommended:** home broadband or a 4G/5G phone hotspot. Quick check: outbound UDP to `stun:stun.l.google.com:19302` must succeed.

When P2P is unavailable it **automatically falls back to WebSocket over the tunnel** — features keep working, just at tunnel speed. On the same WiFi, LAN HTTPS direct connection takes priority and needs no UDP P2P.

### 1. Install the bridge plugin

```bash
cd bridge
node bin/install.mjs --pages https://<user>.github.io/<repo>/
```

The installer will:

1. Generate the device identity and ECDH keypair at `~/.dsh/remote-bridge/device.json`
2. Register a `dependencies` entry (`link:` pointing at this project) in the profile's `package.json` — **this is what makes the plugin appear in the dsh plugin panel**
3. Append `dsh-remote-bridge` to `dsh.profile.bundles` — the only place dsh actually loads plugins from
4. Create a junction symlink in `node_modules` so edits take effect without reinstalling
5. Print a sample QR link

Equivalent manual command: `dsh plugin --profile desktop add "link:<project>/bridge"`, then add the bundles entry yourself.

Uninstall with `node bin/uninstall.mjs` (removes the dependency entry, the bundles entry, the symlink and the old patch block).

**Why `link:`** — with a link install the plugin panel lists `dsh-remote-bridge` and edits to this repo take effect on the next dsh restart, with no packaging step. After changing code, republish the bundled page locally with `node scripts/update-plugin.mjs` (it copies `app/index.html` into `bridge/public/index.html`, which is what the gateway serves from `/`).

If you would rather ship a self-contained package, `bridge/README.md` documents the tgz route: pack `bridge/` into `dsh-remote-bridge-0.1.0.tgz`, install with `dsh plugin --profile desktop add "file:/绝对路径/dsh-remote-bridge-0.1.0.tgz"`, and add `dsh-remote-bridge` to `dsh.profile.bundles` yourself.

### 2. Restart dsh

The plugin starts the gateway and the tunnel by itself. Look for these lines in the dsh log:

```
[dsh-remote-bridge] [gateway] 本机监听 http://127.0.0.1:37891
[dsh-remote-bridge] [tunnel] 方案=localhost-run 地址=https://xxxx.app.lhr.life
[dsh-remote-bridge] [pair] 配对码=123456（5 分钟内有效）
[dsh-remote-bridge] [pair] 扫码链接: https://<pages>/?h=<tunnel>&k=<publicKey>&v=2
```

State also lives on disk at `~/.dsh/remote-bridge/` — `device.json` (identity + private key), `pair.json` (live code / address) and `tunnel.json` (live tunnel address), written atomically (Electron does not always surface plugin logs). dsh itself also gains a **native sidebar panel** ("远程连接") — injected into the `sidebar.panellist` / `main` slots, not a web page. It shows the QR, the **PC address** (copyable), three status lamps and a **tunnel on/off switch**; status is cached at module level with a 15 s background poll, so switching panels never flashes a false "disconnected". The panel text is non-selectable (only the URL remains copyable). Diagnostic output for tunnel problems goes to `~/.dsh/remote-bridge/tunnel-debug.log`.

### 3. Deploy the phone page

This project's page lives at **<https://chimven.github.io/chimven-dsh-remote/>** (repo `Chimven/chimven-dsh-remote`: Settings → Pages → Deploy from a branch → `main` → `/(root)`; the repo-root `index.html` is a copy of `app/index.html` kept only for Pages — edit the `app/` original and re-sync).

Self-hosting is the same story anywhere: commit `app/index.html` to any GitHub repo, enable Pages, and pass that URL as `--pages` so QR codes point at it. If you skip GitHub Pages entirely, the gateway serves the page itself from `/` once it is bundled into the plugin.

### 4. Pair your phone

Scan the QR from the panel/log, or open the link on your phone and click Connect — the page fetches pairing info from the PC automatically. You land in the chat UI without typing any code.

---

## Configuration

Edit the `dsh-remote-bridge` section of `cordis.patch.yml` (or the profile's copy). Real defaults, from `bridge/lib/config.js`:

| Key | Default | Notes |
|---|---|---|
| `enabled` | `true` | master switch |
| `port` | `37891` | gateway port, loopback only |
| `host` | `127.0.0.1` | loopback only (LAN gets its own HTTPS server) |
| `lanEnabled` | `true` | serve HTTPS on 0.0.0.0 for same-WiFi direct connection |
| `lanPort` | `37892` | LAN HTTPS port |
| `transport` | `auto` | `auto` / `localhost-run` / `cloudflare` / `ngrok` / `custom` / `none` |
| `publicUrl` | `''` | required when `transport: custom` |
| `binDir` | `''` | where `cloudflared` / `ngrok` binaries are looked up |
| `pairCodeTtlMs` | `300000` | internal one-time code lifetime, clamped to 30 s – 1 h (not user-facing) |
| `maxPromptBytes` | `262144` | per-message cap |
| `maxHistoryMessages` | `300` | history cap |
| `canExecuteCommands` | `false` | leave it false |
| `logLevel` | `info` | log verbosity |

`pagesUrl` is accepted too and written into the QR URL, but it is passed through the schema rather than declared in the defaults — an empty value just means the tunnel host is used.

### Tunnels

`auto` tries `localhost-run` → `cloudflare` → `ngrok` and takes the first `https` URL it gets; if all fail it degrades to `none` and says so in the log.

| Provider | Mechanism | Trade-off |
|---|---|---|
| `localhost-run` | free SSH reverse tunnel, no signup | usually reachable from mainland China; address changes on restart |
| `cloudflare` | Cloudflare Quick Tunnel via `cloudflared` | free, but `api.trycloudflare.com` times out on some Chinese networks |
| `ngrok` | free `ngrok` binary | address rotates on every restart |
| `custom` | your own `publicUrl` | the only way to get a stable address (frp, named Cloudflare tunnel, own domain) |
| `none` | loopback only | for LAN/offline testing |

All free tunnels hand out a new hostname on every PC restart, so re-pairing is required. For a fixed address use `custom`.

**Windows / OpenSSH gotcha (measured):** the Windows-built-in OpenSSH **9.5p2** connects to `localhost.run` but never prints the assigned `https://…lhr.life` URL — the tunnel silently never establishes. Git's OpenSSH **10.3p1** works. The resolver prefers `C:\Program Files\Git\usr\bin\ssh.exe` and only falls back to the system OpenSSH. If neither works, install Git for Windows or set `transport: custom`.

**Rate limiting:** `localhost.run`'s free no-key service stops assigning URLs if you reconnect many times in a short window (ssh still connects, but no URL is printed). The plugin backs off to a 3-minute × 5 retry schedule; wait a few minutes if the sidebar says "rate limited".

The tunnel can be toggled from the sidebar panel — `POST /api/tunnel/stop` persists the "off" preference, so dsh will not silently reopen it on the next start.

---

## Security

- **Nothing plaintext ever goes out**: the ECDH-derived session key exists only in the two endpoints' memory / local storage; tunnel and gateway forward envelopes
- **Public-key pinning**: the QR contains the PC public key; the phone compares it during pairing
- **Pairing-code hardening**: 6 digits, 5-minute TTL, single use; the sidebar and the phone share one stable "current code" (polling never rotates it), so a code you are typing cannot change under you. Only the explicit refresh button or a successful pairing rotates it.
- **Method whitelist**: 11 methods, no shell / PTY / environment access; the only files touched are dsh session history, read through dsh's own store
- **Loopback only**: the gateway binds `127.0.0.1`; public reachability depends entirely on an outbound tunnel, so the PC opens no inbound port
- **Path redaction**: workspaces return only the last path segment, never the full PC path
- **No conversation persistence on the phone**: localStorage holds exactly `{clientId, privJwk, host, serverPub}` (`app/index.html:750`) — key material and connection info, never message content; every conversation is re-fetched from the PC

Full design notes: [docs/SECURITY.md](docs/SECURITY.md).

---

## What has actually been tested

Measured while building this (details in [docs/dsh-api-notes.md](docs/dsh-api-notes.md)):

**Verified**

- E2E interop between Node and the browser: ECDH P-256 → HKDF-SHA256 → AES-256-GCM, on Chinese text, emoji and ASCII
- The full gateway loop: pair → encrypt → `session.list` → `session.history` → streaming message → `model.list`
- `fzstd` decompression of real dsh session files, plus message projection out of agent / surface / trail
- Complete `apply()` assembly of the Cordis plugin and loading via `dsh.profile.bundles`
- Phone page rendering (embedded fonts, zero network requests, mobile viewport)
- Tunnel behaviour: `lhr.life` hostname matching (the admin-panel hostname bug), SSH `-R 80:127.0.0.1:<port>` on Windows, `EADDRINUSE` diagnosis, and automatic fallback when `trycloudflare` times out in this network
- The sidebar tunnel switch end-to-end: all three `/api/tunnel/*` routes, preference persistence, and the OpenSSH 9.5-vs-10.3 difference that determines whether `localhost.run` hands out a URL
- jsQR decoding under the page's real CSP (injected `<script>`, not `new Function`), and the QR → auto-fetch-code pairing flow
- History read after the empty-snapshot fallback + file-index cache fix: 2.6 s → 0.25 s, and messages actually render

**Not yet confirmed — read this before trusting the feature**

- ⚠️ `model.select` is a real config write (`config.model.set`) but its effect on an already-running dsh session has **not** been confirmed against a real runtime. If a model does not actually switch, the phone says so and asks you to switch locally.
- ⚠️ `readSurface()` clones the full history, so a very long active session costs memory and CPU. Tier 3 is the fallback, not tier 2.
- ⚠️ `maxHistoryMessages` is a memory ceiling, not a guarantee: a session with very large individual messages can still exceed it.
- ⚠️ Cloudflare Quick Tunnel is unreachable from this machine's network, which is exactly why `auto` tries three providers.

---

## Repository layout

```
远程连接dsh/
├── bridge/                        # the PC-side dsh plugin = Node gateway + bridge
│   ├── index.js                   # plugin entry apply(ctx, config), wires everything up
│   ├── cordis.patch.yml           # dsh bundle patch
│   ├── package.json / package-lock.json
│   ├── client/index.js            # dsh web-UI sidebar panel (injects into slots)
│   ├── lib/
│   │   ├── config.js              # schema, defaults, clamping
│   │   ├── crypto.js              # E2E: ECDH P-256 + HKDF-SHA256 + AES-256-GCM
│   │   ├── gateway.js             # embedded HTTP/WS gateway: pairing + ciphertext routing
│   │   ├── tunnel.js              # pluggable tunnels with automatic fallback
│   │   ├── methods.js             # the 11-method whitelist
│   │   ├── stream.js              # dsh events -> phone frames
│   │   ├── history.js             # three-tier history read (snapshot -> readSurface -> fzstd), cached file index
│   │   ├── services.js            # lazy facade over dsh internals (sessions, workspaces, models)
│   │   ├── policy.js              # input validation
│   │   └── store.js               # device identity, atomic state writes
│   └── bin/
│       ├── install.mjs            # installer
│       └── uninstall.mjs          # uninstaller
├── app/
│   └── index.html                 # the single-file phone page
├── index.html                     # byte-identical copy, kept only for GitHub Pages
├── LICENSE                        # MIT
├── docs/
│   ├── ARCHITECTURE.md            # architecture
│   ├── SECURITY.md                # security design
│   └── dsh-api-notes.md           # measured dsh API + network notes
├── scripts/
│   ├── dev-server.mjs             # mock server, no dsh required
│   └── update-plugin.mjs          # republish the plugin bundle locally
├── tools/
│   ├── make-qr.mjs                # QR / link helpers
│   ├── remote-qr.html             # standalone QR page
│   └── tunnel-daemon.mjs          # DEPRECATED standalone supervisor (do not run; plugin manages tunnels)
└── .cache/                        # scratch and test output, not committed
```

---

## Troubleshooting

**The tunnel is up but the phone cannot load the page.**
Check `publicUrl` in `pair.json`. If it shows `admin.localhost.run` you are hitting the old URL-parsing bug: match `lhr.life` and exclude the admin-panel hostname.

**The tunnel keeps dropping with `connect_to local port ... failed`.**
On Windows, SSH resolves `localhost` to IPv6 `::1` while the gateway listens on IPv4 only. The reverse-tunnel argument must be `-R 80:127.0.0.1:<port>` (the current code does this).

**`EADDRINUSE` on 37891.**
Find the holder with `netstat -ano | grep :37891`, or set `port` to something else.

**The phone says pairing failed / cannot encrypt.**
`crypto.subtle` only exists on HTTPS or localhost. A LAN `http://` address will never encrypt — go through a tunnel or use your own TLS.

**The tunnel address changes on every restart.**
That is inherent to free tunnels. Use `transport: custom` with your own domain or a named Cloudflare tunnel.

**The plugin does not show up in the dsh panel.**
It must be registered in *both* `dependencies` and `dsh.profile.bundles`; `node bin/install.mjs` or `dsh plugin ... add` handles the first one.

---

## License

MIT — see [LICENSE](LICENSE), © 2026 Chimven.

Read the [companion article](https://chimven.github.io/post.html?slug=dsh-remote-control) (Chinese) for the full walkthrough, or the [Chinese README](README.zh-CN.md).
