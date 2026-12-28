import type { EngineInterface } from 'claude-code'
import { BASE_BRANCH, gitText, isAncestor, mainWorktree } from '../git.ts'
import { MEMO_FILE, memoChanges, memoFile, parseMemo, type Memo } from '../memo.ts'
import { NOTES_EXCLUDE, RUN_FILES_EXCLUDE, exclude, projectRoot, runner } from './engine.ts'

const BASE_REF = `origin/${BASE_BRANCH}`
const SHA = /^[0-9a-f]{40}$/
const NO_COMMIT = 'none'

async function memoPath($: EngineInterface): Promise<string> {
  return `${await mainWorktree(runner($))}/${MEMO_FILE}`
}

async function draftPath($: EngineInterface): Promise<string> {
  return `${await projectRoot($)}/.review-kit/memo.md`
}

export async function savedMemo($: EngineInterface): Promise<Memo | undefined> {
  const path = await memoPath($)
  return $.fs.read(path).then(text => parseMemo(String(text)), () => undefined)
}

export async function prepareMemo($: EngineInterface): Promise<string> {
  const run = runner($)
  const fetched = await run(['git', 'fetch', '-q', 'origin', `+refs/heads/${BASE_BRANCH}:refs/remotes/${BASE_REF}`])
  if (fetched.exitCode !== 0) throw new Error(`${BASE_REF} не получен — ${fetched.stderr.trim()}`)
  await exclude($, RUN_FILES_EXCLUDE)
  const commit = (await gitText(run, ['rev-parse', BASE_REF])).trim()
  const draft = await draftPath($)
  const changes = draft.replace(/memo\.md$/, 'memo-changes.md')
  await run(['rm', '-f', draft, changes])
  const saved = await savedMemo($)
  const from = saved?.commit ?? NO_COMMIT
  const answer = (state: string, extra: string[] = []) => [`memo: ${state}`, `commit: ${commit}`, `from: ${from}`, `draft: ${draft}`, ...extra].join('\n')
  if (!saved) return answer('missing')
  await $.fs.write(draft, saved.text)
  if (saved.commit === commit) return answer('fresh')
  if (!saved.commit || !(await isAncestor(run, saved.commit, commit))) return answer('rebuild')
  await $.fs.write(changes, await memoChanges(run, saved.commit, commit))
  return answer('stale', [`changes: ${changes}`])
}

export async function saveMemo($: EngineInterface, { commit, from }: { commit: string; from: string }): Promise<string> {
  if (!SHA.test(commit) || !(await isAncestor(runner($), commit, BASE_REF))) return `not saved: коммит ${commit} не из ${BASE_REF} — возьмите commit из ответа memo_prepare`
  const draft = await draftPath($)
  const text = await $.fs.read(draft).then(String, () => '')
  if (!text.trim()) return `not saved: черновик ${draft} пуст`
  const current = (await savedMemo($))?.commit ?? NO_COMMIT
  if (current !== from) return 'not saved: памятку уже обновило другое ревью — начните снова с memo_prepare'
  await exclude($, NOTES_EXCLUDE)
  const path = await memoPath($)
  await $.fs.write(path, memoFile(commit, text))
  return `saved: ${path}`
}
