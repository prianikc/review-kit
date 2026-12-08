import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { EngineInterface } from 'claude-code'

const PLUGIN_ROOT = join(import.meta.dirname, '..', '..')

export type FakeClaude = (argv: string[], cwd: string) => { exitCode: number; stdout: string; stderr: string }

export interface FakeCommand { command: string; args?: string }

export interface FakeTurn { agentId: string; subagentType: string; text: string; n: number }

export type FakeReply = { answer: string; reason?: 'answer' | 'error' } | 'silent'

export interface FakeAgents {
  respond: (turn: FakeTurn) => Promise<FakeReply>
  deny?: (subagentType: string) => string | undefined
  deliver: (e: { agentId: string; answer: string; reason: string }) => void
}

export function fakeEngine({ root, answers = [], env = {}, claude, command, agents, manualClock = false }: { root: string; answers?: string[]; env?: Record<string, string>; claude?: FakeClaude; command?: (input: FakeCommand) => Promise<unknown>; agents?: FakeAgents; manualClock?: boolean }): { $: EngineInterface; asked: string[]; submitted: string[]; logs: string[]; commands: FakeCommand[]; toasts: string[]; invalidated: string[]; spawned: FakeTurn[]; sent: string[]; fireTimers: () => void } {
  const spawned: FakeTurn[] = []
  const sent: string[] = []
  const turns = new Map<string, { subagentType: string; n: number }>()
  const timers = new Set<() => void>()
  const fireTimers = () => {
    const due = [...timers]
    timers.clear()
    due.forEach(fn => fn())
  }
  const turn = async (agentId: string, text: string): Promise<void> => {
    const agent = turns.get(agentId)
    if (!agents || !agent) throw new Error(`фейковый агент ${agentId} не запущен`)
    agent.n += 1
    const reply = await agents.respond({ agentId, subagentType: agent.subagentType, text, n: agent.n })
    if (reply !== 'silent') setImmediate(() => agents.deliver({ agentId, answer: reply.answer, reason: reply.reason ?? 'answer' }))
  }
  const asked: string[] = []
  const commands: FakeCommand[] = []
  const toasts: string[] = []
  const invalidated: string[] = []
  const submitted: string[] = []
  const logs: string[] = []
  const state = new Map<string, unknown>()
  const queue = [...answers]
  const $ = {
    fs: {
      read: async (path: string) => readFileSync(path, 'utf8'),
      write: async (path: string, text: string) => {
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, text)
      },
    },
    process: {
      run: async (argv: string[], init?: { cwd?: string; env?: Record<string, string>; stdin?: string }) => {
        if (argv[0] === 'claude') return claude ? claude(argv, init?.cwd ?? root) : { exitCode: 127, stdout: '', stderr: 'claude: command not found' }
        const result = spawnSync(argv[0], argv.slice(1), { cwd: init?.cwd ?? root, env: { ...process.env, ...init?.env }, input: init?.stdin, encoding: 'utf8' })
        return { exitCode: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? (result.error ? String(result.error) : '') }
      },
      spawn: () => {
        throw new Error('process.spawn в фейковом движке не поддерживается')
      },
    },
    ui: {
      ask: async (question: string) => {
        asked.push(question)
        if (queue.length === 0) throw new Error(`неожиданный вопрос: ${question}`)
        return queue.shift() as string
      },
      log: (text: string) => {
        logs.push(text)
      },
      toast: (text: string) => {
        toasts.push(text)
      },
      invalidate: (event: string) => {
        invalidated.push(event)
      },
    },
    command: {
      run: async (input: FakeCommand) => {
        commands.push(input)
        return command ? command(input) : { text: '' }
      },
    },
    state: {
      get: async (key: unknown) => ({ value: state.get(JSON.stringify(key)) }),
      set: async (key: unknown, value: unknown) => {
        state.set(JSON.stringify(key), value)
      },
    },
    session: {
      root: async () => root,
      id: async () => 'test-session',
      send: async ({ to, text }: { to: { agentId: string }; text: string }) => {
        sent.push(text)
        if (!turns.has(to.agentId)) return { isDelivered: false, reason: 'нет такого агента' }
        void turn(to.agentId, text)
        return { isDelivered: true }
      },
    },
    agent: {
      spawn: async ({ subagentType = 'general-purpose', prompt }: { subagentType?: string; prompt: string }) => {
        if (!agents) throw new Error('agent.spawn в фейковом движке без agents')
        const denied = agents.deny?.(subagentType)
        if (denied) return { deny: denied }
        const agentId = `ag-${spawned.length + 1}`
        spawned.push({ agentId, subagentType, text: prompt, n: 1 })
        turns.set(agentId, { subagentType, n: 0 })
        setImmediate(() => void turn(agentId, prompt))
        return { model: 'fake', agentId }
      },
      list: async () => [],
    },
    clock: {
      sleep: async () => undefined,
      after: (_ms: number, fn: () => void) => {
        if (!manualClock) {
          fn()
          return { cancel: () => undefined }
        }
        timers.add(fn)
        return { cancel: () => timers.delete(fn) }
      },
    },
    prompt: {
      submit: async ({ text }: { text: string }) => {
        submitted.push(text)
      },
    },
    env: { get: async (name: string) => env[name] },
    http: {
      fetch: async () => {
        throw new Error('http.fetch в фейковом движке не поддерживается')
      },
    },
    plugin: { root: PLUGIN_ROOT },
  }
  return { $: $ as unknown as EngineInterface, asked, submitted, logs, commands, toasts, invalidated, spawned, sent, fireTimers }
}
