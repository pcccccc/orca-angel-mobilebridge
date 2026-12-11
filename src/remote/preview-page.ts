// Zero-dependency interactive live emulator preview page served by the Remote Bridge Server.
// 1:1 Apple Xcode 27.2 Device Hub floating glass controls for iPhone, iPhone Duo, Apple TV, and Android.
import type { AppleOsFamily, Platform } from '../types'

export type PreviewPageOptions = {
  ticket: string
  name: string
  host: string
  platform: Platform
  osFamily?: AppleOsFamily
  hasMjpeg: boolean
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

const SVG_HOME_GRID = `<svg viewBox="0 0 20 20" fill="currentColor"><rect x="4" y="4" width="3.1" height="3.1" rx="0.85"/><rect x="8.45" y="4" width="3.1" height="3.1" rx="0.85"/><rect x="12.9" y="4" width="3.1" height="3.1" rx="0.85"/><rect x="4" y="8.45" width="3.1" height="3.1" rx="0.85"/><rect x="8.45" y="8.45" width="3.1" height="3.1" rx="0.85"/><rect x="12.9" y="8.45" width="3.1" height="3.1" rx="0.85"/><rect x="4" y="12.9" width="3.1" height="3.1" rx="0.85"/><rect x="8.45" y="12.9" width="3.1" height="3.1" rx="0.85"/><rect x="12.9" y="12.9" width="3.1" height="3.1" rx="0.85"/></svg>`
const SVG_SCREENSHOT = `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="M3.2 6.4V4.8A1.6 1.6 0 0 1 4.8 3.2h1.6"/><path d="M13.6 3.2h1.6a1.6 1.6 0 0 1 1.6 1.6v1.6"/><path d="M16.8 13.6v1.6a1.6 1.6 0 0 1-1.6 1.6h-1.6"/><path d="M6.4 16.8H4.8a1.6 1.6 0 0 1-1.6-1.6v-1.6"/><path fill="currentColor" stroke="none" fill-rule="evenodd" d="M8.3 6.3h3.4l.75 1.15h1.15c.77 0 1.4.63 1.4 1.4v3.35c0 .77-.63 1.4-1.4 1.4H6.4c-.77 0-1.4-.63-1.4-1.4V8.85c0-.77.63-1.4 1.4-1.4h1.15L8.3 6.3ZM10 12.2a1.75 1.75 0 1 0 0-3.5 1.75 1.75 0 0 0 0 3.5Z"/></svg>`
const SVG_ROTATE = `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="6.5" y="6.5" width="7" height="7" rx="1.45"/><path d="M3.7 9.4A6.3 6.3 0 0 1 7.8 3.6"/><path d="M6.4 2.4 8.2 3.5 7 5.2"/><path d="M16.3 10.6a6.3 6.3 0 0 1-4.1 5.8"/><path d="M13.6 17.6 11.8 16.5 13 14.8"/></svg>`

export function renderPreviewHtml(opts: PreviewPageOptions): string {
  const title = `${opts.name} · ${opts.host}`
  const isAndroid = opts.platform === 'android'
  const isTv = opts.osFamily === 'tvos'
  const isFoldable = !isAndroid && !isTv && /\bduo\b|\bfold\b/i.test(opts.name)
  const isTablet = !isTv && (/\bipad\b/i.test(opts.name) || (isAndroid && /\btablet\b|\bpad\b/i.test(opts.name)))
  const basePath = `/preview/${encodeURIComponent(opts.ticket)}`
  const configJson = JSON.stringify({
    basePath,
    hasMjpeg: opts.hasMjpeg,
    isAndroid,
    isTv,
    isTablet,
    isFoldable,
    name: opts.name
  }).replace(/</g, '\\u003c')

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(title)} — Angel MobileBridge Preview</title>
<style>
  :root {
    color-scheme: dark;
    --dh-stage: #262626;
    --dh-pill-bg: rgba(58, 58, 60, 0.78);
    --dh-pill-hover: rgba(255, 255, 255, 0.12);
    --dh-pill-active-bg: rgba(255, 255, 255, 0.16);
    --dh-pill-border: rgba(255, 255, 255, 0.13);
    --dh-pill-rim: rgba(255, 255, 255, 0.17);
    --dh-pill-shadow: 0 6px 20px rgba(0, 0, 0, 0.36), inset 0 0.5px 0 var(--dh-pill-rim);
    --dh-popover-bg: rgba(42, 42, 45, 0.94);
    --dh-divider: rgba(255, 255, 255, 0.22);
    --dh-text: #f2f2f7;
    --dh-muted: #8e8e93;
    --dh-accent: #0a84ff;
    --dh-ok: #30d158;
    --dh-warn: #ff9f0a;
    --dh-err: #ff453a;
    --dh-bezel-bg: #000000;
    --dh-screen-outline: rgba(255, 255, 255, 0.10);
    --dh-bezel-shadow: 0 0 0 1px rgba(0, 0, 0, 0.35), 0 12px 24px -4px rgba(0, 0, 0, 0.38), 0 4px 8px -2px rgba(0, 0, 0, 0.22);
    --dh-hw-btn-bg: rgba(0, 0, 0, 0.82);
    --dh-hw-btn-ring: inset 0 0 0 0.5px rgba(255, 255, 255, 0.08);
    --dh-tip-bg: rgba(28, 28, 30, 0.95);
  }
  * { box-sizing: border-box; user-select: none; -webkit-user-select: none; }
  html, body {
    margin: 0; padding: 0; height: 100%; width: 100%;
    background: var(--dh-stage); color: var(--dh-text);
    font: 12px/1.35 -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
    overflow: hidden;
  }
  body { display: flex; flex-direction: column; }

  header {
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    padding: 10px 14px 6px; flex-shrink: 0; z-index: 20; position: relative;
  }
  .meta { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--dh-ok); box-shadow: 0 0 7px rgba(48,209,88,0.50); flex-shrink: 0; }
  .dot.poll { background: var(--dh-warn); box-shadow: none; }
  .dot.err { background: var(--dh-err); box-shadow: none; }
  .title-col { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
  .title { font-size: 13px; font-weight: 600; letter-spacing: -0.01em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .sub { font-size: 11px; color: var(--dh-muted); font-variant-numeric: tabular-nums; white-space: nowrap; }

  .top-pills { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
  .top-pill {
    display: inline-flex; align-items: center; gap: 1px;
    height: 32px; padding: 0 4px; border-radius: 999px;
    background: var(--dh-pill-bg); backdrop-filter: blur(22px) saturate(180%); -webkit-backdrop-filter: blur(22px) saturate(180%);
    border: 1px solid var(--dh-pill-border); box-shadow: var(--dh-pill-shadow);
  }

  button {
    appearance: none; border: none; background: transparent; color: var(--dh-text);
    font: inherit; cursor: pointer; position: relative;
    display: inline-flex; align-items: center; justify-content: center; gap: 4px; white-space: nowrap;
    transition-property: background-color, color, transform, opacity;
    transition-duration: 110ms; transition-timing-function: ease-out;
  }
  button:active { transform: scale(0.93); }
  button:focus-visible { outline: 2px solid var(--dh-accent); outline-offset: 1px; }

  [data-tip]::after {
    content: attr(data-tip); position: absolute; bottom: calc(100% + 10px); left: 50%;
    transform: translateX(-50%) translateY(3px); padding: 3px 8px; border-radius: 6px;
    background: var(--dh-tip-bg); color: #f2f2f7; border: 1px solid rgba(255,255,255,0.14);
    box-shadow: 0 6px 16px rgba(0,0,0,0.42); font-size: 10.5px; font-weight: 500;
    pointer-events: none; opacity: 0; z-index: 50;
    transition-property: opacity, transform; transition-duration: 120ms; transition-timing-function: ease-out;
  }
  [data-tip]:hover::after { opacity: 1; transform: translateX(-50%) translateY(0); }
  header [data-tip]::after { bottom: auto; top: calc(100% + 9px); transform: translateX(-50%) translateY(-3px); }
  header [data-tip]:hover::after { transform: translateX(-50%) translateY(0); }
  header .top-pills > :last-child > :last-child[data-tip]::after { left: auto; right: 0; transform: translateY(-3px); }
  header .top-pills > :last-child > :last-child[data-tip]:hover::after { transform: translateY(0); }

  .top-btn { width: 28px; height: 26px; padding: 0; border-radius: 999px; color: var(--dh-text); opacity: 0.78; }
  .top-btn svg { width: 16px; height: 16px; }
  .top-btn:hover { background: var(--dh-pill-hover); opacity: 1; }
  .top-btn.active { background: var(--dh-pill-active-bg); color: var(--dh-accent); opacity: 1; }
  .warn-btn { border: 1px solid var(--dh-warn); color: var(--dh-warn); border-radius: 999px; padding: 3px 10px; font-size: 11px; }

  .more-pop {
    display: none; flex-direction: column; gap: 4px;
    position: absolute; top: 46px; right: 14px; min-width: 196px;
    padding: 6px; border-radius: 14px;
    background: var(--dh-popover-bg); backdrop-filter: blur(26px) saturate(180%);
    border: 1px solid var(--dh-pill-border); box-shadow: 0 14px 36px rgba(0,0,0,0.48); z-index: 40;
  }
  .more-pop.show { display: flex; }
  .menu-item { width: 100%; justify-content: flex-start; gap: 8px; height: 30px; padding: 0 10px; border-radius: 8px; font-size: 12px; color: var(--dh-text); }
  .menu-item svg { width: 15px; height: 15px; opacity: 0.85; }
  .menu-item:hover { background: var(--dh-pill-hover); }
  .menu-sep { height: 1px; background: var(--dh-divider); margin: 3px 6px; opacity: 0.6; }
  .hinge-row { display: flex; flex-direction: column; gap: 6px; padding: 5px 10px 6px; }
  .hinge-head { display: flex; align-items: center; justify-content: space-between; font-size: 11px; color: var(--dh-muted); }
  .hinge-deg { font-weight: 600; color: var(--dh-text); font-variant-numeric: tabular-nums; }
  .hinge-slider { -webkit-appearance: none; appearance: none; width: 100%; height: 4px; border-radius: 99px; background: var(--dh-divider); cursor: pointer; }
  .hinge-slider::-webkit-slider-thumb { -webkit-appearance: none; width: 14px; height: 14px; border-radius: 50%; background: #fff; border: 1px solid rgba(0,0,0,0.22); box-shadow: 0 1px 4px rgba(0,0,0,0.36); }

  .stage { flex: 1; min-height: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 8px 16px 16px; position: relative; overflow: hidden; }
  .bezel-wrap { flex: 1; min-height: 0; width: 100%; display: flex; align-items: center; justify-content: center; position: relative; }
  .frame {
    position: relative; display: flex; align-items: center; justify-content: center;
    padding: 0 var(--hw-outset-x, 0px);
    flex-shrink: 0;
  }
  .frame.landscape { padding: var(--hw-outset-y, 0px) 0; }
  .frame.duo-closed:not(.landscape) { padding: 0 var(--hw-outset-x, 0px) 0 0; }
  .frame-shell {
    position: relative; display: flex; align-items: center; justify-content: center;
    padding: var(--bezel, 9px); border-radius: var(--outer-r, 50px);
    background: var(--dh-bezel-bg); box-shadow: var(--dh-bezel-shadow);
    overflow: hidden; flex-shrink: 0;
  }
  .frame.tv .frame-shell { padding: var(--bezel, 8px) var(--bezel, 8px) 12px; border-radius: 14px; }
  .frame.duo-closed .frame-shell { border-radius: var(--spine-outer-r, 10px) var(--outer-r, 50px) var(--outer-r, 50px) var(--spine-outer-r, 10px); }
  .screen-clip {
    position: relative; border-radius: var(--inner-r, 41px); overflow: hidden; background: #000;
    display: flex; align-items: center; justify-content: center; box-shadow: 0 0 0 1px var(--dh-screen-outline);
  }
  .frame.tv .screen-clip { border-radius: 8px; }
  .frame.duo-closed .screen-clip { border-radius: var(--spine-inner-r, 4px) var(--inner-r, 41px) var(--inner-r, 41px) var(--spine-inner-r, 4px); }
  .hw-btn { position: absolute; pointer-events: none; display: none; background: var(--dh-hw-btn-bg); box-shadow: var(--dh-hw-btn-ring); }
  .frame.has-hw-buttons .hw-btn { display: block; }
  .frame.duo-closed .hw-action, .frame.duo-closed .hw-vol-up, .frame.duo-closed .hw-vol-down { display: none; }
  .frame:not(.landscape) .hw-action, .frame:not(.landscape) .hw-vol-up, .frame:not(.landscape) .hw-vol-down {
    left: var(--hw-inset, 0px); width: var(--hw-thick, 4px); border-radius: 2px 0 0 2px;
  }
  .frame:not(.landscape) .hw-action { top: 16%; height: var(--hw-action-len, 24px); }
  .frame:not(.landscape) .hw-vol-up { top: 24%; height: var(--hw-vol-len, 48px); }
  .frame:not(.landscape) .hw-vol-down { top: 33%; height: var(--hw-vol-len, 48px); }
  .frame:not(.landscape) .hw-power { right: var(--hw-inset, 0px); top: 24%; width: var(--hw-thick, 4px); height: var(--hw-power-len, 58px); border-radius: 0 2px 2px 0; }
  .frame.landscape .hw-action, .frame.landscape .hw-vol-up, .frame.landscape .hw-vol-down {
    top: var(--hw-inset, 0px); height: var(--hw-thick, 4px); border-radius: 2px 2px 0 0;
  }
  .frame.landscape .hw-action { left: 16%; width: var(--hw-action-len, 24px); }
  .frame.landscape .hw-vol-up { left: 24%; width: var(--hw-vol-len, 48px); }
  .frame.landscape .hw-vol-down { left: 33%; width: var(--hw-vol-len, 48px); }
  .frame.landscape .hw-power { bottom: var(--hw-inset, 0px); left: 24%; height: var(--hw-thick, 4px); width: var(--hw-power-len, 58px); border-radius: 0 0 2px 2px; }
  #screen { display: block; cursor: ${isTv ? 'default' : 'pointer'}; touch-action: none; -webkit-user-drag: none; outline: none; }
  #fold-crease {
    position: absolute; pointer-events: none; opacity: 0; transition: opacity 220ms ease;
    left: 50%; top: 0; bottom: 0; width: 14px; transform: translateX(-50%);
    background: linear-gradient(90deg, transparent, rgba(0,0,0,0.34) 44%, rgba(255,255,255,0.16) 50%, rgba(0,0,0,0.34) 56%, transparent);
  }
  #fold-crease.horizontal {
    left: 0; right: 0; top: 50%; bottom: auto; width: auto; height: 14px; transform: translateY(-50%);
    background: linear-gradient(180deg, transparent, rgba(0,0,0,0.34) 44%, rgba(255,255,255,0.16) 50%, rgba(0,0,0,0.34) 56%, transparent);
  }
  #fold-crease.show { opacity: 1; }
  .ripple {
    position: absolute; width: 26px; height: 26px; border-radius: 50%;
    border: 2px solid rgba(10,132,255,0.95); background: rgba(10,132,255,0.28);
    transform: translate(-50%, -50%) scale(0.35); opacity: 1; pointer-events: none;
    transition-property: transform, opacity; transition-duration: 240ms; transition-timing-function: ease-out;
  }
  .ripple.go { transform: translate(-50%, -50%) scale(1.45); opacity: 0; }

  .hub-bar { display: flex; align-items: center; justify-content: center; flex-wrap: wrap; gap: 10px; padding-top: 12px; flex-shrink: 0; position: relative; z-index: 15; }
  .hub-pill {
    display: inline-flex; align-items: center; gap: 2px;
    height: 38px; padding: 0 5px; border-radius: 999px;
    background: var(--dh-pill-bg); backdrop-filter: blur(24px) saturate(180%); -webkit-backdrop-filter: blur(24px) saturate(180%);
    border: 1px solid var(--dh-pill-border); box-shadow: var(--dh-pill-shadow);
  }
  .hub-pill.solo { width: 38px; padding: 0; justify-content: center; }
  .hub-pill .sep { width: 1px; height: 18px; background: var(--dh-divider); margin: 0 4px; flex-shrink: 0; }
  .hub-btn { width: 34px; height: 32px; padding: 0; border-radius: 999px; color: var(--dh-text); opacity: 0.94; }
  .hub-pill.solo .hub-btn { width: 34px; height: 34px; }
  .hub-btn svg { width: 19px; height: 19px; }
  .hub-btn:hover { background: var(--dh-pill-hover); opacity: 1; }
  .hub-btn.pose-active, .hub-btn.active { color: var(--dh-accent); opacity: 1; }

  .kbd-pop {
    display: none; align-items: center; gap: 6px;
    position: absolute; bottom: 64px; left: 50%; transform: translateX(-50%);
    height: 36px; padding: 0 5px 0 11px; border-radius: 999px;
    background: var(--dh-popover-bg); backdrop-filter: blur(26px) saturate(180%);
    border: 1px solid var(--dh-pill-border); box-shadow: var(--dh-pill-shadow);
    width: min(360px, calc(100% - 28px)); z-index: 35;
  }
  .kbd-pop.show { display: flex; }
  .kbd-live-dot { width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0; background: var(--dh-ok); box-shadow: 0 0 6px rgba(48,209,88,0.55); transition: background-color 140ms ease, box-shadow 140ms ease; }
  .kbd-pop.busy .kbd-live-dot { background: var(--dh-accent); box-shadow: 0 0 7px rgba(10,132,255,0.72); }
  .kbd-pop input { flex: 1; min-width: 0; border: none; background: transparent; color: var(--dh-text); font: inherit; outline: none; user-select: text; -webkit-user-select: text; }
  .kbd-pop input::placeholder { color: var(--dh-muted); }
  .kbd-actions { display: inline-flex; align-items: center; gap: 2px; flex-shrink: 0; }
  .kbd-key { width: 28px; height: 26px; padding: 0; border-radius: 999px; color: var(--dh-text); opacity: 0.86; }
  .kbd-key svg { width: 15px; height: 15px; }
  .kbd-key:hover { background: var(--dh-pill-hover); opacity: 1; }
  .kbd-key.muted { width: 24px; color: var(--dh-muted); opacity: 0.8; }
  .kbd-key.muted:hover { color: var(--dh-text); opacity: 1; }
  .kbd-sep { width: 1px; height: 14px; background: var(--dh-divider); margin: 0 1px; flex-shrink: 0; }

  .toast {
    position: absolute; top: 8px; left: 50%; transform: translateX(-50%) translateY(-4px);
    background: var(--dh-tip-bg); backdrop-filter: blur(16px); border: 1px solid rgba(255,255,255,0.14);
    color: var(--dh-text); padding: 5px 12px; border-radius: 12px; font-size: 11px; font-weight: 500;
    line-height: 1.38; text-align: center; max-width: min(340px, calc(100% - 24px)); white-space: normal; word-break: break-word;
    pointer-events: none; opacity: 0; transition-property: opacity, transform; transition-duration: 160ms; z-index: 45;
  }
  .toast.warn { background: rgba(48, 34, 14, 0.95); border-color: rgba(255, 159, 10, 0.52); color: #ffd58a; box-shadow: 0 6px 20px rgba(0, 0, 0, 0.36); }
  .toast.show { opacity: 1; transform: translateX(-50%) translateY(0); }
</style>
</head>
<body>
  <header>
    <div class="meta">
      <span id="dot" class="dot"></span>
      <div class="title-col">
        <span class="title">${escapeHtml(opts.name)}</span>
        <span id="mode" class="sub">${opts.hasMjpeg ? 'Live MJPEG' : 'Snapshot'} · ${escapeHtml(opts.host)}</span>
      </div>
    </div>
    <div class="top-pills">
      <button id="btn-unblock" class="warn-btn" style="display:none">Unlock Touch</button>
      <div class="top-pill">
        <button id="btn-kbd" type="button" class="top-btn" data-action="keyboard" data-tip="Live Keyboard">
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><rect x="2.25" y="4.75" width="15.5" height="10.5" rx="2.2"/><path d="M5.25 7.75h.75M8 7.75h.75M10.75 7.75h.75M13.5 7.75h.75M5.25 10.25h.75M8 10.25h.75M10.75 10.25h.75M13.5 10.25h.75M6.75 12.75h6.5"/></svg>
        </button>
        <button id="btn-appearance" type="button" class="top-btn" data-tip="Appearance">
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="10" cy="10" r="6.25"/><path d="M10 3.75A6.25 6.25 0 0 1 10 16.25Z" fill="currentColor" stroke="none"/></svg>
        </button>
      </div>
      <div class="top-pill">
        <button id="btn-reload" type="button" class="top-btn" data-tip="Reconnect">
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"><path d="M16 10a6 6 0 1 1-1.6-4.05"/><path d="M16 3.75v2.75h-2.75"/></svg>
        </button>
        ${
          !isAndroid
            ? `<button id="btn-more" type="button" class="top-btn" data-tip="More Actions">
          <svg viewBox="0 0 20 20" fill="currentColor"><circle cx="5.2" cy="10" r="1.35"/><circle cx="10" cy="10" r="1.35"/><circle cx="14.8" cy="10" r="1.35"/></svg>
        </button>`
            : ''
        }
      </div>
    </div>

    ${
      !isAndroid
        ? `<div id="more-pop" class="more-pop">
      ${
        !isTv
          ? `<button type="button" class="menu-item" data-btn="lock"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="4.5" y="9" width="11" height="7.5" rx="2"/><path d="M7 9V6.5a3 3 0 0 1 6 0V9"/></svg><span>Lock / Side Button</span></button>`
          : ''
      }
      <button type="button" class="menu-item" data-btn="siri"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="10" cy="10" r="6.5"/><path d="M6.4 10.4c1.4-2.5 2.8 2.5 4.2 0 1.2-2 2.1-.4 3 0"/></svg><span>Siri</span></button>
      ${
        isFoldable
          ? `<div class="menu-sep"></div>
      <div class="hinge-row">
        <div class="hinge-head"><span>Hinge Angle</span><span id="hinge-deg" class="hinge-deg">180°</span></div>
        <input id="hinge-slider" class="hinge-slider" type="range" min="0" max="180" step="5" value="180" />
      </div>`
          : ''
      }
    </div>`
        : ''
    }
  </header>

  <main class="stage">
    <div id="toast" class="toast"></div>
    <div class="bezel-wrap" id="bezel-wrap">
      <div class="frame${isTv ? ' tv' : ''}" id="frame">
        <span class="hw-btn hw-action" aria-hidden="true"></span>
        <span class="hw-btn hw-vol-up" aria-hidden="true"></span>
        <span class="hw-btn hw-vol-down" aria-hidden="true"></span>
        <span class="hw-btn hw-power" aria-hidden="true"></span>
        <div class="frame-shell">
          <div class="screen-clip" id="clip">
            <img id="screen" alt="${escapeHtml(opts.name)} screen" draggable="false" tabindex="-1" />
            <div id="fold-crease"></div>
          </div>
        </div>
      </div>
    </div>

    <form class="kbd-pop" id="kbd-pop">
      <span class="kbd-live-dot" aria-hidden="true"></span>
      <input id="type-input" type="text" placeholder="Live keyboard — type directly…" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" />
      <div class="kbd-actions">
        <button type="button" id="btn-kbd-bksp" class="kbd-key" data-tip="${isAndroid ? 'Backspace' : 'Backspace (iOS requires on-screen keyboard)'}" aria-label="Backspace"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"><path d="M7.6 5.2h8.2a1.6 1.6 0 0 1 1.6 1.6v6.4a1.6 1.6 0 0 1-1.6 1.6H7.6L3 10l4.6-4.8Z"/><path d="M10.2 8.2 13.8 11.8M13.8 8.2 10.2 11.8"/></svg></button>
        <button type="button" id="btn-kbd-enter" class="kbd-key" data-tip="Enter" aria-label="Enter"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M15.4 5.5v4.3a1.8 1.8 0 0 1-1.8 1.8H5.4"/><path d="M8.3 8.7 5.2 11.6l3.1 2.9"/></svg></button>
        <span class="kbd-sep"></span>
        <button type="button" id="btn-kbd-close" class="kbd-key muted" data-tip="Close Keyboard (Esc)" aria-label="Close Keyboard"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round"><path d="M6.2 6.2 13.8 13.8M13.8 6.2 6.2 13.8"/></svg></button>
      </div>
    </form>

    <div class="hub-bar">
      ${
        isTv
          ? `<div class="hub-pill">
        <button type="button" class="hub-btn" data-btn="menu" data-tip="Back (Esc)"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12.4 4.8 7.2 10l5.2 5.2"/></svg></button>
        <button type="button" class="hub-btn" data-btn="play_pause" data-tip="Play/Pause (Space)"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3.8 5.6 10 10l-6.2 4.4V5.6Z"/><path d="M12.8 5.8v8.4M16 5.8v8.4"/></svg></button>
        <button type="button" class="hub-btn" data-btn="home" data-tip="Home"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"><rect x="3.1" y="4.5" width="13.8" height="9" rx="1.6" fill="currentColor" fill-opacity="0.24"/><path d="M7.2 15.8h5.6"/></svg></button>
        <button type="button" class="hub-btn" data-action="screenshot" data-tip="Screenshot">${SVG_SCREENSHOT}</button>
        <button type="button" class="hub-btn" data-btn="siri" data-tip="Siri"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"><circle cx="10" cy="10" r="6.3"/><path d="M6.5 10.4c1.35-2.4 2.75 2.4 4.1 0 1.15-2 2-.4 2.9 0"/></svg></button>
      </div>
      <div class="hub-pill">
        <button type="button" class="hub-btn" data-btn="select" data-tip="Select (Enter)"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="10" cy="10" r="6.4"/><circle cx="10" cy="10" r="3.1"/></svg></button>
        <button type="button" class="hub-btn" data-btn="up" data-tip="Up (↑)"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="10" cy="10" r="6.4"/><path d="M10 13.1V7"/><path d="M7.4 9.5 10 6.9l2.6 2.6"/></svg></button>
        <button type="button" class="hub-btn" data-btn="down" data-tip="Down (↓)"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="10" cy="10" r="6.4"/><path d="M10 6.9v6.1"/><path d="M7.4 10.5 10 13.1l2.6-2.6"/></svg></button>
        <button type="button" class="hub-btn" data-btn="left" data-tip="Left (←)"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="10" cy="10" r="6.4"/><path d="M13.1 10H7"/><path d="M9.5 7.4 6.9 10l2.6 2.6"/></svg></button>
        <button type="button" class="hub-btn" data-btn="right" data-tip="Right (→)"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="10" cy="10" r="6.4"/><path d="M6.9 10h6.1"/><path d="M10.5 7.4 13.1 10l-2.6 2.6"/></svg></button>
      </div>`
          : isAndroid
            ? `<div class="hub-pill">
        <button type="button" class="hub-btn" data-btn="back" data-tip="Back"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12.4 4.8 7.2 10l5.2 5.2"/></svg></button>
        <button type="button" class="hub-btn" data-btn="home" data-tip="Home"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65"><circle cx="10" cy="10" r="5.1"/></svg></button>
        <button type="button" class="hub-btn" data-btn="recents" data-tip="Recents"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"><rect x="5" y="5" width="10" height="10" rx="2"/></svg></button>
        <button type="button" class="hub-btn" data-action="screenshot" data-tip="Screenshot">${SVG_SCREENSHOT}</button>
      </div>
      <div class="hub-pill">
        <button type="button" class="hub-btn" id="btn-rotate" data-tip="Rotate">${SVG_ROTATE}</button>
        <span class="sep"></span>
        <button type="button" class="hub-btn" data-btn="power" data-tip="Power"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M10 3.5v6"/><path d="M6.4 5.6a5.8 5.8 0 1 0 7.2 0"/></svg></button>
        <button type="button" class="hub-btn" data-btn="volume_down" data-tip="Volume Down"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 7.8h3l4-3.4v11.2l-4-3.4h-3V7.8Z"/><path d="M13.2 10h3.6"/></svg></button>
        <button type="button" class="hub-btn" data-btn="volume_up" data-tip="Volume Up"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 7.8h3l4-3.4v11.2l-4-3.4h-3V7.8Z"/><path d="M13 10h3.8M14.9 8.1v3.8"/></svg></button>
      </div>`
            : `<div class="hub-pill">
        <button type="button" class="hub-btn" data-btn="home" data-tip="Home">${SVG_HOME_GRID}</button>
        <button type="button" class="hub-btn" data-action="screenshot" data-tip="Screenshot">${SVG_SCREENSHOT}</button>
        <button type="button" class="hub-btn" data-btn="app_switcher" data-tip="App Switcher"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="6.25" y="4.25" width="7.5" height="11.5" rx="1.8"/><path d="M3.5 6.75v6.5"/><path d="M16.5 6.75v6.5"/></svg></button>
      </div>
      <div class="hub-pill${isFoldable ? '' : ' solo'}">
        <button type="button" class="hub-btn" id="btn-rotate" data-tip="Rotate">${SVG_ROTATE}</button>
        ${
          isFoldable
            ? `<span class="sep"></span>
        <button type="button" class="hub-btn duo-pose" data-pose="0" data-tip="Closed"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path fill="currentColor" fill-opacity="0.22" d="M6 4.4C6 4.07 6.27 3.8 6.6 3.8h5c1.38 0 2.5 1.12 2.5 2.5v7.4c0 1.38-1.12 2.5-2.5 2.5h-5a.6.6 0 0 1-.6-.6V4.4Z"/><circle cx="11.6" cy="6.4" r="0.85" fill="currentColor" stroke="none"/><path d="M8.3 14.2h3.2" stroke-width="1.35"/></svg></button>
        <button type="button" class="hub-btn duo-pose" data-pose="120" data-tip="Partially Open"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path fill="currentColor" fill-opacity="0.25" d="M3.4 5.5c0-.8.72-1.36 1.5-1.18L10 5.45l5.1-1.13c.78-.18 1.5.38 1.5 1.18v9c0 .8-.72 1.36-1.5 1.18L10 14.55l-5.1 1.13c-.78.18-1.5-.38-1.5-1.18v-9Z"/></svg></button>
        <button type="button" class="hub-btn duo-pose pose-active" data-pose="180" data-tip="Open"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="2.9" y="4.5" width="14.2" height="11" rx="2.3" fill="currentColor" fill-opacity="0.24"/><path d="M7.9 13.5h4.2" stroke-width="1.3"/></svg></button>`
            : ''
        }
      </div>`
      }
    </div>
  </main>

<script>
const CFG = ${configJson};
const img = document.getElementById('screen');
const clip = document.getElementById('clip');
const bezelWrap = document.getElementById('bezel-wrap');
const dot = document.getElementById('dot');
const modeEl = document.getElementById('mode');
const toastEl = document.getElementById('toast');
const foldCreaseEl = document.getElementById('fold-crease');
const kbdPopEl = document.getElementById('kbd-pop');
const typeInputEl = document.getElementById('type-input');
const btnKbd = document.getElementById('btn-kbd');
const btnKbdBksp = document.getElementById('btn-kbd-bksp');
const btnKbdEnter = document.getElementById('btn-kbd-enter');
const btnKbdClose = document.getElementById('btn-kbd-close');
const btnAppearance = document.getElementById('btn-appearance');
const btnMore = document.getElementById('btn-more');
const morePop = document.getElementById('more-pop');
const duoPoseBtns = Array.from(document.querySelectorAll('.duo-pose'));

let pollTimer = null;
let pollInFlight = false;
let orientation = 'portrait';
let appliedRotationDeg = 0;
let lastNatW = 0;
let lastNatH = 0;
let appearance = 'light';
let hingeAngle = 180;
let foldPendingUntil = 0;
let toastTimer = null;

function toast(msg, opts) {
  const warn = Boolean(opts && opts.warn);
  const duration = (opts && opts.durationMs) || (warn ? 3400 : 1900);
  toastEl.textContent = msg;
  toastEl.classList.toggle('warn', warn);
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), duration);
}

function stopPoll() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}

