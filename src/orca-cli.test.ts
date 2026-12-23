import { assert, test } from 'orca/testing'
import {
  REMOTE_BRIDGE_ENABLE_CMD,
  SENTINEL_DONE_RE,
  SENTINEL_NOCLI_RE,
  isBotFolderWorkspace,
  isSyntheticWorkspaceId,
  parseBridgeEnableOutput,
  parseEnvironmentHost,
  parseOrcaEmulatorDevices,
  parseOrcaErrorOutput,
  rankBotTargetOptions,
  worktreeSelector
} from './orca-cli'

test('parseEnvironmentHost prefers preferredEndpointId and extracts hostname', () => {
  assert.equal(
    parseEnvironmentHost(
      [
        { id: 'relay', endpoint: 'wss://relay.example.com/ws' },
        { id: 'lan', endpoint: 'ws://192.0.2.10:6768' }
      ],
      'lan'
    ),
    '192.0.2.10'
  )
  assert.equal(parseEnvironmentHost([{ id: 'bad', endpoint: 'not-a-url' }]), undefined)
  assert.equal(parseEnvironmentHost([]), undefined)
})

test('parseOrcaEmulatorDevices parses iPhone Duo, Apple TV 4K, and Android devices', () => {
  const devices = parseOrcaEmulatorDevices([
    {
      backend: 'ios',
      id: 'C79AA856-3A55-435B-B6FF-0F346A185CFC',
      name: 'iPhone Duo',
      state: 'booted',
      detail: 'com.apple.CoreSimulator.SimRuntime.iOS-27-2-iPhone19-4',
      isAvailable: true
    },
    {
      backend: 'ios',
      id: 'EA345167-98D3-40A8-A4BC-4BC48DE83FEB',
      name: 'Apple TV 4K (4th generation)',
      state: 'shutdown',
      detail: 'com.apple.CoreSimulator.SimRuntime.tvOS-27-2',
      isAvailable: true
    },
    {
      backend: 'android',
      id: 'Pixel_9_Pro',
      name: 'Pixel 9 Pro',
      state: 'shutdown',
      detail: 'API 36',
      isAvailable: true
    },
    {
      backend: 'android',
      id: '3A281FDH',
      name: 'Pixel 9a',
      state: 'connected',
      detail: 'Android 16',
      isAvailable: true
    },
    {
      backend: 'ios',
      id: 'UNAVAILABLE',
      name: 'Old Sim',
      state: 'shutdown',
      detail: 'com.apple.CoreSimulator.SimRuntime.iOS-17-0',
      isAvailable: false
    }
  ])

  assert.equal(devices.length, 4)
  assert.deepEqual(
    devices.map((d) => ({
      udid: d.udid,
      platform: d.platform,
      kind: d.kind,
      state: d.state,
      os: d.os,
      osFamily: d.osFamily ?? null
    })),
    [
      { udid: 'C79AA856-3A55-435B-B6FF-0F346A185CFC', platform: 'ios', kind: 'simulator', state: 'booted', os: '27.2', osFamily: null },
      { udid: 'EA345167-98D3-40A8-A4BC-4BC48DE83FEB', platform: 'ios', kind: 'simulator', state: 'shutdown', os: '27.2', osFamily: 'tvos' },
      { udid: 'Pixel_9_Pro', platform: 'android', kind: 'simulator', state: 'shutdown', os: 'API 36', osFamily: null },
      { udid: '3A281FDH', platform: 'android', kind: 'device', state: 'connected', os: 'Android 16', osFamily: null }
    ]
  )
})

test('worktreeSelector preserves already-qualified selectors and qualifies bare ids', () => {
  assert.equal(
    worktreeSelector('identity:wt2:local:d86a4a93-3acb-406a-873a-2bfdcccafce9'),
    'identity:wt2:local:d86a4a93-3acb-406a-873a-2bfdcccafce9'
  )
  assert.equal(
    worktreeSelector('wt2:local:d86a4a93-3acb-406a-873a-2bfdcccafce9'),
    'identity:wt2:local:d86a4a93-3acb-406a-873a-2bfdcccafce9'
  )
  assert.equal(worktreeSelector('folder:db3675c8-1564-44d7-a600-d6862fbb436f'), 'folder:db3675c8-1564-44d7-a600-d6862fbb436f')
  assert.equal(worktreeSelector('repo-1::/Users/dev/App'), 'id:repo-1::/Users/dev/App')
  assert.equal(worktreeSelector('id:repo-1::/Users/dev/App'), 'id:repo-1::/Users/dev/App')
  assert.equal(worktreeSelector('/Users/dev/App'), 'path:/Users/dev/App')
  assert.equal(worktreeSelector('active'), 'active')
})

