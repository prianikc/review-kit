import type { EngineInterface } from 'claude-code'
import { CORRECTNESS, FINDINGS, TRIAGE, VERDICTS, answerFormat, readAnswer, type Schema } from '../run/schemas.ts'
import type { RawFunnel, ThreadAnswer } from '../run/findings.ts'
import { gateAnswer, gateStopped, registerGatedAgent } from './gate.ts'
import { SUBMIT_ATTEMPTS, runner, submitLater, wake } from './engine.ts'
import { activeRun, runDir } from './state.ts'

const AGENT_TIMEOUT_MIN = 15

const SPAWN_ATTEMPTS = 2

const FIX_ATTEMPTS = 1

const LINE_WINDOW = 3

const TIMEOUT = `таймаут ${AGENT_TIMEOUT_MIN} мин`

const PREFIX: Record<string, string> = { correctness: 'A', quality: 'B', refuter: 'C', triage: 'D' }

const FUNNEL_IDS = ['funnel', 'triage', 'fix-check'] as const

export type FunnelId = (typeof FUNNEL_IDS)[number]

export type FunnelJob = { pr: number; id: FunnelId; out: string; rel: string } & ({ roles: string[] } | { ids: string[] })

type TurnEnd = { answer: string; reason: string }

type Outcome = { value: unknown } | { failed: string; agentId?: string; unread?: string[]; ungated?: unknown }

type Finding = RawFunnel['findings'][number]

const waiters = new Map<string, (end: TurnEnd) => void>()

const early = new Map<string, TurnEnd[]>()

const ours = new Set<string>()

const live = new Set<string>()

export function settleTurn(e: { agentId?: string; answer: string; reason: string }): void {
  if (!e.agentId || !ours.has(e.agentId)) return
  const end = { answer: e.answer, reason: e.reason }
  const waiter = waiters.get(e.agentId)
  if (waiter) {
    waiters.delete(e.agentId)
    waiter(end)
  } else early.set(e.agentId, [...(early.get(e.agentId) ?? []), end])
}

export function isFunnelAgent(agentId: string): boolean {
  return ours.has(agentId)
}

export function anyFunnelRunning(): boolean {
  return live.size > 0
}

export function funnelRunning(out: string): boolean {
  return live.has(out)
}

function nextTurn(agentId: string): Promise<TurnEnd> {
  const queued = early.get(agentId)
  const first = queued?.shift()
  if (first) return Promise.resolve(first)
  return new Promise(resolve => waiters.set(agentId, resolve))
}

async function trace($: EngineInterface, a: { out?: string; role: string }, row: Record<string, unknown>): Promise<void> {
  if (!a.out) return
  const path = `${a.out}/trace-${a.role}.jsonl`
  const before = await $.fs.read(path).then(String, () => '')
  await $.fs.write(path, `${before}${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`).catch(() => undefined)
}

async function send($: EngineInterface, a: Task, agentId: string, kind: string, text: string): Promise<boolean> {
  const sent = await $.session.send({ to: { agentId }, text }).catch((error: unknown) => ({ isDelivered: false as const, reason: `исключение: ${String(error)}` }))
  await trace($, a, { event: 'send', agentId, kind, delivered: sent.isDelivered, ...(sent.isDelivered ? {} : { reason: sent.reason }), text: text.slice(0, 500) })
  return sent.isDelivered
}

type Task = { out?: string; pr: number; role: string; prompt: string; schema: Schema; label: string }

async function settle($: EngineInterface, a: Task, id: string, fixes: number, timeout: Promise<'timeout'>): Promise<Outcome> {
  const end = await Promise.race([nextTurn(id), timeout])
  await trace($, a, end === 'timeout' ? { event: 'timeout', agentId: id } : { event: 'turn', agentId: id, reason: end.reason, answerChars: end.answer.length, fixes })
  if (end === 'timeout') {
    waiters.delete(id)
    await gateStopped($, id)
    return { failed: TIMEOUT }
  }
  if (end.reason !== 'answer') {
    await gateStopped($, id)
    return { failed: `ход агента закончился: ${end.reason}`, agentId: id }
  }
  const gate = await gateAnswer($, id)
  const read = readAnswer(a.schema, end.answer)
  await trace($, a, { event: 'gate', agentId: id, result: 'returnWith' in gate ? 'return' : 'pass', ...('returnWith' in gate ? { unread: gate.unread } : {}), schema: 'value' in read ? 'ok' : read.error })
  if ('returnWith' in gate) {
    if (await send($, a, id, 'gate', gate.returnWith)) return settle($, a, id, fixes, timeout)
    return { failed: 'возврат gate не доставлен', agentId: id, unread: gate.unread, ...('value' in read ? { ungated: read.value } : {}) }
  }
  if ('value' in read) return read
  if (fixes >= FIX_ATTEMPTS) return { failed: `ответ не по схеме: ${read.error}`, agentId: id }
  const fix = `Your answer is not valid: ${read.error}. Reply again with one \`\`\`json block only, matching ANSWER FORMAT.`
  return (await send($, a, id, 'schema', fix)) ? settle($, a, id, fixes + 1, timeout) : { failed: `ответ не по схеме: ${read.error}`, agentId: id }
}