function startPoll() {
  stopPoll();
  dot.className = 'dot poll';
  modeEl.textContent = 'Snapshot · ' + ${JSON.stringify(opts.host)};
  const fetchFrame = () => {
    if (pollInFlight || document.hidden) return;
    pollInFlight = true;
    const next = new Image();
    next.onload = () => { img.src = next.src; pollInFlight = false; applyRotationLayout(); };
    next.onerror = () => { pollInFlight = false; dot.className = 'dot err'; };
    next.src = CFG.basePath + '/frame.png?t=' + Date.now();
  };
  fetchFrame();
  pollTimer = setInterval(fetchFrame, 350);
}

function startStream() {
  stopPoll();
  if (!CFG.hasMjpeg) { startPoll(); return; }
  dot.className = 'dot';
  modeEl.textContent = 'Live MJPEG · ' + ${JSON.stringify(opts.host)};
  img.onerror = () => {
    img.onerror = null;
    toast('MJPEG unavailable, using snapshot polling');
    startPoll();
  };
  img.src = CFG.basePath + '/stream?t=' + Date.now();
}

async function sendInput(payload, opts) {
  try {
    const res = await fetch(CFG.basePath + '/input', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      if (data.code === 'emulator_input_blocked') {
        const btn = document.getElementById('btn-unblock');
        if (btn) btn.style.display = 'inline-flex';
        toast('Touch blocked by Xcode Device Hub — click Unlock Touch');
      } else if (data.code === 'ios_key_unsupported') {
        if (!opts || !opts.silentUnsupported) {
          toast(data.error || 'This key is not supported by Orca iOS Simulator CLI yet');
        }
        return opts && opts.returnDetail ? { ok: false, code: 'ios_key_unsupported' } : false;
      } else {
        toast(data.error || ('Input failed (' + res.status + ')'));
      }
      return false;
    }
    if (payload.action === 'unblock') {
      const btn = document.getElementById('btn-unblock');
      if (btn) btn.style.display = 'none';
      toast('Touch unlocked — reconnecting…');
      setTimeout(startStream, 600);
    }
    return true;
  } catch (e) {
    toast('Connection lost');
    return false;
  }
}

