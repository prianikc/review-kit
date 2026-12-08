import type { EngineInterface } from 'claude-code'
import { FINDINGS, TRIAGE, VERDICTS, answerFormat, readAnswer, type Schema } from '../run/schemas.ts'
import type { RawFunnel } from '../run/findings.ts'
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

type Outcome = { value: unknown } | { failed: string }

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

export function funnelRunning(out: string): boolean {
  return live.has(out)
}

function nextTurn(agentId: string): Promise<TurnEnd> {
  const queued = early.get(agentId)
  const first = queued?.shift()
  if (first) return Promise.resolve(first)
  return new Promise(resolve => waiters.set(agentId, resolve))
}

async function send($: EngineInterface, agentId: string, text: string): Promise<boolean> {
  const sent = await $.session.send({ to: { agentId }, text }).catch(() => ({ isDelivered: false }))
  return sent.isDelivered
}

async function attempt($: EngineInterface, a: { pr: number; role: string; prompt: string; schema: Schema; label: string }, timeout: Promise<'timeout'>): Promise<Outcome> {
  const started = await $.agent.spawn({ subagentType: `review-kit:${a.role}`, prompt: a.prompt, description: `${a.label} · PR ${a.pr}` }).catch((error: unknown) => ({ deny: String(error) }))
  if (!started.agentId) return { failed: `запуск отклонён: ${started.deny ?? 'нет agentId'}` }
  const id = started.agentId
  ours.add(id)
  await registerGatedAgent($, id, a.prompt)
  const settle = async (fixes: number): Promise<Outcome> => {
    const end = await Promise.race([nextTurn(id), timeout])
    if (end === 'timeout') {
      waiters.delete(id)
      await gateStopped($, id)
      return { failed: TIMEOUT }
    }
    if (end.reason !== 'answer') {
      await gateStopped($, id)
      return { failed: `ход агента закончился: ${end.reason}` }
    }
    const gate = await gateAnswer($, id)
    if ('returnWith' in gate) return (await send($, id, gate.returnWith)) ? settle(fixes) : { failed: 'возврат gate не доставлен' }
    const read = readAnswer(a.schema, end.answer)
    if ('value' in read) return read
    if (fixes >= FIX_ATTEMPTS) return { failed: `ответ не по схеме: ${read.error}` }
    const fix = `Your answer is not valid: ${read.error}. Reply again with one \`\`\`json block only, matching ANSWER FORMAT.`
    return (await send($, id, fix)) ? settle(fixes + 1) : { failed: `ответ не по схеме: ${read.error}` }
  }
  return settle(0)
}

export async function runAgent($: EngineInterface, a: { pr: number; role: string; prompt: string; schema: Schema; label: string }): Promise<Outcome> {
  const fire: { now?: () => void } = {}
  const timeout = new Promise<'timeout'>(resolve => {
    fire.now = () => resolve('timeout')
  })
  const timer = $.clock.after(AGENT_TIMEOUT_MIN * 60_000, () => fire.now?.())
  const tries = async (left: number, reasons: string[]): Promise<Outcome> => {
    const outcome = await attempt($, a, timeout)
    if ('value' in outcome || outcome.failed === TIMEOUT) return 'value' in outcome ? outcome : { failed: [...reasons, outcome.failed].join('; ') }
    return left > 1 ? tries(left - 1, [...reasons, outcome.failed]) : { failed: [...reasons, outcome.failed].join('; ') }
  }
  try {
    return await tries(SPAWN_ATTEMPTS, [])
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

export async function runReview($: EngineInterface, job: FunnelJob & { roles: string[] }): Promise<RawFunnel> {
  const answers = await Promise.all(job.roles.map(role => runAgent($, { pr: job.pr, role, prompt: `${header(job, role)}\n\n${answerFormat(FINDINGS)}`, schema: FINDINGS, label: `${PREFIX[role]} ${role}` })))
  answers.forEach((outcome, index) => failedLog($, job.roles[index] as string, outcome))
  const values = answers.map(outcome => ('value' in outcome ? (outcome.value as { findings: Array<Record<string, unknown>>; notChecked: string[] }) : undefined))
  const failed = job.roles.filter((_, index) => !values[index])
  const findings = values.flatMap((value, index) => (value ? tagged(job.roles[index] as string, value.findings) : []))
  const notChecked = [...new Set(values.flatMap(value => value?.notChecked ?? []))]
  if (findings.length === 0) return { findings, verdicts: [], refuter: 'skipped', failed, roles: job.roles, notChecked }
  const verdict = await runAgent($, { pr: job.pr, role: 'refuter', prompt: refuterPrompt(job, findings), schema: VERDICTS, label: 'C refuter' })
  if ('failed' in verdict) $.ui.log(`review-kit: агент C не ответил дважды (${verdict.failed}) — все находки пойдут как «не удалось проверить»`)
  const verdicts = 'value' in verdict ? (verdict.value as { verdicts: Array<Record<string, unknown>> }).verdicts : []
  return { findings, verdicts, refuter: 'value' in verdict ? 'ok' : 'failed', failed, roles: job.roles, notChecked }
}

export async function runTriage($: EngineInterface, job: FunnelJob & { ids: string[] }): Promise<{ items: unknown[]; failed: string[] }> {
  const prompt = `${header(job, 'triage')}\n\nРазбери каждый пункт раздела ITEMS входа по своей инструкции.\n\n${answerFormat(TRIAGE)}`
  const outcome = await runAgent($, { pr: job.pr, role: 'triage', prompt, schema: TRIAGE, label: 'D triage' })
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
