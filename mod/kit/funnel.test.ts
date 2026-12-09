import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { abandonFunnels, isFunnelAgent, runReview, runTriage, settleTurn, startFunnel, type FunnelJob } from './funnel.ts'
import { fakeEngine, type FakeReply, type FakeTurn } from '../testing/engine.ts'
import { repo } from '../testing/repo.ts'

const RUN = { plugin: 'review-kit', key: 'run' }

const FINDING = { id: 'x', file: 'a.ts', line: 3, severity: 'non-blocking', confidence: 70, problem: 'p', failureScenario: 's' }

function json(value: unknown): FakeReply {
  return { answer: `Готово.\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`` }
}

const OK: Record<string, FakeReply> = {
  'review-kit:correctness': json({ findings: [FINDING], notChecked: ['c.ts'] }),
  'review-kit:quality': json({ findings: [{ ...FINDING, line: 5, rule: { file: 'r.md', quote: 'q' } }], notChecked: ['c.ts', 'd.ts'] }),
  'review-kit:refuter': json({ verdicts: [{ id: 'A-1', verdict: 'confirmed', confidence: 80 }, { id: 'B-1', verdict: 'refuted', evidence: 'a.ts:5 — нет' }] }),
  'review-kit:triage': json({ items: [{ id: '1', class: 'valid', reason: 'да' }] }),
}

type Script = (turn: FakeTurn, spawnOfType: number) => FakeReply | Promise<FakeReply>

async function setup(script: Script = turn => OK[turn.subagentType] as FakeReply, { manifest = false, deny }: { manifest?: boolean; deny?: (type: string) => string | undefined } = {}) {
  const root = repo().dir
  const out = join(root, '.review-kit/run/7/funnel')
  mkdirSync(out, { recursive: true })
  const spawnsOfType = new Map<string, number>()
  const engine = fakeEngine({
    root, manualClock: true,
    agents: {
      deliver: settleTurn,
      deny,
      respond: async turn => {
        if (turn.n === 1) spawnsOfType.set(turn.subagentType, (spawnsOfType.get(turn.subagentType) ?? 0) + 1)
        return script(turn, spawnsOfType.get(turn.subagentType) ?? 0)
      },
    },
  })
  await engine.$.state.set(RUN as never, { pr: 7, status: 'active' } as never)
  if (manifest) {
    writeFileSync(join(out, 'rule.md'), 'r')
    for (const role of ['correctness', 'quality', 'refuter', 'triage']) writeFileSync(join(out, `manifest-${role}.txt`), `${join(out, 'rule.md')}\n`)
  }
  const job = { pr: 7, id: 'funnel', out, rel: out, roles: ['correctness', 'quality'] } satisfies FunnelJob
  const types = () => engine.spawned.map(turn => turn.subagentType.replace('review-kit:', ''))
  return { ...engine, root, out, job, types }
}

test('A и B ответили, C вынес вердикты — raw с id A-1/B-1, refuter ok, failed пуст', async () => {
  const { $, job, spawned, types } = await setup()
  const raw = await runReview($, job)
  assert.deepEqual(raw.findings.map(item => [item.id, item.role]), [['A-1', 'correctness'], ['B-1', 'quality']])
  assert.equal(raw.refuter, 'ok')
  assert.deepEqual(raw.verdicts.map(v => v.id), ['A-1', 'B-1'])
  assert.deepEqual(raw.failed, [])
  assert.deepEqual(raw.roles, ['correctness', 'quality'])
  assert.deepEqual(raw.notChecked, ['c.ts', 'd.ts'])
  assert.deepEqual(types(), ['correctness', 'quality', 'refuter'])
  const [a, , c] = spawned
  assert.match(a?.text ?? '', /^review-kit-role: correctness\nPR: 7\nМанифест: .*manifest-correctness\.txt\nВход ревью: .*input\.md/)
  assert.match(a?.text ?? '', /## ANSWER FORMAT/)
  assert.match(c?.text ?? '', /^review-kit-role: refuter\n/)
  const groups = JSON.parse((c?.text ?? '').split('\n').find(line => line.startsWith('[[')) ?? '[]') as Array<Array<Record<string, unknown>>>
  assert.equal(groups.length, 1)
  assert.deepEqual(groups[0]?.map(item => item.id), ['A-1', 'B-1'])
  assert.equal('severity' in (groups[0]?.[0] ?? {}), false)
  assert.equal(isFunnelAgent(a?.agentId ?? ''), true)
  assert.equal(isFunnelAgent('чужой'), false)
})

test('A упал (reason error), возобновлён тем же агентом — в failed пусто, spawn A один раз', async () => {
  const { $, job, types, sent } = await setup(turn => (turn.subagentType.endsWith('correctness') && turn.n === 1 ? { answer: '', reason: 'error' } : OK[turn.subagentType] as FakeReply))
  const raw = await runReview($, job)
  assert.deepEqual(raw.failed, [])
  assert.deepEqual(types().filter(t => t === 'correctness').length, 1)
  assert.equal(sent.length, 1)
  assert.match(sent[0] ?? '', /do not start over/)
})

test('A упал и после возобновления — failed: [correctness], без нового spawn, B и C работают', async () => {
  const { $, job, types, logs } = await setup(turn => (turn.subagentType.endsWith('correctness') ? { answer: '', reason: 'error' } : OK[turn.subagentType] as FakeReply))
  const raw = await runReview($, job)
  assert.deepEqual(raw.failed, ['correctness'])
  assert.deepEqual(raw.findings.map(item => item.id), ['B-1'])
  assert.equal(raw.refuter, 'ok')
  assert.deepEqual(types(), ['correctness', 'quality', 'refuter'])
  assert.ok(logs.some(line => /агент correctness не ответил/.test(line)))
})

test('spawn отклонён дважды — роль в failed', async () => {
  const { $, job, logs } = await setup(undefined, { deny: type => (type.endsWith('quality') ? 'нельзя' : undefined) })
  const raw = await runReview($, job)
  assert.deepEqual(raw.failed, ['quality'])
  assert.ok(logs.some(line => /агент quality не ответил — запуск отклонён: нельзя; запуск отклонён: нельзя/.test(line)))
})

test('невалидный JSON, затем исправленный после session.send — роль ответила', async () => {
  const { $, job, sent, types } = await setup(turn => (turn.subagentType.endsWith('correctness') && turn.n === 1 ? { answer: 'вот находки: нет' } : OK[turn.subagentType] as FakeReply))
  const raw = await runReview($, job)
  assert.deepEqual(raw.failed, [])
  assert.equal(sent.length, 1)
  assert.match(sent[0] ?? '', /Your answer is not valid: .*JSON/)
  assert.equal(types().filter(t => t === 'correctness').length, 1)
})

test('невалидный дважды — возобновление того же агента без нового spawn; невалидный и там — роль в failed', async () => {
  const { $, job, sent, types } = await setup(turn => (turn.subagentType.endsWith('correctness') ? json({ findings: [{ ...FINDING, severity: 'major' }], notChecked: [] }) : OK[turn.subagentType] as FakeReply))
  const raw = await runReview($, job)
  assert.deepEqual(raw.failed, ['correctness'])
  assert.equal(types().filter(t => t === 'correctness').length, 1)
  assert.equal(sent.length, 2)
  assert.match(sent[0] ?? '', /findings\[0\]\.severity/)
  assert.match(sent[1] ?? '', /do not start over/)
})

test('gate вернул агента, тот дочитал манифест — ответ принят; gate-лог returned, passed', async () => {
  const ref: { $?: Awaited<ReturnType<typeof setup>>['$']; out?: string } = {}
  const engine = await setup(async turn => {
    if (turn.subagentType.endsWith('correctness') && turn.n === 2) {
      const key = { plugin: 'review-kit', key: 'gatedAgent', id: turn.agentId }
      const agent = (await ref.$!.state.get(key as never)).value as { read: string[] }
      await ref.$!.state.set(key as never, { ...agent, read: [join(ref.out!, 'rule.md')] } as never)
    }
    if (!turn.subagentType.endsWith('correctness')) {
      const key = { plugin: 'review-kit', key: 'gatedAgent', id: turn.agentId }
      const agent = (await ref.$!.state.get(key as never)).value as { read: string[] } | undefined
      if (agent) await ref.$!.state.set(key as never, { ...agent, read: [join(ref.out!, 'rule.md')] } as never)
    }
    return OK[turn.subagentType] as FakeReply
  }, { manifest: true })
  ref.$ = engine.$
  ref.out = engine.out
  const raw = await runReview(engine.$, engine.job)
  assert.deepEqual(raw.failed, [])
  assert.equal(engine.sent.length, 1)
  assert.match(engine.sent[0] ?? '', /сначала прочитай целиком/)
  const a = engine.spawned.find(turn => turn.subagentType.endsWith('correctness'))
  const log = readFileSync(join(engine.out, `gate-${a?.agentId}.jsonl`), 'utf8').trim().split('\n').map(line => (JSON.parse(line) as { event: string }).event)
  assert.deepEqual(log, ['returned', 'passed'])
})

test('C не ответил дважды — refuter failed, находки на месте', async () => {
  const { $, job, types, logs } = await setup(turn => (turn.subagentType.endsWith('refuter') ? { answer: '', reason: 'error' } : OK[turn.subagentType] as FakeReply))
  const raw = await runReview($, job)
  assert.equal(raw.refuter, 'failed')
  assert.deepEqual(raw.verdicts, [])
  assert.equal(raw.findings.length, 2)
  assert.equal(types().filter(t => t === 'refuter').length, 1)
  assert.ok(logs.some(line => /агент C не ответил/.test(line)))
})

test('ни одной находки — C не запускается, refuter skipped', async () => {
  const { $, job, types } = await setup(() => json({ findings: [], notChecked: [] }))
  const raw = await runReview($, { ...job, roles: ['correctness'] })
  assert.equal(raw.refuter, 'skipped')
  assert.deepEqual(types(), ['correctness'])
})

test('агент молчит — после fireTimers роль failed с причиной таймаута, повтора нет', async () => {
  const { $, job, types, fireTimers, logs } = await setup(turn => (turn.subagentType.endsWith('quality') ? 'silent' : OK[turn.subagentType] as FakeReply))
  const pending = runReview($, job)
  await new Promise(resolve => setTimeout(resolve, 20))
  fireTimers()
  const raw = await pending
  assert.deepEqual(raw.failed, ['quality'])
  assert.equal(types().filter(t => t === 'quality').length, 1)
  assert.ok(logs.some(line => /таймаут 15 мин/.test(line)))
})

test('D ответил — items; D провален дважды — items [] и failed [triage]', async () => {
  const ok = await setup()
  const triageJob = { pr: 7, id: 'triage', out: ok.out, rel: ok.out, ids: ['1'] } satisfies FunnelJob
  assert.deepEqual(await runTriage(ok.$, triageJob), { items: [{ id: '1', class: 'valid', reason: 'да' }], failed: [] })
  assert.match(ok.spawned[0]?.text ?? '', /^review-kit-role: triage\nPR: 7\nМанифест: .*manifest-triage\.txt\nВход: .*input\.md\n\nРазбери каждый пункт раздела ITEMS/)
  const bad = await setup(() => ({ answer: '', reason: 'error' }))
  assert.deepEqual(await runTriage(bad.$, { ...triageJob, out: bad.out, rel: bad.out }), { items: [], failed: ['triage'] })
  assert.equal(bad.spawned.length, 1)
})

test('startFunnel: running.json сразу, затем raw.json, running.json удалён, одно сообщение «закончили»', async () => {
  const { $, job, out, submitted } = await setup()
  await startFunnel($, job)
  assert.equal(existsSync(join(out, 'running.json')), true)
  for (let i = 0; i < 50 && !existsSync(join(out, 'raw.json')); i++) await new Promise(resolve => setTimeout(resolve, 10))
  await new Promise(resolve => setTimeout(resolve, 20))
  const raw = JSON.parse(readFileSync(join(out, 'raw.json'), 'utf8')) as { findings: unknown[]; refuter: string }
  assert.equal(raw.findings.length, 2)
  assert.equal(existsSync(join(out, 'running.json')), false)
  assert.deepEqual(submitted, ['review-kit: агенты PR 7 закончили (funnel) — вызови review_collect с pr 7 и id "funnel".'])
})

test('abandonFunnels: осиротевший running.json → interrupted.json и сообщение «прерваны»; живая воронка не трогается', async () => {
  const { $, out, submitted, fireTimers } = await setup()
  writeFileSync(join(out, 'running.json'), '{}')
  await abandonFunnels($)
  fireTimers()
  assert.equal(existsSync(join(out, 'running.json')), false)
  assert.equal(existsSync(join(out, 'interrupted.json')), true)
  assert.deepEqual(submitted, ['review-kit: агенты PR 7 (funnel) прерваны перезагрузкой — вызови review_collect с pr 7 и id "funnel".'])
})

test('gate-лог: успешный агент — без stopped; оборванный до прохода gate — stopped с непрочитанными', async () => {
  const engine = await setup(turn => (turn.subagentType.endsWith('quality') ? { answer: '', reason: 'error' } : OK[turn.subagentType] as FakeReply), { manifest: true })
  await runReview(engine.$, { ...engine.job })
  const log = (id: string) => readFileSync(join(engine.out, `gate-${id}.jsonl`), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { event: string; unread?: string[] })
  const [a, b] = engine.spawned
  assert.equal(log(a?.agentId ?? '').some(row => row.event === 'stopped'), false)
  const stopped = log(b?.agentId ?? '')
  assert.deepEqual(stopped.map(row => row.event), ['stopped', 'stopped'])
  assert.deepEqual(stopped[0]?.unread, [join(engine.out, 'rule.md')])
})

test('trace: spawn, turn, gate, send, resume, result пишутся в trace-<роль>.jsonl', async () => {
  const { $, job, out } = await setup(turn => (turn.subagentType.endsWith('correctness') && turn.n === 1 ? { answer: '', reason: 'error' } : OK[turn.subagentType] as FakeReply))
  await runReview($, job)
  const rows = readFileSync(join(out, 'trace-correctness.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { event: string; kind?: string; delivered?: boolean })
  assert.deepEqual(rows.map(row => row.event), ['spawn', 'turn', 'resume', 'send', 'turn', 'gate', 'result'])
  assert.equal(rows.find(row => row.event === 'send')?.delivered, true)
  assert.ok(existsSync(join(out, 'trace-refuter.jsonl')))
})

test('finishRun: trace и gate копируются в .review-kit/logs, папка прогона удаляется', async () => {
  const { $, root, out } = await setup()
  writeFileSync(join(out, 'trace-correctness.jsonl'), '{"event":"spawn"}\n')
  writeFileSync(join(out, 'gate-a1.jsonl'), '{"event":"passed"}\n')
  const { finishRun } = await import('./state.ts')
  await finishRun($, 7, 'done')
  assert.equal(existsSync(join(root, '.review-kit/run/7')), false)
  const logs = join(root, '.review-kit/logs')
  const dir = readdirSync(logs)[0] as string
  assert.match(dir, /^pr-7-/)
  assert.deepEqual(readdirSync(join(logs, dir)).sort(), ['funnel-gate-a1.jsonl', 'funnel-trace-correctness.jsonl'])
})