const frameEl = document.getElementById('frame');

function clampNum(v, min, max) { return Math.min(max, Math.max(min, v)); }

function resolveFrameKind(w, h, isDuoInner) {
  if (CFG.isTv) return 'tv';
  if (CFG.isFoldable && hingeAngle <= 15) return 'phone';
  if (CFG.isFoldable && isDuoInner) return 'tablet';
  if (CFG.isTablet) return 'tablet';
  if (/\\biphone\\b/i.test(CFG.name || '')) return 'phone';
  const ratio = w > 0 && h > 0 ? w / h : 9 / 19;
  return ratio > 0.62 && ratio < 1.62 ? 'tablet' : 'phone';
}

function measureChrome(w, h, kind) {
  const shortSide = Math.min(w, h);
  if (kind === 'tv') return { bezel: clampNum(shortSide * 0.016, 6, 12), hardwareOutset: 0, sideButtonThickness: 0, outerRadius: 14, innerRadius: 8 };
  if (kind === 'tablet') {
    const bezel = clampNum(shortSide * 0.026, 8, 22);
    const outerRadius = clampNum(shortSide * 0.065, 24, 56);
    const innerRadius = clampNum(outerRadius - bezel * 0.7, 18, 48);
    return { bezel, hardwareOutset: 0, sideButtonThickness: 0, outerRadius, innerRadius };
  }
  const bezel = clampNum(shortSide * 0.021, 7, 15);
  const hardwareOutset = clampNum(shortSide * 0.012, 3, 7);
  const sideButtonThickness = clampNum(shortSide * 0.01, 3, 6);
  const outerRadius = clampNum(shortSide * 0.135, 44, 92);
  const innerRadius = clampNum(outerRadius - bezel, 34, 82);
  return { bezel, hardwareOutset, sideButtonThickness, outerRadius, innerRadius };
}

