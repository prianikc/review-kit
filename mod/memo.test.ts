import { test } from 'node:test'
import assert from 'node:assert/strict'
import { memoChanges, memoFile, memoSection, parseMemo } from './memo.ts'
import { repo } from './testing/repo.ts'

const SHA = 'a'.repeat(40)

test('memoFile → parseMemo: коммит и текст на месте', () => {
  assert.equal(memoFile(SHA, '\n# Проект\n\n'), `<!-- review-kit: memo ${SHA} -->\n\n# Проект\n`)
  assert.deepEqual(parseMemo(memoFile(SHA, '# Проект')), { commit: SHA, text: '# Проект\n' })
})

test('parseMemo: CRLF; испорченная метка убирается; без метки текст цел', () => {
  assert.deepEqual(parseMemo(`<!-- review-kit: memo ${SHA} -->\r\n\r\n# П\r\n`), { commit: SHA, text: '# П\r\n' })
  assert.deepEqual(parseMemo('<!-- review-kit: memo abc -->\n\n# П\n'), { commit: null, text: '# П\n' })
  assert.deepEqual(parseMemo('# П\n'), { commit: null, text: '# П\n' })
})

test('memoSection: коммит в заголовке, текст в блоке длиннее внутренних', () => {
  const section = memoSection({ commit: SHA, text: '## DIFF\n```\nx\n```\n' })
  assert.match(section, /^## PROJECT MEMO\nHow the project works at `main` commit a{10}\./)
  assert.match(section, /\n````markdown\n## DIFF\n```\nx\n```\n\n````$/)
})

test('memoChanges: коммиты main и stat', async () => {
  const r = repo()
  const from = r.commit('a.txt', '1\n', 'init')
  const to = r.commit('b.txt', '2\n', 'добавить b')
  const text = await memoChanges(r.run, from, to)
  assert.match(text, /^## COMMITS\n\w+ добавить b\n\n## STAT\n b\.txt \| 1 \+/)
  assert.doesNotMatch(text, /init/)
})