test('parseOrcaErrorOutput extracts human-readable nextSteps instead of _meta.runtimeId', () => {
  const payload = JSON.stringify({
    ok: false,
    error: {
      code: 'selector_not_found',
      message: 'selector_not_found',
      data: { nextSteps: ['No Orca workspace matched the worktree selector "foo".'] }
    },
    _meta: { runtimeId: '70395671-e32e-4efd-9a63-4458de97c7c3' }
  })
  assert.equal(parseOrcaErrorOutput(payload), 'No Orca workspace matched the worktree selector "foo".')
  assert.equal(parseOrcaErrorOutput('not json'), undefined)
})

test('REMOTE_BRIDGE_ENABLE_CMD never triggers sentinel regexes on PTY command echo', () => {
  assert.equal(SENTINEL_DONE_RE.test(REMOTE_BRIDGE_ENABLE_CMD), false)
  assert.equal(SENTINEL_NOCLI_RE.test(REMOTE_BRIDGE_ENABLE_CMD), false)
  assert.equal(SENTINEL_DONE_RE.test(`$ ${REMOTE_BRIDGE_ENABLE_CMD}\n__MB_DONE__\n`), true)
  assert.equal(SENTINEL_NOCLI_RE.test(`$ ${REMOTE_BRIDGE_ENABLE_CMD}\n__MB_NOCLI__\n__MB_DONE__\n`), true)
  const parsed = parseBridgeEnableOutput(
    `n" NOCLI; fi; printf "\\n__MB_%s__\\n" DONE'\nRemote Bridge Server listening on http://0.0.0.0:47821\nToken: demo_Tok_AbCdEf123456\n\n__MB_DONE__\n`
  )
  assert.equal(parsed.token, 'demo_Tok_AbCdEf123456')
  assert.equal(parsed.port, 47821)
})

test('isBotFolderWorkspace, isSyntheticWorkspaceId, and rankBotTargetOptions prioritize bound/owned/matched repos', () => {
  assert.equal(isBotFolderWorkspace('folder:abc', '/Users/dev/.orca/bots/my-bot'), true)
  assert.equal(isBotFolderWorkspace('folder:abc', '/Users/dev/notes', true), true)
  assert.equal(isBotFolderWorkspace('folder:abc', '/Users/dev/notes', false), false)
  assert.equal(isBotFolderWorkspace('wt-123', '/Users/dev/.orca/bots/my-bot', true), false)
  assert.equal(isSyntheticWorkspaceId('repo:repo-1'), true)

  const ranked = rankBotTargetOptions(
    [
      { id: 'repo:home', name: '~', branch: '', path: '/Users/dev', repo: '~', isProjectRoot: true },
      { id: 'wt-other', name: 'feature', branch: 'feat/other', path: '/w/other', repo: 'OtherApp', lastActivityAt: 900 },
      { id: 'repo:fl', name: 'flutter', branch: '', path: '/w/fl-main', repo: 'flutter', repoId: 'r-fl', isProjectRoot: true },
      { id: 'wt-fl-main', name: 'main', branch: 'main', path: '/w/fl-main', repo: 'flutter', repoId: 'r-fl', lastActivityAt: 200 },
      { id: 'wt-fl-sdk', name: 'sdk-upgrade', branch: 'feat/sdk', path: '/w/fl-sdk', repo: 'flutter', repoId: 'r-fl', lastActivityAt: 500 },
      { id: 'wt-owned', name: 'bot-branch', branch: 'bot/fix', path: '/w/owned', repo: 'AlphaApp', bot: 'FlutterDev', lastActivityAt: 300 }
    ],
    {
      botWorkspaceId: 'folder:bot-fl',
      botName: 'FlutterDev',
      specialty: 'Owns the `flutter` mobile repository and fixes build regressions.'
    }
  )
  // `~` filtered out; `/w/fl-main` deduplicated keeping worktree over project root;
  // botOwned ranks first, then backtick-matched `flutter` worktrees sorted by recency, then others.
  assert.deepEqual(
    ranked.map((o) => [o.id, Boolean(o.botOwned), Boolean(o.recommended)]),
    [
      ['wt-owned', true, true],
      ['wt-fl-sdk', false, true],
      ['wt-fl-main', false, true],
      ['wt-other', false, false]
    ]
  )

  // Explicit boundProjectId outranks everything else.
  const boundRanked = rankBotTargetOptions(
    [
      { id: 'wt-owned', name: 'owned', branch: 'main', path: '/w/owned', repo: 'Other', bot: 'Helper', projectId: 'p-other' },
      { id: 'wt-bound', name: 'main', branch: 'main', path: '/w/bound', repo: 'BoundApp', projectId: 'p-bound' }
    ],
    {
      botWorkspaceId: 'folder:bot-1',
      botName: 'Helper',
      boundProjectId: 'p-bound'
    }
  )
  assert.equal(boundRanked[0]?.id, 'wt-bound')
  assert.equal(boundRanked[0]?.recommended, true)
})