function applyRotationLayout() {
  const nw = img.naturalWidth || 390;
  const nh = img.naturalHeight || 844;
  lastNatW = nw;
  lastNatH = nh;
  const canRotate = !CFG.isAndroid && !CFG.isTv;
  const isDuoInner = Boolean(CFG.isFoldable && Math.max(nw, nh) >= 2400);
  if (CFG.isFoldable && img.naturalWidth && Date.now() >= foldPendingUntil) {
    if (!isDuoInner && hingeAngle > 15) updateHingeUI(0);
    else if (isDuoInner && hingeAngle <= 15) updateHingeUI(180);
  }
  const baseDeg = canRotate && isDuoInner && nh > nw ? 90 : 0;
  const orientDeg = !canRotate || nh <= nw
    ? 0
    : orientation === 'landscape_left'
      ? 90
      : orientation === 'landscape_right'
        ? 270
        : 0;
  const totalDeg = (baseDeg + orientDeg) % 360;
  appliedRotationDeg = totalDeg;

  const swap = totalDeg === 90 || totalDeg === 270;
  const targetW = swap ? nh : nw;
  const targetH = swap ? nw : nh;
  const kind = resolveFrameKind(targetW, targetH, isDuoInner);
  const isLandscape = targetW > targetH;
  const paneW = Math.max(120, bezelWrap.clientWidth - 16);
  const paneH = Math.max(120, bezelWrap.clientHeight - 16);
  let scale = Math.min(paneW / targetW, paneH / targetH);
  for (let i = 0; i < 4; i++) {
    const ch = measureChrome(targetW * scale, targetH * scale, kind);
    const extraX = ch.bezel * 2 + (!isLandscape ? ch.hardwareOutset * 2 : 0) + 1;
    const extraY = ch.bezel * 2 + (isLandscape ? ch.hardwareOutset * 2 : 0) + (kind === 'tv' ? 6 : 0) + 1;
    scale = Math.min(Math.max(1, paneW - extraX) / targetW, Math.max(1, paneH - extraY) / targetH);
  }
  const dispW = Math.max(1, Math.floor(targetW * scale));
  const dispH = Math.max(1, Math.floor(targetH * scale));
  const ch = measureChrome(dispW, dispH, kind);
  const isDuoClosed = Boolean(CFG.isFoldable && hingeAngle <= 15);
  const shortSide = Math.min(dispW, dispH);
  const shellW = dispW + ch.bezel * 2;
  const shellH = dispH + ch.bezel * 2;
  const outerR = isDuoClosed ? clampNum(shortSide * 0.095, 30, 52) : ch.outerRadius;
  const innerR = isDuoClosed ? clampNum(outerR - ch.bezel, 22, 42) : ch.innerRadius;
  const spineOuter = clampNum(outerR * 0.18, 6, 10);
  const spineInner = Math.max(3, spineOuter - ch.bezel * 0.65);

  frameEl.classList.toggle('has-hw-buttons', kind === 'phone');
  frameEl.classList.toggle('landscape', kind === 'phone' && isLandscape);
  frameEl.style.setProperty('--bezel', ch.bezel.toFixed(2) + 'px');
  frameEl.style.setProperty('--outer-r', outerR.toFixed(2) + 'px');
  frameEl.style.setProperty('--inner-r', innerR.toFixed(2) + 'px');
  frameEl.style.setProperty('--spine-outer-r', spineOuter.toFixed(2) + 'px');
  frameEl.style.setProperty('--spine-inner-r', spineInner.toFixed(2) + 'px');
  frameEl.style.setProperty('--hw-outset-x', (!isLandscape ? ch.hardwareOutset : 0).toFixed(2) + 'px');
  frameEl.style.setProperty('--hw-outset-y', (isLandscape ? ch.hardwareOutset : 0).toFixed(2) + 'px');
  frameEl.style.setProperty('--hw-inset', Math.max(0, ch.hardwareOutset - ch.sideButtonThickness).toFixed(2) + 'px');
  frameEl.style.setProperty('--hw-thick', ch.sideButtonThickness.toFixed(2) + 'px');
  const btnAxis = isLandscape ? shellW : shellH;
  frameEl.style.setProperty('--hw-action-len', clampNum(btnAxis * 0.04, 18, 34).toFixed(2) + 'px');
  frameEl.style.setProperty('--hw-vol-len', clampNum(btnAxis * 0.08, 34, 64).toFixed(2) + 'px');
  frameEl.style.setProperty('--hw-power-len', clampNum(btnAxis * 0.095, 42, 76).toFixed(2) + 'px');

  clip.style.width = dispW + 'px';
  clip.style.height = dispH + 'px';
  img.style.width = (swap ? dispH : dispW) + 'px';
  img.style.height = (swap ? dispW : dispH) + 'px';
  img.style.transform = totalDeg ? 'rotate(' + totalDeg + 'deg)' : '';
  foldCreaseEl.classList.toggle('horizontal', dispH > dispW);
}
img.addEventListener('load', applyRotationLayout);
window.addEventListener('resize', applyRotationLayout);
setInterval(() => {
  if (img.naturalWidth && (img.naturalWidth !== lastNatW || img.naturalHeight !== lastNatH)) {
    applyRotationLayout();
  }
}, 250);

