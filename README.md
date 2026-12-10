<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/cover-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="assets/cover.png" />
    <img alt="Angel MobileBridge — Build, run, and interactively preview iOS, tvOS, and Android apps across local and remote Macs." src="assets/cover.png" width="100%" />
  </picture>
</p>

<h1 align="center">Angel MobileBridge</h1>

<p align="center">
  Build, run, and interactively preview <strong>iOS</strong>, <strong>tvOS</strong>, <strong>Android</strong>, and <strong>Flutter</strong> apps across <strong>local and paired remote Macs</strong> — directly inside <a href="https://github.com/stablyai/orca">Orca</a>.
</p>

<p align="center">
  <code>v1.1.2</code> &nbsp;·&nbsp;
  <code>MIT License</code> &nbsp;·&nbsp;
  <code>iOS · tvOS · Android · Flutter</code> &nbsp;·&nbsp;
  <code>iPhone Duo</code> &nbsp;·&nbsp;
  <code>11 Languages</code> &nbsp;·&nbsp;
  <code>Orca ≥ 1.4.259</code>
</p>

<p align="center">
  <a href="#highlights">Highlights</a> &nbsp;·&nbsp;
  <a href="#gallery">Gallery</a> &nbsp;·&nbsp;
  <a href="#quick-start">Quick Start</a> &nbsp;·&nbsp;
  <a href="#remote-mac-setup--security">Remote Bridge</a> &nbsp;·&nbsp;
  <a href="#compatibility-matrix-v112">Compatibility</a> &nbsp;·&nbsp;
  <a href="#roadmap">Roadmap</a> &nbsp;·&nbsp;
  <a href="#reference">CLI &amp; Settings</a>
</p>

---

## Highlights

