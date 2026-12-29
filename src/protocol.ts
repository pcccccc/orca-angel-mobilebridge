// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type { SupportedLocale } from './i18n'
import type {
  AppleOsFamily,
  BridgeServerStatus,
  Device,
  MobileBridgeState,
  WorkspaceConfig,
  XcodeStorageCleanRequest,
  XcodeStorageCleanResult,
  XcodeStorageReport
} from './types'
import type { PreviewFrameChunk, PreviewFrameResponse, PreviewPanelState } from './remote/preview-pump'

export {}

declare module 'orca' {
  interface PluginRequests {
    /** Returns the resolved UI language + translated strings matching Orca's `window.orca.locale`. */
    'i18n.get': {
      input: { locale?: string }
      output: { lang: SupportedLocale; dict: Record<string, string> }
    }
    /** Everything the panel draws for the focused workspace. */
    'state.get': { output: MobileBridgeState }
    /** Schemes of the selected project (cached unless `refresh`). */
    'schemes.list': {
      input: { refresh?: boolean }
      output: { schemes: string[]; appSchemes: string[]; configurations?: string[]; error?: string }
    }
    /** Simulators and physical devices for the focused host. */
    'devices.list': { output: { devices: Device[]; error?: string } }
    /** Merges into the focused workspace's config and answers the new state. */
    'config.update': { input: Partial<WorkspaceConfig>; output: MobileBridgeState }
    /** Build & run the focused workspace with its config. */
    run: { output: MobileBridgeState }
    /** Stop the focused workspace's run, or the one identified by `key` / `path`. */
    stop: { input: { path?: string; key?: string }; output: MobileBridgeState }
    /** Shows the worktree at `key` / `path` in Orca, or its run's terminal. */
    'worktree.show': { input: { path: string; key?: string; terminal?: boolean }; output: { shown: boolean } }
    /** Opens a run's build log or crash report in the default text editor (downloads remote logs first). */
    'log.open': { input: { kind: 'build' | 'crash'; key?: string; path?: string }; output: { opened: boolean; path?: string; error?: string } }
    /** Reads the formatted tail of a run's live console or build log for inline display. */
    'log.tail': { input: { key?: string; path?: string; kind?: 'out' | 'build' }; output: { ok: boolean; content?: string; error?: string } }
    /** Sends a build failure or crash summary + log tail to the worktree's AI chat agent (or the focused Bot). */
    'ai.fix': {
      input: { key?: string; path?: string }
      output: { sent: boolean; opened?: boolean; mode?: 'chat' | 'launched' | 'bot'; agent?: string; title?: string; message?: string }
    }
    /** Binds the focused Bot page to a selectable worktree or repository on the Bot's host. */
    'bot.selectWorkspace': {
      input: { path?: string; id?: string; refresh?: boolean }
      output: MobileBridgeState
    }
    /** Attaches the current (or requested) simulator/emulator/Android device and opens the live preview panel. */
    'preview.open': {
      input: { udid?: string; key?: string; envId?: string; focusPanel?: boolean; syncDestination?: boolean }
      output: { attached: boolean; previewUrl?: string; message?: string; syncedDestination?: boolean }
    }
    /** Lists previewable simulators/emulators for the selected (or active preview / focused) host. */
    'preview.devices': {
      input: { refresh?: boolean; envId?: string }
      output: {
        devices: Device[]
        host?: string
        isRemote?: boolean
        selectedHostId?: string
        activeHostId?: string
        hosts?: Array<{ id: string; name: string; isRemote: boolean }>
        activeUdid?: string
        workspaceKey?: string
        error?: string
      }
    }
    /** Current Device Preview panel state (active device, host, mode). */
    'preview.state': { output: PreviewPanelState }
    /** Registers or renews a Device Preview panel's push subscription (heartbeat every ~4.5s). */
    'preview.subscribe': {
      input: { active: boolean; reset?: boolean; webCodecs?: boolean; h264Fallback?: boolean }
      output: PreviewPanelState
    }
    /** Pull fallback for fetching a single live frame chunk. */
    'preview.frame': {
      input: { afterSeq?: number; seq?: number; offset?: number; maxChunk?: number }
      output: PreviewFrameResponse
    }
    /** Sends interactive touch/swipe/type/button/rotate/unblock input from the Device Preview panel. */
    'preview.input': {
      input: Record<string, unknown>
      output: { ok: boolean; code?: string; error?: string }
    }
    /** Saves remote connection settings (Bridge token / URL / SSH target) and retries connecting. */
    'remote.configure': {
      input: {
        envId?: string
        bridgeToken?: string
        bridgeUrl?: string
        sshTarget?: string
        mode?: 'auto' | 'bridge' | 'ssh'
      }
      output: MobileBridgeState
    }
    /** Re-probes the focused remote host and reloads its projects. */
    'remote.retry': { output: MobileBridgeState }
    /** Opt-in guided setup: checks Angel MobileBridge on `envId`, enables its Bridge Server over Orca, saves token per-host, and probes connection. */
    'remote.autoSetup': {
      input: { envId: string }
      output: {
        ok: boolean
        connected?: boolean
        isRelay?: boolean
        code?: 'not_installed' | 'disabled' | 'no_worktree' | 'timeout' | 'token_missing' | 'not_found' | 'error'
        message?: string
        state: MobileBridgeState
      }
    }
    /** Dismisses the proactive remote setup prompt for a specific paired Mac `envId` (can still be configured anytime from Remote Bridge). */
    'remote.dismissSetup': {
      input: { envId: string }
      output: MobileBridgeState
    }
    /** Returns this Mac's local Remote Bridge Server status (including token for Copy Token). */
    'bridge.status': {
      input: { refresh?: boolean }
      output: BridgeServerStatus
    }
    /** Enables or disables this Mac's local Remote Bridge Server and returns the updated state. */
    'bridge.toggle': {
      input: { enabled: boolean }
      output: MobileBridgeState
    }
    /** Create (or reuse) the "<worktree> iPhone" / "<worktree> Apple TV" simulator from `baseUdid`'s model and OS, and select it. */
    'simulator.createForWorktree': {
      input: { baseUdid: string; osFamily?: AppleOsFamily }
      output: { state: MobileBridgeState; device: Device }
    }
    /** Shuts down a booted iOS/tvOS simulator or Android emulator on the local or remote host. */
    'simulator.shutdown': {
      input: { udid: string; platform: 'ios' | 'android'; key?: string; envId?: string }
      output: { ok: boolean; error?: string }
    }
    /** Sends Hot Reload (`SIGUSR1`) or Hot Restart (`SIGUSR2`) to a running Flutter debug app. */
    'flutter.signal': {
      input: { signal: 'hotReload' | 'hotRestart'; key?: string; path?: string }
      output: { ok: boolean; message?: string }
    }
    /** Scans macOS Xcode & Simulator storage usage on the local Mac or a paired remote Mac. */
    'storage.scan': {
      input: { envId?: string; refresh?: boolean }
      output: {
        ok: boolean
        selectedHostId: string
        hosts: Array<{ id: string; name: string; isRemote: boolean }>
        report?: XcodeStorageReport
        upgradeRequired?: boolean
        error?: string
      }
    }
    /** Executes a strictly allowlisted Xcode storage cleanup action on the selected host. */
    'storage.clean': {
      input: { envId?: string; request: XcodeStorageCleanRequest }
      output: XcodeStorageCleanResult & { upgradeRequired?: boolean }
    }
  }
  interface PluginPanelEvents {
    /** Posted after the focused workspace, its config or its run changes. */
    'state.changed': MobileBridgeState
    /** Live build log tail streamed in-place while a workspace is preparing/building/installing. */
    'run.log': { key: string; liveLog: string }
    /** Posted when the active Device Preview session changes. */
    'preview.changed': PreviewPanelState
    /** Live frame chunk pushed directly from worker to the subscribed Device Preview panel. */
    'preview.chunk': PreviewFrameChunk
  }
}