function toSensorCoords(vx, vy) {
  let rx = vx;
  let ry = vy;
  if (appliedRotationDeg === 90) { rx = vy; ry = 1 - vx; }
  else if (appliedRotationDeg === 180) { rx = 1 - vx; ry = 1 - vy; }
  else if (appliedRotationDeg === 270) { rx = 1 - vy; ry = vx; }
  return {
    x: Number(Math.max(0, Math.min(1, rx)).toFixed(4)),
    y: Number(Math.max(0, Math.min(1, ry)).toFixed(4))
  };
}

function normCoords(ev) {
  const r = clip.getBoundingClientRect();
  if (!r.width || !r.height) return null;
  const vx = Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width));
  const vy = Math.max(0, Math.min(1, (ev.clientY - r.top) / r.height));
  const s = toSensorCoords(vx, vy);
  return { x: s.x, y: s.y, vx, vy, px: ev.clientX - r.left, py: ev.clientY - r.top };
}

function showRipple(px, py) {
  const el = document.createElement('div');
  el.className = 'ripple';
  el.style.left = px + 'px';
  el.style.top = py + 'px';
  clip.appendChild(el);
  requestAnimationFrame(() => el.classList.add('go'));
  setTimeout(() => el.remove(), 260);
}

function interpolateSwipe(p1, p2, steps) {
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    pts.push({
      x: Number((p1.x + (p2.x - p1.x) * t).toFixed(4)),
      y: Number((p1.y + (p2.y - p1.y) * t).toFixed(4))
    });
  }
  return pts;
}

