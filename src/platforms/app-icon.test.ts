import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { findAppIcon } from './app-icon'

// Valid 1x1 blue PNG
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
)

test('findAppIcon discovers iOS AppIcon.appiconset from Contents.json', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mobilebridge-icon-ios-'))
  try {
    const iconSet = join(root, 'iOS', 'DemoApp', 'Assets.xcassets', 'AppIcon.appiconset')
    await mkdir(iconSet, { recursive: true })
    await writeFile(join(iconSet, 'AppLogo.png'), TINY_PNG)
    await writeFile(
      join(iconSet, 'Contents.json'),
      JSON.stringify({
        images: [
          { filename: 'AppLogo.png', idiom: 'universal', platform: 'ios', size: '1024x1024' }
        ]
      })
    )
    const uri = await findAppIcon(root, 'ios')
    assert.ok(uri && uri.startsWith('data:image/png;base64,'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('findAppIcon discovers Android mipmap-xxhdpi ic_launcher.png', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mobilebridge-icon-android-'))
  try {
    const resDir = join(root, 'app', 'src', 'main', 'res', 'mipmap-xxhdpi')
    await mkdir(resDir, { recursive: true })
    await writeFile(join(resDir, 'ic_launcher.png'), TINY_PNG)
    const uri = await findAppIcon(root, 'android')
    assert.ok(uri && uri.startsWith('data:image/png;base64,'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('findAppIcon rejects path traversal, external symlinks, and non-image bytes', async () => {
  const outer = await mkdtemp(join(tmpdir(), 'mobilebridge-icon-sec-'))
  try {
    const secretFile = join(outer, 'secret.png')
    await writeFile(secretFile, TINY_PNG)
    const root = join(outer, 'repo')
    const iconSet = join(root, 'Assets.xcassets', 'AppIcon.appiconset')
    await mkdir(iconSet, { recursive: true })
    await symlink(secretFile, join(iconSet, 'link.png'))
    await writeFile(join(iconSet, 'fake.png'), 'not-a-real-png-secret')
    await writeFile(
      join(iconSet, 'Contents.json'),
      JSON.stringify({
        images: [
          { filename: '../../../secret.png', idiom: 'universal', platform: 'ios', size: '1024x1024' },
          { filename: 'link.png', idiom: 'universal', platform: 'ios', size: '1024x1024' },
          { filename: 'fake.png', idiom: 'universal', platform: 'ios', size: '1024x1024' }
        ]
      })
    )
    const uri = await findAppIcon(root, 'ios')
    assert.equal(uri, undefined)
  } finally {
    await rm(outer, { recursive: true, force: true })
  }
})
