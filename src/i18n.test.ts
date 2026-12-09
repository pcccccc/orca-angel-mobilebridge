import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CATALOGS, SUPPORTED_LOCALES, catalogFor, normalizeLocale, t, type I18nKey } from './i18n'

function placeholders(str: string): string[] {
  return [...str.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]!).sort()
}

test('all 11 Orca UI languages have complete key and placeholder parity', () => {
  assert.deepEqual([...SUPPORTED_LOCALES], ['en', 'zh', 'zh-Hant', 'ko', 'ja', 'es', 'fr', 'pt', 'ru', 'tr', 'de'])
  const enKeys = Object.keys(CATALOGS.en) as I18nKey[]
  assert.ok(enKeys.length > 100)

  for (const lang of SUPPORTED_LOCALES) {
    const dict = CATALOGS[lang]
    assert.ok(dict, `Missing catalog for ${lang}`)
    assert.deepEqual(Object.keys(dict).sort(), [...enKeys].sort(), `Key mismatch in ${lang}`)
    for (const key of enKeys) {
      assert.ok(dict[key].trim().length > 0, `Empty translation for ${lang}.${key}`)
      assert.deepEqual(
        placeholders(dict[key]),
        placeholders(CATALOGS.en[key]),
        `Placeholder mismatch for ${lang}.${key}`
      )
    }
  }
})

test('normalizeLocale maps BCP-47 tags accurately to Orca UI languages', () => {
  assert.equal(normalizeLocale('en'), 'en')
  assert.equal(normalizeLocale('en-US'), 'en')
  assert.equal(normalizeLocale('en_GB'), 'en')
  assert.equal(normalizeLocale('zh'), 'zh')
  assert.equal(normalizeLocale('zh-CN'), 'zh')
  assert.equal(normalizeLocale('zh-Hans'), 'zh')
  assert.equal(normalizeLocale('zh-SG'), 'zh')
  assert.equal(normalizeLocale('zh-Hant'), 'zh-Hant')
  assert.equal(normalizeLocale('zh-TW'), 'zh-Hant')
  assert.equal(normalizeLocale('zh-HK'), 'zh-Hant')
  assert.equal(normalizeLocale('zh_MO'), 'zh-Hant')
  assert.equal(normalizeLocale('ko-KR'), 'ko')
  assert.equal(normalizeLocale('ja-JP'), 'ja')
  assert.equal(normalizeLocale('es-419'), 'es')
  assert.equal(normalizeLocale('fr-CA'), 'fr')
  assert.equal(normalizeLocale('pt-BR'), 'pt')
  assert.equal(normalizeLocale('ru-RU'), 'ru')
  assert.equal(normalizeLocale('tr-TR'), 'tr')
  assert.equal(normalizeLocale('de-AT'), 'de')
  assert.equal(normalizeLocale(''), 'en')
  assert.equal(normalizeLocale('sv-SE'), 'en')
})

test('catalogFor and t() interpolate variables cleanly', () => {
  assert.equal(catalogFor('zh-CN').lang, 'zh')
  assert.equal(catalogFor('zh-TW').lang, 'zh-Hant')
  assert.equal(t('zh-CN', 'remote.connectTitle', { name: 'Mac-Studio' }), '连接到 Mac-Studio')
  assert.equal(t('zh-TW', 'remote.connectTitle', { name: 'Mac-Studio' }), '連線至 Mac-Studio')
  assert.equal(t('ja-JP', 'step.of', { step: 2, total: 4 }), 'ステップ 2 / 4')
  assert.equal(t('en', 'preview.zoomFitPctTip', { pct: 85 }), 'Fit (85%) · ⌘0')
})