let drag = null;
img.addEventListener('pointerdown', (ev) => {
  if (morePop) morePop.classList.remove('show');
  window.focus();
  if (kbdPopEl.classList.contains('show')) typeInputEl.focus({ preventScroll: true });
  else if (typeof img.focus === 'function') img.focus({ preventScroll: true });
  if (ev.button !== 0 || CFG.isTv) return;
  const pt = normCoords(ev);
  if (!pt) return;
  img.setPointerCapture(ev.pointerId);
  drag = { startX: ev.clientX, startY: ev.clientY, points: [{ x: pt.x, y: pt.y }], lastPx: pt.px, lastPy: pt.py };
});
img.addEventListener('pointermove', (ev) => {
  if (!drag) return;
  const pt = normCoords(ev);
  if (!pt) return;
  const last = drag.points[drag.points.length - 1];
  if (Math.hypot(pt.x - last.x, pt.y - last.y) >= 0.015 && drag.points.length < 24) {
    drag.points.push({ x: pt.x, y: pt.y });
  }
  drag.lastPx = pt.px;
  drag.lastPy = pt.py;
});
function finishDrag(ev) {
  if (!drag) return;
  const state = drag;
  drag = null;
  const pt = normCoords(ev);
  const dist = Math.hypot(ev.clientX - state.startX, ev.clientY - state.startY);
  if (dist < 8) {
    const p = pt || { x: state.points[0].x, y: state.points[0].y, px: state.lastPx, py: state.lastPy };
    showRipple(p.px, p.py);
    iosBkspUnsupportedUntil = 0;
    void sendInput({ action: 'tap', x: p.x, y: p.y });
  } else {
    const endPt = pt ? { x: pt.x, y: pt.y } : state.points[state.points.length - 1];
    const pts = state.points.length >= 8 ? [...state.points, endPt] : interpolateSwipe(state.points[0], endPt, 10);
    void sendInput({ action: 'gesture', points: pts });
  }
}
img.addEventListener('pointerup', finishDrag);
img.addEventListener('pointercancel', () => { drag = null; });

let wheelLock = false;
img.addEventListener('wheel', (ev) => {
  ev.preventDefault();
  if (wheelLock || CFG.isTv) return;
  const pt = normCoords(ev);
  if (!pt) return;
  wheelLock = true;
  const dy = ev.deltaY > 0 ? -0.32 : 0.32;
  const vy2 = Math.max(0.06, Math.min(0.94, pt.vy + dy));
  const pts = interpolateSwipe(toSensorCoords(pt.vx, pt.vy), toSensorCoords(pt.vx, vy2), 10);
  void sendInput({ action: 'gesture', points: pts })
    .finally(() => setTimeout(() => { wheelLock = false; }, 160));
}, { passive: false });

for (const btn of document.querySelectorAll('[data-btn]')) {
  btn.addEventListener('click', () => {
    if (morePop) morePop.classList.remove('show');
    const name = btn.getAttribute('data-btn');
    toast(btn.getAttribute('data-tip') || name);
    void sendInput({ action: 'button', name });
  });
}