async function start($: EngineInterface, a: Task): Promise<{ id: string } | { failed: string }> {
  const started = await $.agent.spawn({ subagentType: `review-kit:${a.role}`, prompt: a.prompt, description: `${a.label} · PR ${a.pr}` }).catch((error: unknown) => ({ deny: String(error), agentId: undefined }))
  if (!started.agentId) {
    await trace($, a, { event: 'spawn-denied', reason: 'deny' in started ? started.deny : 'нет agentId' })
    return { failed: `запуск отклонён: ${'deny' in started ? started.deny : 'нет agentId'}` }
  }
  ours.add(started.agentId)
  await trace($, a, { event: 'spawn', agentId: started.agentId, subagentType: a.role, promptChars: a.prompt.length })
  await registerGatedAgent($, started.agentId, a.prompt)
  return { id: started.agentId }
}

function resumeText(failed: Extract<Outcome, { failed: string }>): string {
  const unread = failed.unread?.length ? `\nThese manifest files are still unread — Read each whole (no offset/limit) FIRST:\n${failed.unread.join('\n')}` : ''
  return `review-kit: your previous answer was not accepted (${failed.failed}).${unread}\nContinue from where you stopped — do not start over and do not re-read what you already read. Then give the final answer again in the same format.`
}

export async function runAgent($: EngineInterface, a: Task): Promise<Outcome> {
  const fire: { now?: () => void } = {}
  const timeout = new Promise<'timeout'>(resolve => {
    fire.now = () => resolve('timeout')
  })
  const timer = $.clock.after(AGENT_TIMEOUT_MIN * 60_000, () => fire.now?.())
  const spawned = async (left: number, reasons: string[]): Promise<Outcome> => {
    const started = await start($, a)
    if ('id' in started) return settle($, a, started.id, 0, timeout)
    return left > 1 ? spawned(left - 1, [...reasons, started.failed]) : { failed: [...reasons, started.failed].join('; ') }
  }
  try {
    const first = await spawned(SPAWN_ATTEMPTS, [])
    if ('value' in first || !first.agentId || first.failed === TIMEOUT) await trace($, a, { event: 'result', ok: 'value' in first, ...('value' in first ? {} : { failed: first.failed }) })
    if ('value' in first || first.failed === TIMEOUT || !first.agentId) return first
    await trace($, a, { event: 'resume', agentId: first.agentId, failed: first.failed, unread: first.unread })
    if (!(await send($, a, first.agentId, 'resume', resumeText(first)))) return first
    const second = await settle($, a, first.agentId, FIX_ATTEMPTS, timeout)
    await trace($, a, { event: 'result', agentId: first.agentId, ok: 'value' in second, ...('value' in second ? {} : { failed: second.failed }) })
    return 'value' in second ? second : { ...second, failed: `${first.failed}; повтор: ${second.failed}`, ...(second.unread || first.unread ? { unread: second.unread ?? first.unread } : {}), ...(second.ungated || first.ungated ? { ungated: second.ungated ?? first.ungated } : {}) }
  } finally {
    timer.cancel()
  }
}

function header(job: FunnelJob, role: string): string {
  const input = role === 'triage' ? 'Вход' : 'Вход ревью'
  return [`review-kit-role: ${role}`, `PR: ${job.pr}`, `Манифест: ${job.rel}/manifest-${role}.txt`, `${input}: ${job.rel}/input.md`].join('\n')
}

export function tagged(role: string, findings: Array<Record<string, unknown>>): Finding[] {
  return findings.map((item, index) => ({ ...item, id: `${PREFIX[role]}-${index + 1}`, role }) as unknown as Finding)
}

export function grouped(findings: Finding[]): Finding[][] {
  const sorted = [...findings].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
  return sorted.reduce<Finding[][]>((groups, item) => {
    const last = groups.at(-1)?.at(-1)
    if (last && last.file === item.file && item.line - last.line <= LINE_WINDOW) groups.at(-1)?.push(item)
    else groups.push([item])
    return groups
  }, [])
}

function refuterPrompt(job: FunnelJob, findings: Finding[]): string {
  const groups = grouped(findings).map(group => (group as Array<Finding & { role?: string }>).map(({ role, severity, confidence, ...item }) => item))
  return `${header(job, 'refuter')}\nНиже — группы находок A/B (JSON, одна строка). Вердикт — по каждому id.\n${JSON.stringify(groups)}\n\n${answerFormat(VERDICTS)}`
}

function failedLog($: EngineInterface, role: string, outcome: Outcome): void {
  if ('failed' in outcome) $.ui.log(`review-kit: агент ${role} не ответил — ${outcome.failed}`)
}

