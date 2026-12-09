import type { EngineInterface } from 'claude-code'
import { MAX_RETURNS, manifestPaths, parseManifest, parseRole, unreadFiles, type GatedAgent } from '../manifest.ts'
import { projectRoot } from './engine.ts'
import { activeRun } from './state.ts'

const GATED_AGENT = { plugin: 'review-kit', key: 'gatedAgent' } as const

export const GUARD_FAILED = 'review-kit: guard failed — действие отклонено'

export async function readGatedAgent($: EngineInterface, agentId: string | undefined): Promise<GatedAgent | undefined> {
  if (agentId === undefined) return undefined
  const agent = (await $.state.get({ ...GATED_AGENT, id: agentId })).value as GatedAgent | undefined
  return agent && agent.pr === (await activeRun($)) ? agent : undefined
}

export async function gateDir($: EngineInterface, { pr, role, manifest }: { pr: number; role: unknown; manifest?: string }): Promise<string> {
  const root = await projectRoot($)
  if (manifest) return `${manifest.startsWith('/') ? '' : `${root}/`}${manifest.slice(0, manifest.lastIndexOf('/'))}`
  return `${root}/.review-kit/run/${pr}/${role === 'triage' ? 'triage' : 'funnel'}`
}

export async function gateLog($: EngineInterface, agent: { pr: number; role: unknown; manifest?: string }, agentId: string, row: Record<string, unknown>): Promise<void> {
  const path = `${await gateDir($, agent)}/gate-${agentId}.jsonl`
  const before = await $.fs.read(path).then(String, () => '')
  await $.fs.write(path, `${before}${JSON.stringify({ agentId, ...row })}\n`)
}

export async function manifestOf($: EngineInterface, agent: GatedAgent): Promise<string[] | undefined> {
  return $.fs.read(`${await gateDir($, agent)}/manifest-${agent.role}.txt`).then(text => manifestPaths(String(text)), () => undefined)
}

export async function registerGatedAgent($: EngineInterface, agentId: string, prompt: string): Promise<void> {
  const role = parseRole(prompt)
  const pr = role ? await activeRun($) : undefined
  if (!role || pr === undefined) return
  const manifest = parseManifest(prompt)
  try {
    await $.state.set({ ...GATED_AGENT, id: agentId }, { pr, role, read: [], returns: 0, passed: false, ...(manifest ? { manifest } : {}) })
  } catch (error) {
    await gateLog($, { pr, role, manifest }, agentId, { role, event: 'hook-error', error: String(error) }).catch(() => undefined)
  }
}

export async function gateAnswer($: EngineInterface, agentId: string): Promise<{ returnWith: string; unread: string[] } | { pass: true }> {
  const gated = await readGatedAgent($, agentId)
  if (!gated || gated.passed) return { pass: true }
  const key = { ...GATED_AGENT, id: agentId }
  const manifest = await manifestOf($, gated)
  if (manifest === undefined) {
    await $.state.set(key, { ...gated, passed: true })
    await gateLog($, gated, agentId, { role: gated.role, event: 'no-manifest' })
    return { pass: true }
  }
  const unread = unreadFiles(manifest, gated.read)
  if (unread.length > 0 && gated.returns < MAX_RETURNS) {
    await $.state.set(key, { ...gated, returns: gated.returns + 1 })
    await gateLog($, gated, agentId, { role: gated.role, event: 'returned', unread })
    return { returnWith: `review-kit: сначала прочитай целиком (Read без offset/limit):\n${unread.join('\n')}\n\nThen give your final answer again in the same format.`, unread }
  }
  await $.state.set(key, { ...gated, passed: true })
  await gateLog($, gated, agentId, { role: gated.role, event: unread.length > 0 ? 'exhausted' : 'passed', ...(unread.length > 0 ? { unread } : {}) })
  return { pass: true }
}

export async function gateStopped($: EngineInterface, agentId: string): Promise<void> {
  const gated = await readGatedAgent($, agentId)
  if (!gated || gated.passed) return
  await gateLog($, gated, agentId, { role: gated.role, event: 'stopped', unread: unreadFiles((await manifestOf($, gated)) ?? [], gated.read) })
}
