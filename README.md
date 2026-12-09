# Angel MobileBridge

Build, run, and interactively preview iOS, tvOS, and Android apps across **local and paired remote Macs** — directly from [Orca](https://github.com/orca-so/orca).

![Angel MobileBridge overview](assets/cover.png)

## Highlights

- **Local & Remote Mac Builds (Bridge + SSH Fallback)** — Trigger native `xcodebuild` / Gradle builds on your local Mac or any paired remote Orca Mac host over an authenticated HTTP/HTTPS JSON-RPC Bridge Server, with automatic passwordless SSH ControlMaster fallback.
- **Interactive Device Preview Sidebar** — Stream live local and remote iOS/tvOS simulators and Android emulators directly inside Orca's Device Preview panel with tap, drag, swipe, trackpad scroll, rotation, light/dark appearance, Apple TV D-pad controls, in-panel simulator switching, and Xcode Device Hub–style zoom controls (`−`, `Fit`, `+`, `1:1`, plus `⌘+/⌘-/⌘0/⌘1` & pinch-to-zoom).
- **Adaptive LAN & WAN Streaming** — Server-side macOS ImageIO hardware-subsampled JPEG scaling (`Auto`, `Fast 560p`, `1080p`, `Full`) with idle frame deduplication (0 network traffic while static) and automatic congestion step-down (`720p → 560p → 420p`) over VPN, cellular, or HTTPS reverse proxies (`X-Accel-Buffering: no`).
- **Foldable iPhone Duo & Multi-Target Support** — Automatic inner/outer display orientation sync, hinge fold/unfold angle controls, floating multi-target (`iOS` / `tvOS` / `macOS`) & `Debug` / `Release` switchers, and instant (~4 ms) disk-first Xcode `.xcscheme` / `project.pbxproj` discovery.
- **Xcode 27 Physical Devices & Live Logs** — Supports Xcode 27 `devicectl` `properties.*` & legacy schemas, USB-before-Wi-Fi priority, actionable diagnostics (locked screen, Developer Mode off, untrusted certificate, unpaired), live build log streaming, and inline device console logs.
- **One-Click Fix with AI** — Sends extracted multi-line compiler errors or `.ips` crash summaries straight to the active Orca worktree's AI coding agent and focuses the workspace.

## Screenshots

| Local & Remote Builds | Interactive Device Preview |
|---|---|
| ![Main panel](assets/screenshot-main.png) | ![Device Preview](assets/screenshot-preview.png) |

| Active Runs & Live Console | Build Diagnostics & Fix with AI |
|---|---|
| ![Active runs and console logs](assets/screenshot-remote.png) | ![Build errors and Fix with AI](assets/screenshot-errors.png) |

## Installation

Install directly from this repository in Orca:

```bash
orca plugin install https://github.com/pcccccc/orca-angel-mobilebridge --json
```

Or install locally from a checkout:

```bash
orca plugin install /path/to/orca-angel-mobilebridge --json
```

When using a paired remote Mac host, install Angel MobileBridge on **both** machines so the remote Mac can host the Bridge Server.

## Remote Mac Setup & Security

### 1. Enable the Bridge Server on the remote Mac

Run the command **Angel MobileBridge: Enable Remote Bridge Server** from Orca's command palette, or via the CLI shim:

```bash
mobilebridge bridge enable
```

Copy the generated Bearer Token and configure it on your desktop Orca under **Settings → Angel MobileBridge → Remote Bridge Token** (or paste it directly into the inline setup card).

### 2. Network & Transport Recommendations

- **Same LAN**: Works automatically via the paired Orca environment's LAN IP on port `47821`.
- **Over the Internet / Orca Relay**: Bridge Server requires a directly reachable endpoint. Use **Tailscale / WireGuard** (e.g. `http://100.x.y.z:47821`) or an **HTTPS reverse proxy** such as Tailscale Serve, Caddy, or Cloudflare Tunnel (e.g. `https://mac-mini.example.ts.net`), and set it in **Remote Host Overrides** (`remote.hosts`).
- **Security Note**: Bridge Server enforces Bearer Token authentication on all non-loopback binds (`0.0.0.0`), but speaks plain HTTP natively. **Do not expose plain HTTP port `47821` directly to the public internet** — always tunnel through Tailscale, WireGuard, SSH, or a TLS-terminating reverse proxy.

## Compatibility Matrix (`v0.9.0`)

| Capability | Status | Notes |
|---|---|---|
| Local iOS / tvOS Simulators (Xcode 27+) | **Tested** | Includes iPhone Duo foldable & Apple TV 4K |
| Local Physical iPhone / iPad (iOS 17+ / CoreDevice) | **Tested** | USB & Wi-Fi via `devicectl`; build → install → live console → stop |
| Remote Mac via LAN Bridge Server | **Tested** | Native builds, live logs, interactive MJPEG preview |
| Remote Mac via Tailscale / HTTPS Proxy | **Supported (Beta)** | Adaptive congestion scaling (`720p/560p/420p`), HTTPS stream, `X-Accel-Buffering: no`; WAN field testing ongoing |
| Remote Mac via SSH ControlMaster Fallback | **Tested** | Automated fallback when Bridge is disabled/unreachable |
| Local & Remote Android Emulator Preview (`adb` / ImageIO JPEG) | **Tested** | Live ImageIO JPEG MJPEG stream (`~24 KB` / frame) + touch/button/dark-mode input verified on `Pixel 9 API 35`; Gradle builds & physical Android phones need broader real-device testing |
| Physical Apple TV (`tvOS`) & Linux Remote Hosts | **Experimental** | Core support implemented; community feedback welcome |

> **Note on older iOS devices (< iOS 17)**: Xcode 27's `devicectl` / CoreDevice protocol only pairs with iOS/iPadOS 17+. Older iOS physical devices require legacy Xcode / MobileDevice tooling.

## CLI (`mobilebridge`)

Angel MobileBridge writes a lightweight bash CLI shim (`$TMPDIR/orca-angel-mobilebridge/mobilebridge`) so scripts and coding agents can trigger builds that stay synced with Orca's UI and status bar:

```bash
mobilebridge run [--ios | --android] [--device [NAME] | --simulator [NAME]] [--scheme NAME] [--configuration NAME] [--follow | --no-wait]
mobilebridge status
mobilebridge stop
mobilebridge devices
mobilebridge bridge status [--show-token]
mobilebridge bridge enable [--token TOKEN] [--port PORT] [--bind ADDR]
mobilebridge bridge disable
```

## Settings

| Setting | Default | Description |
|---|---|---|
| `bridge.server.enabled` | `false` | Run the authenticated Bridge Server on this machine |
| `bridge.server.bind` | `0.0.0.0` | Listen address (`0.0.0.0` for LAN/VPN, `127.0.0.1` for local/reverse proxy) |
| `bridge.server.port` | `47821` | TCP port for the Bridge Server |
| `bridge.server.token` | `""` | Bearer token required by remote clients |
| `remote.bridgePort` | `47821` | Default Bridge port on paired remote hosts |
| `remote.bridgeToken` | `""` | Default Bearer token for paired remote hosts |
| `remote.sshFallback` | `true` | Automatically fall back to passwordless SSH if Bridge is unreachable |
| `remote.sshUser` | `""` | Optional SSH username for fallback connections |
| `remote.hosts` | `""` | Per-host overrides (JSON or `env = https://host` / `ssh://user@host` lines) |

## Development

```bash
npm run typecheck
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
```

## Credits & Lineage

Originally forked from [Juanpe/orca-mobile-launchpad](https://github.com/Juanpe/orca-mobile-launchpad) by Juanpe Catalán under the **MIT License**.

While `orca-mobile-launchpad` focuses on a lightweight local iOS/Android launcher, **Angel MobileBridge** diverges into a remote-first mobile development and interactive preview suite (Bridge HTTP/HTTPS server, SSH fallback, adaptive WAN/LAN MJPEG streaming with macOS ImageIO scaling, iPhone Duo foldable controls, bespoke HTML panels, live console streaming, and Fix with AI). General-purpose iOS fixes discovered along the way have been contributed back upstream to `Juanpe/orca-mobile-launchpad` (PRs #1–#4).

## License

MIT — see [LICENSE](LICENSE).
