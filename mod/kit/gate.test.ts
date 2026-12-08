import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_RETURNS } from '../manifest.ts'
import { gateAnswer, readGatedAgent, registerGatedAgent } from './gate.ts'
import { fakeEngine } from '../testing/engine.ts'

const RUN = { plugin: 'review-kit', key: 'run' }

async function setup({ manifest = true }: { manifest?: boolean } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'rk-gate-')))
  const out = join(dir, '.review-kit/run/7/funnel')
  mkdirSync(join(out, 'rules'), { recursive: true })
  const rule = join(out, 'rules/a.md')
  writeFileSync(rule, 'rule')
  if (manifest) writeFileSync(join(out, 'manifest-correctness.txt'), `# заметка\n${rule}\n`)
  const engine = fakeEngine({ root: dir })
  await engine.$.state.set(RUN, { pr: 7, status: 'active' })
  const prompt = `review-kit-role: correctness\nPR: 7\nМанифест: ${out}/manifest-correctness.txt\nВход ревью: x`
  return { ...engine, dir, out, rule, prompt }
}

function events(out: string, id: string): string[] {
  return readFileSync(join(out, `gate-${id}.jsonl`), 'utf8').trim().split('\n').map(line => (JSON.parse(line) as { event: string }).event)
}

async function markRead($: Awaited<ReturnType<typeof setup>>['$'], id: string, path: string) {
  const key = { plugin: 'review-kit', key: 'gatedAgent', id }
  const agent = (await $.state.get(key as never)).value as { read: string[] }
  await $.state.set(key as never, { ...agent, read: [...agent.read, path] } as never)
}

test('непрочитанный манифест — возврат до MAX_RETURNS, затем exhausted', async () => {
  const { $, out, rule, prompt } = await setup()
  await registerGatedAgent($, 'ag-1', prompt)
  for (let i = 0; i < MAX_RETURNS; i++) {
    const answer = await gateAnswer($, 'ag-1')
    assert.ok('returnWith' in answer)
    assert.match(answer.returnWith, /сначала прочитай целиком/)
    assert.ok(answer.returnWith.includes(rule))
  }
  assert.deepEqual(await gateAnswer($, 'ag-1'), { pass: true })
  assert.deepEqual(events(out, 'ag-1'), ['returned', 'returned', 'returned', 'exhausted'])
  assert.deepEqual(await gateAnswer($, 'ag-1'), { pass: true })
  assert.equal(events(out, 'ag-1').length, 4)
})

test('дочитал после возврата — passed', async () => {
  const { $, out, rule, prompt } = await setup()
  await registerGatedAgent($, 'ag-2', prompt)
  assert.ok('returnWith' in (await gateAnswer($, 'ag-2')))
  await markRead($, 'ag-2', rule)
  assert.deepEqual(await gateAnswer($, 'ag-2'), { pass: true })
  assert.deepEqual(events(out, 'ag-2'), ['returned', 'passed'])
  assert.equal((await readGatedAgent($, 'ag-2'))?.passed, true)
})

test('манифеста нет — no-manifest и pass', async () => {
  const { $, out, prompt } = await setup({ manifest: false })
  await registerGatedAgent($, 'ag-3', prompt)
  assert.deepEqual(await gateAnswer($, 'ag-3'), { pass: true })
  assert.deepEqual(events(out, 'ag-3'), ['no-manifest'])
})

test('промпт без review-kit-role или без активного прогона — агент не под gate, pass', async () => {
  const { $, prompt } = await setup()
  await registerGatedAgent($, 'ag-4', 'Say hi')
  assert.equal(await readGatedAgent($, 'ag-4'), undefined)
  assert.deepEqual(await gateAnswer($, 'ag-4'), { pass: true })
  await $.state.set(RUN as never, { pr: 7, status: 'done' } as never)
  await registerGatedAgent($, 'ag-5', prompt)
  assert.deepEqual(await gateAnswer($, 'ag-5'), { pass: true })
})