const rotateBtn = document.getElementById('btn-rotate');
if (rotateBtn) {
  rotateBtn.addEventListener('click', async () => {
    const next = orientation === 'portrait' ? 'landscape_left' : 'portrait';
    toast(next === 'portrait' ? 'Portrait' : 'Landscape');
    const ok = await sendInput({ action: 'rotate', orientation: next });
    if (ok) {
      orientation = next;
      rotateBtn.classList.toggle('active', next !== 'portrait');
      applyRotationLayout();
    }
  });
}

const hingeSlider = document.getElementById('hinge-slider');
const hingeDeg = document.getElementById('hinge-deg');
function updateHingeUI(deg) {
  hingeAngle = Math.round(Math.max(0, Math.min(180, Number(deg) || 0)));
  if (hingeSlider) hingeSlider.value = String(hingeAngle);
  if (hingeDeg) hingeDeg.textContent = hingeAngle + '°';
  for (const b of duoPoseBtns) {
    const p = Number(b.getAttribute('data-pose'));
    b.classList.toggle('pose-active', (p === 0 && hingeAngle <= 15) || (p === 120 && hingeAngle > 15 && hingeAngle < 165) || (p === 180 && hingeAngle >= 165));
  }
  foldCreaseEl.classList.toggle('show', Boolean(CFG.isFoldable && hingeAngle > 15 && hingeAngle < 165));
  frameEl.classList.toggle('duo-closed', Boolean(CFG.isFoldable && hingeAngle <= 15));
}
async function applyFoldAngle(deg, label) {
  const prev = hingeAngle;
  foldPendingUntil = Date.now() + 20000;
  updateHingeUI(deg);
  applyRotationLayout();
  if (label) toast(label);
  const ok = await sendInput({ action: 'fold', angle: deg });
  if (!ok) {
    foldPendingUntil = 0;
    updateHingeUI(prev);
    applyRotationLayout();
    return;
  }
  foldPendingUntil = Date.now() + 2500;
}
for (const b of duoPoseBtns) {
  b.addEventListener('click', () => {
    const deg = Number(b.getAttribute('data-pose'));
    void applyFoldAngle(deg, deg <= 15 ? 'Closed (0°)' : deg >= 165 ? 'Open (180°)' : 'Partially Open (' + deg + '°)');
  });
}
if (hingeSlider) {
  hingeSlider.addEventListener('input', () => {
    foldPendingUntil = Date.now() + 20000;
    updateHingeUI(Number(hingeSlider.value));
  });
  hingeSlider.addEventListener('change', () => {
    const deg = Number(hingeSlider.value);
    void applyFoldAngle(deg, 'Hinge ' + deg + '°');
  });
}

btnAppearance.addEventListener('click', async () => {
  const next = appearance === 'dark' ? 'light' : 'dark';
  toast(next === 'dark' ? 'Dark Appearance' : 'Light Appearance');
  const ok = await sendInput({ action: 'appearance', style: next });
  if (ok) {
    appearance = next;
    btnAppearance.classList.toggle('active', next === 'dark');
  }
});

for (const btn of document.querySelectorAll('[data-action="screenshot"]')) {
  btn.addEventListener('click', () => {
    const a = document.createElement('a');
    a.href = CFG.basePath + '/frame.png?t=' + Date.now();
    a.download = CFG.name.replace(/[^a-zA-Z0-9_-]+/g, '-') + '.png';
    a.click();
    toast('Downloading screenshot…');
  });
}

if (btnMore && morePop) {
  btnMore.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const show = !morePop.classList.contains('show');
    morePop.classList.toggle('show', show);
    btnMore.classList.toggle('active', show);
  });
  document.addEventListener('click', (ev) => {
    if (!morePop.contains(ev.target) && ev.target !== btnMore) {
      morePop.classList.remove('show');
      btnMore.classList.remove('active');
    }
  });
}

