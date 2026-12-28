import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { useProviderForTests } from './forge.ts'
import { prepareMemo, saveMemo } from './memo.ts'
import { selfClean } from './start.ts'
import { fakeProvider } from '../forge/fake.ts'
import { memoFile } from '../memo.ts'
import { fakeEngine } from '../testing/engine.ts'
import { repo } from '../testing/repo.ts'

afterEach(() => useProviderForTests(undefined))

function project() {
  const r = repo(); r.origin()
  const first = r.commit('a.txt', '1\n', 'init'); r.git('push', '-q', 'origin', 'main')
  const memo = join(r.dir, '.notes/project-memo.md')
  return { r, first, memo, $: fakeEngine({ root: r.dir }).$ }
}

function put(path: string, text: string) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text)
}

const draftOf = (dir: string) => join(dir, '.review-kit/memo.md')

test('первый прогон: missing → сохранение заводит .notes вне git → fresh', async () => {
  const { r, first, memo, $ } = project()
  assert.equal(await prepareMemo($), `memo: missing\ncommit: ${first}\nfrom: none\ndraft: ${draftOf(r.dir)}`)
  put(draftOf(r.dir), '# Проект\n')
  assert.equal(await saveMemo($, { commit: first, from: 'none' }), `saved: ${memo}`)
  assert.equal(readFileSync(memo, 'utf8'), memoFile(first, '# Проект'))
  assert.equal(r.git('status', '--porcelain'), '')
  assert.match(await prepareMemo($), /^memo: fresh\n/)
})

test('main изменился: stale, список изменений, ручные правки — в черновике', async () => {
  const { r, first, memo, $ } = project()
  put(memo, memoFile(first, '# Проект\nправка руками'))
  const next = r.commit('b.txt', '2\n', 'добавить b'); r.git('push', '-q', 'origin', 'main')
  const changes = join(r.dir, '.review-kit/memo-changes.md')
  assert.equal(await prepareMemo($), `memo: stale\ncommit: ${next}\nfrom: ${first}\ndraft: ${draftOf(r.dir)}\nchanges: ${changes}`)
  assert.equal(readFileSync(draftOf(r.dir), 'utf8'), '# Проект\nправка руками\n')
  assert.match(readFileSync(changes, 'utf8'), /добавить b/)
})

test('main переписан или метка испорчена: rebuild, старый текст в черновике', async () => {
  const { r, first, memo, $ } = project()
  put(memo, memoFile('b'.repeat(40), '# Старая'))
  assert.match(await prepareMemo($), new RegExp(`^memo: rebuild\\ncommit: ${first}\\nfrom: b{40}\\n`))
  assert.equal(readFileSync(draftOf(r.dir), 'utf8'), '# Старая\n')
  put(memo, '# Без метки\n')
  assert.match(await prepareMemo($), /^memo: rebuild\n.*\nfrom: none\n/)
})

test('missing: черновик прошлого раза убран', async () => {
  const { r, $ } = project()
  put(draftOf(r.dir), 'чужое')
  await prepareMemo($)
  assert.equal(existsSync(draftOf(r.dir)), false)
})

test('нет origin/main: ошибка, памятка цела', async () => {
  const r = repo()
  const first = r.commit('a.txt', '1\n', 'init')
  const memo = join(r.dir, '.notes/project-memo.md')
  put(memo, memoFile(first, '# Проект'))
  await assert.rejects(prepareMemo(fakeEngine({ root: r.dir }).$), /^Error: origin\/main не получен/)
  assert.equal(readFileSync(memo, 'utf8'), memoFile(first, '# Проект'))
})

test('memo_save: чужой коммит, пустой черновик, параллельное обновление — отказ без записи', async () => {
  const { r, first, memo, $ } = project()
  await prepareMemo($)
  assert.match(await saveMemo($, { commit: 'HEAD', from: 'none' }), /^not saved: коммит HEAD не из origin\/main/)
  assert.match(await saveMemo($, { commit: 'c'.repeat(40), from: 'none' }), /^not saved: коммит c{40} не из origin\/main/)
  assert.match(await saveMemo($, { commit: first, from: 'none' }), /^not saved: черновик .* пуст/)
  put(draftOf(r.dir), ' \n')
  assert.match(await saveMemo($, { commit: first, from: 'none' }), /^not saved: черновик .* пуст/)
  assert.equal(existsSync(memo), false)
  put(draftOf(r.dir), '# Моя')
  put(memo, memoFile(first, '# Другого ревью'))
  assert.match(await saveMemo($, { commit: first, from: 'none' }), /^not saved: памятку уже обновило другое ревью/)
  assert.equal(readFileSync(memo, 'utf8'), memoFile(first, '# Другого ревью'))
})

test('из worktree памятка пишется в основное дерево и переживает его удаление', async () => {
  const { r, first, memo } = project()
  const tree = join(r.dir, '.claude/worktrees/pr-7-feat')
  r.git('worktree', 'add', '-q', '--detach', tree)
  const { $ } = fakeEngine({ root: tree })
  await prepareMemo($)
  put(draftOf(tree), '# Проект')
  assert.equal(await saveMemo($, { commit: first, from: 'none' }), `saved: ${memo}`)
  assert.equal(existsSync(join(tree, '.notes')), false)
  r.git('worktree', 'remove', '--force', tree)
  assert.equal(existsSync(memo), true)
})

test('selfClean не трогает .notes', async () => {
  const { first, memo, $ } = project()
  useProviderForTests(fakeProvider({ me: 'alice', pulls: [] }))
  put(memo, memoFile(first, '# Проект'))
  await $.process.run(['touch', '-d', '30 days ago', memo])
  await selfClean($)
  assert.equal(existsSync(memo), true)
})