function schemaOf(role: string): Schema {
  return role === 'correctness' ? CORRECTNESS : FINDINGS
}

export async function runReview($: EngineInterface, job: FunnelJob & { roles: string[] }): Promise<RawFunnel> {
  const answers = await Promise.all(job.roles.map(role => runAgent($, { out: job.out, pr: job.pr, role, prompt: `${header(job, role)}\n\n${answerFormat(schemaOf(role))}`, schema: schemaOf(role), label: `${PREFIX[role]} ${role}` })))
  answers.forEach((outcome, index) => failedLog($, job.roles[index] as string, outcome))
  const values = answers.map(outcome => ('value' in outcome ? (outcome.value as { findings: Array<Record<string, unknown>>; notChecked: string[]; threads?: ThreadAnswer[] }) : undefined))
  const failed = job.roles.filter((_, index) => !values[index])
  const findings = values.flatMap((value, index) => (value ? tagged(job.roles[index] as string, value.findings) : []))
  const notChecked = [...new Set(values.flatMap(value => value?.notChecked ?? []))]
  const ungated = answers.flatMap((outcome, index) => ('failed' in outcome && outcome.ungated ? tagged(job.roles[index] as string, (outcome.ungated as { findings: Array<Record<string, unknown>> }).findings) : []))
  const answered = values.flatMap(value => value?.threads ?? [])
  const threads = answered.length ? { threads: answered } : {}
  if (findings.length === 0) return { findings, verdicts: [], refuter: 'skipped', failed, roles: job.roles, notChecked, ungated, ...threads }
  const verdict = await runAgent($, { out: job.out, pr: job.pr, role: 'refuter', prompt: refuterPrompt(job, findings), schema: VERDICTS, label: 'C refuter' })
  if ('failed' in verdict) $.ui.log(`review-kit: агент C не ответил дважды (${verdict.failed}) — все находки пойдут как «не удалось проверить»`)
  const verdicts = 'value' in verdict ? (verdict.value as { verdicts: Array<Record<string, unknown>> }).verdicts : []
  return { findings, verdicts, refuter: 'value' in verdict ? 'ok' : 'failed', failed, roles: job.roles, notChecked, ungated, ...threads }
}

export async function runTriage($: EngineInterface, job: FunnelJob & { ids: string[] }): Promise<{ items: unknown[]; failed: string[] }> {
  const prompt = `${header(job, 'triage')}\n\nРазбери каждый пункт раздела ITEMS входа по своей инструкции.\n\n${answerFormat(TRIAGE)}`
  const outcome = await runAgent($, { out: job.out, pr: job.pr, role: 'triage', prompt, schema: TRIAGE, label: 'D triage' })
  failedLog($, 'triage', outcome)
  return 'value' in outcome ? { items: (outcome.value as { items: unknown[] }).items, failed: [] } : { items: [], failed: ['triage'] }
}

function collectText(pr: number, id: FunnelId): string {
  return `вызови review_collect с pr ${pr} и id "${id}".`
}

function failedRaw(job: FunnelJob): unknown {
  return 'roles' in job ? { findings: [], verdicts: [], refuter: 'skipped', failed: job.roles, roles: job.roles, notChecked: [] } : { items: [], failed: ['triage'] }
}

export async function startFunnel($: EngineInterface, job: FunnelJob): Promise<void> {
  await $.fs.write(`${job.out}/running.json`, JSON.stringify({ id: job.id }))
  live.add(job.out)
  const run = async () => {
    const raw = await ('roles' in job ? runReview($, job) : runTriage($, job)).catch((error: unknown) => {
      $.ui.log(`review-kit: воронка ${job.id} упала: ${String(error)}`)
      return failedRaw(job)
    })
    await $.fs.write(`${job.out}/raw.json`, JSON.stringify(raw, null, 2))
    await runner($)(['rm', '-f', `${job.out}/running.json`])
  }
  void run()
    .catch((error: unknown) => $.ui.log(`review-kit: результат воронки ${job.id} не записан: ${String(error)}`))
    .finally(() => {
      live.delete(job.out)
      wake($, `review-kit: агенты PR ${job.pr} закончили (${job.id}) — ${collectText(job.pr, job.id)}`)
    })
}

export async function abandonFunnels($: EngineInterface): Promise<void> {
  const pr = await activeRun($)
  if (pr === undefined) return
  const dir = await runDir($, pr)
  for (const id of FUNNEL_IDS) {
    const out = `${dir}/${id}`
    const running = await $.fs.read(`${out}/running.json`).then(() => true, () => false)
    if (!running || live.has(out)) continue
    await $.fs.write(`${out}/interrupted.json`, JSON.stringify({ id }))
    await runner($)(['rm', '-f', `${out}/running.json`])
    submitLater($, `review-kit: агенты PR ${pr} (${id}) прерваны перезагрузкой — ${collectText(pr, id)}`, SUBMIT_ATTEMPTS)
  }
}