const SPECIAL_LIVE_KEYS = new Set(['Backspace', 'Delete', 'Enter', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End']);
const IOS_UNSUPPORTED_KEYS = new Set(['Delete', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End']);
const ALWAYS_UNSUPPORTED_KEYS = new Set(['PageUp', 'PageDown', 'Insert', 'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12']);
const UNSUPPORTED_EDIT_SHORTCUT_KEYS = new Set(['a', 'c', 'x', 'z', 'backspace', 'delete', 'enter', 'arrowleft', 'arrowright', 'arrowup', 'arrowdown']);
const IS_MAC_HOST = /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent || '');
let keyQueue = [];
let keyDraining = false;
let keyComposing = false;
let keyPulseTimer = null;
let lastKeyWarnAt = 0;
let iosBkspUnsupportedUntil = 0;

function displayKeyName(key) {
  const map = { Backspace: '⌫ Backspace', Delete: 'Delete', Enter: '↵ Enter', Tab: 'Tab', Escape: 'Esc', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown' };
  return map[key] || String(key || '');
}
function formatShortcutLabel(ev) {
  const parts = [];
  if (IS_MAC_HOST) {
    if (ev.ctrlKey) parts.push('⌃');
    if (ev.altKey) parts.push('⌥');
    if (ev.shiftKey) parts.push('⇧');
    if (ev.metaKey) parts.push('⌘');
  } else {
    if (ev.ctrlKey) parts.push('Ctrl+');
    if (ev.altKey) parts.push('Alt+');
    if (ev.shiftKey) parts.push('Shift+');
    if (ev.metaKey) parts.push('Meta+');
  }
  const km = { Backspace: '⌫', Delete: '⌦', Enter: '↵', ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓' };
  const label = km[ev.key] || (ev.key.length === 1 ? ev.key.toUpperCase() : ev.key);
  return parts.join('') + label;
}
function warnUnsupportedInput(msg, isRepeat) {
  const now = Date.now();
  if (isRepeat && now - lastKeyWarnAt < 1200) return;
  lastKeyWarnAt = now;
  toast(msg, { warn: true });
}
function warnIfUnsupportedShortcut(ev) {
  const low = String(ev.key || '').toLowerCase();
  let blocked = false;
  if (ev.metaKey || ev.ctrlKey) {
    if (!ev.altKey && low !== 'v' && low !== '=' && low !== '+' && low !== '-' && low !== '_' && low !== '0' && low !== '1') {
      blocked = (low === 'y' && ev.ctrlKey && !ev.metaKey) || UNSUPPORTED_EDIT_SHORTCUT_KEYS.has(low);
    }
  } else if (ev.altKey) {
    blocked = low === 'backspace' || low === 'delete' || low === 'arrowleft' || low === 'arrowright' || low === 'arrowup' || low === 'arrowdown';
  }
  if (!blocked) return false;
  ev.preventDefault();
  warnUnsupportedInput('Shortcut ' + formatShortcutLabel(ev) + ' cannot be sent to the device yet', Boolean(ev.repeat));
  return true;
}
function openKeyboardBar() {
  kbdPopEl.classList.add('show');
  for (const k of document.querySelectorAll('[data-action="keyboard"]')) k.classList.add('active');
  typeInputEl.focus();
}
function closeKeyboardBar() {
  kbdPopEl.classList.remove('show');
  for (const k of document.querySelectorAll('[data-action="keyboard"]')) k.classList.remove('active');
  typeInputEl.value = '';
  keyComposing = false;
  if (document.activeElement === typeInputEl) typeInputEl.blur();
}
function pulseKeyboardIcon() {
  if (!btnKbd || kbdPopEl.classList.contains('show')) return;
  btnKbd.classList.add('active');
  clearTimeout(keyPulseTimer);
  keyPulseTimer = setTimeout(() => { if (!kbdPopEl.classList.contains('show')) btnKbd.classList.remove('active'); }, 450);
}
function enqueueKeyText(rawText) {
  const text = String(rawText || '').replace(/\\r\\n?/g, '\\n');
  if (!text) return;
  const tail = keyQueue[keyQueue.length - 1];
  if (tail && tail.kind === 'text' && tail.text.length + text.length <= 128) tail.text += text;
  else keyQueue.push({ kind: 'text', text });
  void drainKeyQueue();
}
function enqueueKeyEvent(key, opts) {
  const isRepeat = Boolean(opts && opts.repeat);
  if (ALWAYS_UNSUPPORTED_KEYS.has(key)) {
    warnUnsupportedInput(displayKeyName(key) + ' cannot be sent to the device yet', isRepeat);
    return;
  }
  if (!SPECIAL_LIVE_KEYS.has(key)) return;
  const isIosNonTv = !CFG.isAndroid && !CFG.isTv;
  if (isIosNonTv && IOS_UNSUPPORTED_KEYS.has(key)) {
    warnUnsupportedInput(displayKeyName(key) + ' is not supported by Orca iOS Simulator CLI yet', isRepeat);
    return;
  }
  if (isIosNonTv && key === 'Backspace' && Date.now() < iosBkspUnsupportedUntil) {
    warnUnsupportedInput('iOS Simulator CLI cannot send hardware Backspace while the on-screen keyboard is hidden', isRepeat);
    return;
  }
  const tail = keyQueue[keyQueue.length - 1];
  if (tail && tail.kind === 'key' && tail.key === key && tail.count < 20) {
    tail.count++;
    tail.repeat = tail.repeat && isRepeat;
  } else {
    keyQueue.push({ kind: 'key', key, count: 1, repeat: isRepeat });
  }
  void drainKeyQueue();
}
async function drainKeyQueue() {
  if (keyDraining) return;
  keyDraining = true;
  kbdPopEl.classList.add('busy');
  try {
    while (keyQueue.length) {
      const item = keyQueue.shift();
      const payload = item.kind === 'text' ? { action: 'type', text: item.text } : { action: 'key', key: item.key, count: item.count };
      const res = await sendInput(payload, { silentUnsupported: true, returnDetail: true });
      if (res && typeof res === 'object' && res.code === 'ios_key_unsupported') {
        if (item.key === 'Backspace') iosBkspUnsupportedUntil = Date.now() + 6000;
        warnUnsupportedInput(
          item.key === 'Backspace'
            ? 'iOS Simulator CLI cannot send hardware Backspace while the on-screen keyboard is hidden'
            : displayKeyName(item.key) + ' is not supported by Orca iOS Simulator CLI yet',
          Boolean(item.repeat)
        );
        while (keyQueue.length && keyQueue[0].kind === 'key' && keyQueue[0].key === item.key) keyQueue.shift();
      }
    }
  } finally {
    keyDraining = false;
    if (!keyQueue.length) kbdPopEl.classList.remove('busy');
    else void drainKeyQueue();
  }
}

for (const btn of document.querySelectorAll('[data-action="keyboard"]')) {
  btn.addEventListener('click', () => {
    if (kbdPopEl.classList.contains('show')) closeKeyboardBar();
    else openKeyboardBar();
  });
}
for (const btn of [btnKbdBksp, btnKbdEnter]) btn.addEventListener('mousedown', (ev) => ev.preventDefault());
btnKbdBksp.addEventListener('click', () => enqueueKeyEvent('Backspace', { repeat: false }));
btnKbdEnter.addEventListener('click', () => enqueueKeyEvent('Enter', { repeat: false }));
btnKbdClose.addEventListener('click', () => closeKeyboardBar());
kbdPopEl.addEventListener('submit', (ev) => {
  ev.preventDefault();
  const leftover = typeInputEl.value;
  if (leftover) { typeInputEl.value = ''; enqueueKeyText(leftover); }
});
typeInputEl.addEventListener('compositionstart', () => { keyComposing = true; });
typeInputEl.addEventListener('compositionend', (ev) => {
  keyComposing = false;
  const text = typeInputEl.value || (ev && ev.data) || '';
  typeInputEl.value = '';
  if (text) enqueueKeyText(text);
});
typeInputEl.addEventListener('blur', () => { keyComposing = false; });
typeInputEl.addEventListener('input', (ev) => {
  if (keyComposing || (ev && ev.isComposing)) return;
  const text = typeInputEl.value;
  if (!text) return;
  typeInputEl.value = '';
  enqueueKeyText(text);
});
typeInputEl.addEventListener('paste', (ev) => {
  const text = ev.clipboardData ? ev.clipboardData.getData('text') : '';
  if (!text) return;
  ev.preventDefault();
  enqueueKeyText(text);
});
typeInputEl.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') { ev.preventDefault(); closeKeyboardBar(); return; }
  if (keyComposing || ev.isComposing || ev.keyCode === 229) return;
  if (!typeInputEl.value && warnIfUnsupportedShortcut(ev)) return;
  if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
  if ((SPECIAL_LIVE_KEYS.has(ev.key) || ALWAYS_UNSUPPORTED_KEYS.has(ev.key)) && !typeInputEl.value) {
    ev.preventDefault();
    enqueueKeyEvent(ev.key, { repeat: Boolean(ev.repeat) });
  }
});
window.addEventListener('paste', (ev) => {
  if (document.activeElement === typeInputEl || (morePop && morePop.classList.contains('show'))) return;
  const text = ev.clipboardData ? ev.clipboardData.getData('text') : '';
  if (!text) return;
  ev.preventDefault();
  pulseKeyboardIcon();
  enqueueKeyText(text);
});
window.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') {
    if (morePop && morePop.classList.contains('show')) { morePop.classList.remove('show'); if (btnMore) btnMore.classList.remove('active'); return; }
    if (kbdPopEl.classList.contains('show')) { closeKeyboardBar(); return; }
  }
  if (document.activeElement === typeInputEl) return;
  if (CFG.isTv) {
    if (warnIfUnsupportedShortcut(ev)) return;
    const map = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right', Enter: 'select', Escape: 'menu', ' ': 'play_pause' };
    const btn = map[ev.key];
    if (btn) {
      ev.preventDefault();
      toast(btn);
      void sendInput({ action: 'button', name: btn });
      return;
    }
    if (ev.key === 'Backspace' || ev.key === 'Delete') { ev.preventDefault(); enqueueKeyEvent(ev.key, { repeat: Boolean(ev.repeat) }); }
    return;
  }
  if (morePop && morePop.classList.contains('show')) return;
  const activeTag = document.activeElement && document.activeElement.tagName;
  if (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT' || activeTag === 'BUTTON' || activeTag === 'A') return;
  if (ev.isComposing || ev.key === 'Process' || ev.keyCode === 229) { openKeyboardBar(); return; }
  if (warnIfUnsupportedShortcut(ev)) return;
  if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
  if (SPECIAL_LIVE_KEYS.has(ev.key) || ALWAYS_UNSUPPORTED_KEYS.has(ev.key)) { ev.preventDefault(); pulseKeyboardIcon(); enqueueKeyEvent(ev.key, { repeat: Boolean(ev.repeat) }); return; }
  if (ev.key.length === 1) { ev.preventDefault(); pulseKeyboardIcon(); enqueueKeyText(ev.key); }
});

document.getElementById('btn-reload').addEventListener('click', () => { toast('Reconnecting…'); startStream(); });
const unblockBtn = document.getElementById('btn-unblock');
if (unblockBtn) {
  unblockBtn.addEventListener('click', () => { toast('Unlocking touch input…'); void sendInput({ action: 'unblock' }); });
}
startStream();
</script>
</body>
</html>`
}