- **Single-View Launch Console** — Quiet `28px` context topbar, anchored device popover (`Simulators | Devices` + per-worktree simulator creation), floating multi-target (`iOS` / `tvOS` / `macOS`) & `Debug` / `Release` switchers, compact multi-worktree **Active Runs**, and instant (`~4 ms`) disk-first Xcode `.xcscheme` / `project.pbxproj` discovery.
- **Interactive Device Preview & iPhone Duo** — Stream local and remote iOS/tvOS simulators and Android emulators inside Orca's **Device Preview** panel with tap, drag, swipe, trackpad scroll, light/dark toggle, Apple TV D-pad, foldable **iPhone Duo** hinge angles (`Closed / Book / Open`), bidirectional in-panel simulator switching, and Xcode Device Hub–style zoom (`−`, `Fit`, `+`, `1:1`, `⌘+/⌘-/⌘0/⌘1`, pinch-to-zoom).
- **Dedicated Remote Bridge & Guided Setup** — Cleanly separated **Share This Mac** (toggle switch, click-to-copy LAN address, recessed token field) and **Connect Remote Macs** (opt-in one-click setup over Orca's paired channel with per-Mac isolated tokens in `remote.hosts`, inline manual override, and automatic passwordless SSH ControlMaster fallback).
- **Adaptive LAN & WAN Streaming** — Hardware-subsampled macOS ImageIO JPEG scaling (`Auto`, `Fast 560p`, `1080p`, `Full`), zero-traffic idle frame deduplication, and automatic congestion step-down (`720p → 560p → 420p`) over VPN, Tailscale, WireGuard, or HTTPS reverse proxies (`X-Accel-Buffering: no`).
- **Xcode 27 Devices, Live Logs & Fix with AI** — Full Xcode 27 `devicectl` schema support with USB-before-Wi-Fi priority, actionable device diagnostics (locked screen, Developer Mode off, untrusted profile, unpaired), live build/console logs, one-click **Fix with AI** agent handoff, and **11-language UI localization** synced 1:1 with Orca Desktop.

## Gallery

<table>
  <tr>
    <td width="50%">
      <img src="assets/screenshot-main.png" alt="Angel MobileBridge clean launch console with remote discovery bar and compact Active Runs" width="100%" />
      <br />
      <strong>Clean Launch Console &amp; Active Runs</strong> — Single-CTA launch card, opt-in remote Mac discovery bar, and compact multi-platform active runs across worktrees.
    </td>
    <td width="50%">
      <img src="assets/screenshot-preview.png" alt="Interactive iPhone Duo Book Pose preview with Xcode Device Hub controls and live console output" width="100%" />
      <br />
      <strong>Interactive Device Preview &amp; iPhone Duo</strong> — Unfolded iPhone Duo Book Pose (135°) with center fold crease, Device Hub zoom/pose deck, and live inline console output.
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="assets/screenshot-remote.png" alt="Live Android Pixel 9 preview paired with the dedicated Remote Bridge subview" width="100%" />
      <br />
      <strong>Android Preview &amp; Remote Bridge</strong> — Live Android emulator streaming alongside the dedicated <em>Remote Bridge</em> subview (Share This Mac + Connect Remote Macs).
    </td>
    <td width="50%">
      <img src="assets/screenshot-errors.png" alt="Multi-line compiler diagnostics with one-click Fix with AI handoff to the Orca Agent" width="100%" />
      <br />
      <strong>Build Diagnostics &amp; Fix with AI</strong> — Extracted multi-line compiler errors and <code>.ips</code> crash reports sent straight to the active worktree's AI coding agent.
    </td>
  </tr>
</table>

## Quick Start

Install directly from GitHub in Orca:

```bash
orca plugin install https://github.com/pcccccc/orca-angel-mobilebridge --json
```

Or install from a local checkout:

```bash
orca plugin install /path/to/orca-angel-mobilebridge --json
```

Open any iOS, tvOS, or Android worktree in Orca and press **`⌥⌘R`** (or open the **Angel MobileBridge** sidebar) to build, launch, and preview.

> When working with a paired remote Mac host, install **Angel MobileBridge** on **both** Macs so the remote Mac can host the authenticated Bridge Server.

## Remote Mac Setup & Security

### 1. Guided Opt-In Setup (Recommended)

When Angel MobileBridge is installed on both Macs and paired in Orca:

1. Open **Angel MobileBridge** on your desktop Mac. Any newly paired, unconfigured remote Mac appears as a quiet single-line bar at the top (**Set up** / **×**), and is always accessible via **Remote Bridge ›** in the top-right corner.
2. Click **Set up** (or **Auto-Setup** on a remote connection card). Angel MobileBridge verifies the plugin on the remote host, enables its Bridge Server over Orca's paired channel, stores its Bearer Token per-host under `remote.hosts` (so multiple remote Macs never overwrite each other), and probes the connection.

### 2. Manual Setup (Remote Bridge Subview or CLI)

On the remote Mac, open **Angel MobileBridge → Remote Bridge › → Share This Mac**, flip **Allow remote builds & previews**, and copy the LAN address and Bearer Token directly from the recessed token field. You can also run Orca's command palette (**Angel MobileBridge: Enable Remote Bridge Server**) or the CLI shim:

```bash
"$(getconf DARWIN_USER_TEMP_DIR)orca-angel-mobilebridge-$(id -u)/mobilebridge" bridge enable
```

*(Optional: run the **Angel MobileBridge: Install CLI Symlink** command in Orca to opt into creating `~/.local/bin/mobilebridge`, and **Remove CLI Symlink** to cleanly remove it.)*

### 3. Network & Transport Recommendations

- **Same LAN**: Connects automatically via the paired Orca environment's LAN IP on port `47821`.
- **Over the Internet / Orca Relay**: Bridge Server requires a directly reachable endpoint. Use **Tailscale / WireGuard** (e.g. `http://100.x.y.z:47821`) or an **HTTPS reverse proxy** such as Tailscale Serve, Caddy, or Cloudflare Tunnel (e.g. `https://mac-studio.example.ts.net`), and configure it inline via **Remote Bridge › → ···** or `remote.hosts`.

> [!IMPORTANT]
> **Security Note**: Bridge Server always enforces Bearer Token authentication (including on loopback binds, with `Host` and `Content-Type` validation), but speaks plain HTTP natively. **Never expose plain HTTP port `47821` directly to the public internet** — always tunnel through Tailscale, WireGuard, SSH, or a TLS-terminating reverse proxy.

## 11-Language Localization

Both **Angel MobileBridge** and **Device Preview** automatically follow Orca Desktop's UI language (`window.orca.locale`) with 1:1 coverage across all **11 built-in Orca languages**:

| English | 简体中文 | 繁體中文 | 한국어 | 日本語 | Español | Français | Português | Русский | Türkçe | Deutsch |
|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| `en` | `zh` | `zh-Hant` | `ko` | `ja` | `es` | `fr` | `pt` | `ru` | `tr` | `de` |

## Compatibility Matrix (`v1.1.2`)

| Capability | Status | Notes |
|---|---|---|
| Local iOS / tvOS Simulators (Xcode 27+) | **Tested** | Includes foldable **iPhone Duo** & Apple TV 4K |
| Local Physical iPhone / iPad (iOS 17+ / CoreDevice) | **Tested** | USB & Wi-Fi via `devicectl`; build → install → live console → stop |
| Local & Remote Android Emulator (Gradle + Live Preview) | **Tested** | Native Gradle build/install + live ImageIO JPEG preview (`~24 KB`/frame) & touch/button controls inside Device Preview |
| Local & Remote Flutter Apps (iOS & Android + Hot Reload) | **Tested** | Auto-detects `pubspec.yaml`, entry points (`lib/main*.dart`), `debug`/`profile`/`release` + flavors, one-click Hot Reload (`SIGUSR1`) & Hot Restart (`SIGUSR2`), live Device Preview |
| Remote Mac via LAN Bridge Server | **Tested** | Native builds, live logs, one-click guided setup, interactive MJPEG preview |
| Remote Mac via SSH ControlMaster Fallback | **Tested** | Automatic fallback when Bridge Server is disabled or unreachable |
| Remote Mac via Tailscale / WireGuard / HTTPS Proxy | **Beta** | Adaptive congestion scaling (`720p/560p/420p`), HTTPS stream, `X-Accel-Buffering: no`; broader WAN testing ongoing |
| Physical Android Phones, Physical Apple TV & Linux Hosts | **Experimental** | Core support implemented; broader hardware testing welcome |

> **Note on older iOS devices (< iOS 17)**: Xcode 27's `devicectl` / CoreDevice protocol only pairs with iOS/iPadOS 17+. Older physical iOS devices require legacy Xcode / MobileDevice tooling.

## Roadmap

Planned improvements currently in progress and next up:

### High-FPS & Low-Latency Streaming (30–60 fps)
- [x] **Micro-Batched `panels.post` Streaming (`v1.1.0`)** — Pack 2–4 MJPEG frames or 1–6 H.264 Access Units per `54 ms` `panels.post` message (0 ms immediate wake after idle), unlocking **30–60 fps** smoothly inside Orca's official `200 msgs / 10s` IPC budget.
- [x] **Persistent Android H.264 + WebCodecs Pipeline (`v1.1.0`)** — Stream continuous `adb exec-out screenrecord --output-format=h264` with seamless 180s rotation and GPU-accelerated Chromium `VideoDecoder` playback (`30–60 fps` on Android emulators & devices, with automatic MJPEG fallback).
- [ ] **iOS Hardware H.264 WAN Encoding** — Optional macOS `VideoToolbox` H.264 encoding for ultra-low-bitrate (`0.5–1.5 Mbps`) internet/VPN iOS simulator streaming.

### Responsive Input & Physical Device Mirroring
- [x] **Persistent Android Shell Input & Gesture Coalescing (`v1.1.0`)** — Persistent `adb shell` stdin pool cuts Android tap/swipe/button latency from `~1000 ms` to `~30–60 ms`, paired with latest-gesture coalescing in Device Preview.
- [ ] **Physical Device Screen Mirroring** — Live preview support for USB-connected iPhones (`CoreMediaIO` / `AVFoundation`) and physical Android phones (`scrcpy`).
- [ ] **Optional Preview Diagnostics HUD** — Toggleable overlay in **Device Preview** showing real-time FPS, round-trip latency (ms), bitrate, and active adaptive tier.

### Zero-Config WAN & Cross-Framework Ecosystem
- [ ] **Auto-Discover Tailscale & WireGuard Endpoints** — Automatically detect Tailscale MagicDNS / WireGuard addresses during guided setup so internet-paired Macs connect without manual URL entry.
- [x] **Flutter Project Support** — Native detection of `pubspec.yaml` (including plugin `example/` apps and FVM SDKs), multi-entry (`lib/main*.dart`) & flavor support, unified iOS + Android device picking, one-click Hot Reload (`SIGUSR1`) / Hot Restart (`SIGUSR2`), and CLI `mobilebridge reload` / `restart`.
- [ ] **React Native / Expo Support** — Native detection of Expo/RN workspaces with Metro integration and one-click Fast Refresh / reload.

## Reference

<details>
<summary><strong>CLI Reference (<code>mobilebridge</code>)</strong></summary>

Angel MobileBridge writes a lightweight bash CLI shim inside its per-user `0700` work folder (`"$(getconf DARWIN_USER_TEMP_DIR)orca-angel-mobilebridge-$(id -u)/mobilebridge"`). Run **Angel MobileBridge: Install CLI Symlink** if you want an opt-in `~/.local/bin/mobilebridge` symlink on your `PATH`, so scripts and coding agents can trigger builds that stay synced with Orca's UI and status bar:

```bash
mobilebridge run [--ios | --android | --flutter] [--device [NAME] | --simulator [NAME]] [--scheme NAME] [--configuration NAME] [--follow | --no-wait]
mobilebridge reload
mobilebridge restart
mobilebridge status
mobilebridge stop
mobilebridge devices
mobilebridge bridge status [--show-token]
mobilebridge bridge enable [--token TOKEN] [--port PORT] [--bind ADDR]
mobilebridge bridge disable
```

</details>

<details>
<summary><strong>Settings Reference</strong></summary>

| Setting | Default | Description |
|---|---|---|
| `bridge.server.enabled` | `false` | Run the authenticated Bridge Server on this machine |
| `bridge.server.bind` | `0.0.0.0` | Listen address (`0.0.0.0` for LAN/VPN, `127.0.0.1` for local/reverse proxy) |
| `bridge.server.port` | `47821` | TCP port for the Bridge Server |
| `bridge.server.token` | `""` | Bearer token required by remote clients |
| `remote.bridgePort` | `47821` | Default Bridge port on paired remote hosts |
| `remote.bridgeToken` | `""` | Default Bearer token for paired remote hosts |
| `remote.sshFallback` | `false` | Opt-in automatic fallback to passwordless SSH if Bridge is unreachable |
| `remote.sshUser` | `""` | Optional SSH username for fallback connections |
| `remote.hosts` | `""` | Per-host overrides (JSON or `env = https://host` / `ssh://user@host` lines) |

</details>

<details>
<summary><strong>Development &amp; Verification</strong></summary>

```bash
npm run typecheck
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
```

</details>

## Credits & Lineage

Originally forked from [Juanpe/orca-mobile-launchpad](https://github.com/Juanpe/orca-mobile-launchpad) by Juanpe Catalán under the **MIT License**.

While `orca-mobile-launchpad` focuses on a lightweight local iOS/Android launcher, **Angel MobileBridge** evolves into a remote-first mobile development and interactive preview suite (Bridge HTTP/HTTPS server, SSH fallback, adaptive WAN/LAN MJPEG streaming with macOS ImageIO scaling, iPhone Duo foldable controls, Device Hub zoom & bidirectional target sync, bespoke 11-language HTML panels, live console streaming, and Fix with AI). General-purpose iOS fixes discovered along the way have been contributed back upstream to `Juanpe/orca-mobile-launchpad` (PRs #1–#4).

## License

MIT — see [LICENSE](LICENSE).
