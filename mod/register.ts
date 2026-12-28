import { update, type Register, type EngineInterface } from 'claude-code'
import { parseRole, type GatedAgent } from './manifest.ts'
import type { ExplicitVerdict } from './run/review.ts'
import { projectRoot } from './kit/engine.ts'
import { activeRun, runFacts, READ_ONLY_SCENARIOS, finishRun } from './kit/state.ts'
import { SETTINGS } from './kit/forge.ts'
import { backgroundReview, reviewWorktreesAnswer } from './kit/worktrees.ts'
import { type PrepareKind, type FunnelId, prepare, collect, prepareGuide } from './kit/prepare.ts'
import { abandonFunnels, anyFunnelRunning, isFunnelAgent, settleTurn } from './kit/funnel.ts'
import { prepareMemo, saveMemo } from './kit/memo.ts'
import { publishReview, publishReplies, commitPush } from './kit/publish.ts'
import { finishReview } from './kit/finish.ts'
import { parsePrArgs, routePr, startConflict } from './kit/start.ts'
import { GUARD_FAILED, readGatedAgent } from './kit/gate.ts'
import { registerBand, startAgentsPoll } from './kit/band.ts'

const GATED_AGENT = { plugin: 'review-kit', key: 'gatedAgent' } as const

const AGENT_TYPES = ['review-kit:correctness', 'review-kit:quality', 'review-kit:refuter', 'review-kit:triage']

const NOTIFICATION_DROPPED = 'review-kit: агент воронки ответил — итог придёт сообщением'

function changeGatedAgent($: EngineInterface, agentId: string, change: (agent: GatedAgent) => GatedAgent): Promise<unknown> {
  return update($, { ...GATED_AGENT, id: agentId }, value => change(value as GatedAgent))
}

const TOOL_SPECS = [
  {
    name: 'review_publish',
    description: 'Publish the review of the active review-kit run: findings by ids (or "all") — confirmed, below the bar or unconfirmed — with texts from texts.json; "all" leaves out findings the author deferred (deferred) — name their ids to publish them. From chat the verdict follows the selected findings only (a blocking finding → request changes, otherwise approve; nothing selected → never request changes); verdict: "approve" | "request-changes" — the verdict the user named — overrides that, and an approval without selected findings goes out bare. The tool asks the user itself, publishing only on «Да». source: "ext/<name>" — the folder of an extension inside .review-kit/run/<N>/ with its own findings.json ({"findings"}) and texts.json ({"comments", "summary"?}); ids pick from those findings, summary becomes the review body, verdict is required; the tool still asks «Да/Нет». The user\'s own notes from notes.json (ids N-1…) are chosen the same way and are part of "all". Refuses when the run has no agent results. Answers "published: <url> (вердикт …)" or "not published: … (вердикт …)" — «пользователь отказал» or «окно подтверждения не открылось».',
    inputSchema: { type: 'object', properties: { pr: { type: 'number' }, ids: { oneOf: [{ const: 'all' }, { type: 'array', items: { type: 'string' } }] }, source: { type: 'string' }, verdict: { enum: ['approve', 'request-changes'] } }, required: ['pr', 'ids'] },
    isDeferred: false,
  },
  {
    name: 'replies_publish',
    description: 'Publish the replies from .review-kit/run/<N>/replies.json ({"replies": {"<item id>": "<text>"}}) into the threads of the own PR. The tool asks the user itself. Answers "published: <n>" or "not published: …".',
    inputSchema: { type: 'object', properties: { pr: { type: 'number' } }, required: ['pr'] },
    isDeferred: false,
  },
  {
    name: 'commit_push',
    description: 'Commit the round paths of the own PR with a one-line message and push (in a conflict run: commit the base merge, paths = the resolved conflict files), after the user confirms in the tool\'s own dialog. Safe to repeat: a committed round is only pushed. Answers "pushed: …", "not pushed: …" (rejected — the user pulls with rebase first) or "not done: …" (a failing pre-commit hook output included).',
    inputSchema: { type: 'object', properties: { pr: { type: 'number' }, message: { type: 'string' }, paths: { type: 'array', items: { type: 'string' } } }, required: ['pr', 'message', 'paths'] },
    isDeferred: false,
  },
  {
    name: 'conflict_start',
    description: 'Start a conflict run for the own PR: switch the tree to its branch and merge the base into it. Asks the user in dialogs. Answers text ending with "conflicts:" + files to resolve, "resolved: …", "merged: …" (merge committed, not pushed), "clean: …" (no conflicts, run closed) or "not started: …".',
    inputSchema: { type: 'object', properties: { pr: { type: 'number' } }, required: ['pr'] },
    isDeferred: false,
  },
  {
    name: 'review_start',
    description: 'Start the review-kit flow for a PR the user named in words, or list PRs with something to do when no number is given. Asks the user in dialogs; answers with text.',
    inputSchema: { type: 'object', properties: { pr: { type: 'number' } } },
    isDeferred: false,
  },
  {
    name: 'review_prepare',
    description: 'Prepare agent input for the active review-kit run and start its agents in the background: kind review | feedback | fix-check (fix-check needs paths = the round paths). Answers JSON { started: [id], notes, overview? } (overview — kind feedback: every comment of the PR, ready to show), or "review-kit: …" on error. When the agents finish, the mod sends the message «review-kit: агенты PR <N> закончили (<id>)» — then call review_collect. Never start the review-kit agents yourself.',
    inputSchema: { type: 'object', properties: { pr: { type: 'number' }, kind: { enum: ['review', 'feedback', 'fix-check'] }, paths: { type: 'array', items: { type: 'string' } } }, required: ['pr', 'kind'] },
    isDeferred: false,
  },
  {
    name: 'review_collect',
    description: 'Collect a finished review-kit funnel: id from review_prepare\'s started, after the mod\'s message that the agents finished. Answers the result JSON (findings); for triage — the summary ready to show and the triage.json path; or "review-kit: …" when the agents still run or the review did not happen.',
    inputSchema: { type: 'object', properties: { pr: { type: 'number' }, id: { enum: ['funnel', 'triage', 'fix-check'] } }, required: ['pr', 'id'] },
    isDeferred: false,
  },
  {
    name: 'review_worktree',
    description: 'Only when the user asks to open several PRs at once, or to run a review in the background (then one PR is fine). For one PR without such a request run /pr N in this session, never this tool. Creates a review worktree for each named PR (no prs — every PR with something to do) and starts its review in a background Claude Code session named PR-<N>. Answers JSON { trees: [{ pr, path, session: { id, name } }], here: [{ pr, reason? }], skipped: [{ pr, reason }], text }. Show text to the user as is. Then, for the first PR of here, run its review in this session (review_start with that pr); the next one after review_finish of the previous. Unused clean worktrees are removed by the next /pr in the main tree.',
    inputSchema: { type: 'object', properties: { prs: { type: 'array', items: { type: 'number' } } } },
    isDeferred: false,
  },
  {
    name: 'guide_prepare',
    description: 'Prepare the input for a short guide to a PR or a commit: target is a PR number ("140", "#140") or a commit id/ref. Fetches the PR when needed, never switches the tree. Answers "guide: <path>" + the heading line — the file holds the PR description or commit message, commits, stat, notes and the diff; or "review-kit: …" on error.',
    inputSchema: { type: 'object', properties: { target: { type: 'string' } }, required: ['target'] },
    isDeferred: false,
  },
  {
    name: 'memo_prepare',
    description: 'Compare the local project memo (.notes/project-memo.md of the main tree) with a fresh origin/main and prepare its draft. Answers lines: "memo: missing | rebuild | stale | fresh", "commit: <origin/main sha>", "from: <sha the memo describes | none>", "draft: <path to edit>", for stale also "changes: <path>" — commits and stat merged since; or "review-kit: …" on error.',
    inputSchema: { type: 'object', properties: {} },
    isDeferred: false,
  },
  {
    name: 'memo_save',
    description: 'Save the draft of memo_prepare as the project memo; commit and from — exactly as memo_prepare answered. The memo stays local, out of git. Answers "saved: <path>" or "not saved: …".',
    inputSchema: { type: 'object', properties: { commit: { type: 'string' }, from: { type: 'string' } }, required: ['commit', 'from'] },
    isDeferred: false,
  },
  {
    name: 'review_finish',
    description: 'Close the active review-kit run for this PR when the review is done. A review that ran in its own review worktree also removes that worktree — the answer then says so, and no command works in this tab afterwards.',
    inputSchema: { type: 'object', properties: { pr: { type: 'number' } }, required: ['pr'] },
    isDeferred: false,
  },
]

const COMMAND_SPECS = [
  { name: 'pr', description: 'Список PR, сценарий для PR N, ревью в фоне (bg) или stop', argumentHint: '[номер PR [review|feedback|fix|bg]] | stop' },
]

export const register: Register = (on, options) => {
  SETTINGS.options = { ...options }
  on('session.start', async ($, e, next) => {
    for (const spec of TOOL_SPECS) {
      await $.tool.register(spec).catch(error => $.ui.log(`review-kit: инструмент ${spec.name} не зарегистрирован: ${String(error)}`))
    }
    for (const spec of COMMAND_SPECS) {
      await $.command.register(spec).catch(error => $.ui.log(`review-kit: команда /${spec.name} не зарегистрирована: ${String(error)}`))
    }
    if (e.isInteractive) startAgentsPoll($)
    await abandonFunnels($).catch(error => $.ui.log(`review-kit: прерванные воронки не разобраны: ${String(error)}`))
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    settleTurn(e)
    return next(e)
  }).catch(($, e, next) => next(e))

  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind !== 'task-notification') return next(e)
    const agentId = /<task-id>([^<]+)<\/task-id>/.exec(e.text)?.[1]
    if (agentId && (isFunnelAgent(agentId) || (await readGatedAgent($, agentId)))) return { drop: NOTIFICATION_DROPPED }
    return next(e)
  }).catch(($, e, next) => next(e))

  // Типы воронки видны движку только пока воронка жива: возобновить завершённого агента (session.send) можно лишь для предлагаемого типа.
  for (const agent of AGENT_TYPES) on('agent.offer', { agent }, () => ({ isOffered: anyFunnelRunning() })).catch(($, e, next) => (next.called ? next(e) : { isOffered: false }))

  // Пока типы предлагаются, модель не запускает их сама: допускается только запуск воронки (заголовок review-kit-role в промпте).
  on('agent.spawn', async ($, e, next) => {
    if (!AGENT_TYPES.includes(e.subagentType)) return next(e)
    return parseRole(e.prompt) && anyFunnelRunning() ? next(e) : { deny: 'review-kit: агентов воронки запускает только мод' }
  }).catch(($, e, next) => (next.called ? next(e) : { deny: GUARD_FAILED }))

  on('command.run', { command: 'pr' }, async ($, e) => {
    const args = parsePrArgs(String(e.args ?? ''))
    if ('error' in args) return { text: args.error }
    if ('stop' in args) {
      const active = await activeRun($)
      if (active === undefined) return { text: 'Активного прогона нет.' }
      await finishRun($, active, 'aborted')
      return { text: `Прогон PR ${active} закрыт.` }
    }

    try {
      if ('background' in args && args.background && args.pr !== undefined) return { text: await backgroundReview($, args.pr) }
      return { text: await routePr($, args.pr, 'submit', args.scenario) }
    } catch (error) {
      return { text: `review-kit: ${(error as Error).message}` }
    }
  })

  on('tool.call', { tool: 'mcp__review-kit__review_start' }, async ($, e) => {
    const { pr } = e as unknown as { pr?: number }
    if (pr !== undefined && (!Number.isInteger(pr) || pr < 1)) return { result: 'review-kit: номер PR — целое больше нуля' }

    try {
      return { result: await routePr($, pr, 'return') }
    } catch (error) {
      return { result: `review-kit: ${(error as Error).message}` }
    }
  }).catch(() => ({ result: 'review-kit: review_start не выполнен' }))

  on('tool.call', { tool: 'mcp__review-kit__review_prepare' }, async ($, e) => {
    const { pr, kind, paths } = e as unknown as { pr: number; kind: PrepareKind; paths?: string[] }
    try {
      return { result: JSON.stringify(await prepare($, pr, kind, paths ?? [])) }
    } catch (error) {
      return { result: `review-kit: ${(error as Error).message}` }
    }
  }).catch(() => ({ result: 'review-kit: review_prepare не выполнен' }))

  on('tool.call', { tool: 'mcp__review-kit__review_collect' }, async ($, e) => {
    const { pr, id } = e as unknown as { pr: number; id: FunnelId }
    try {
      return { result: await collect($, pr, id) }
    } catch (error) {
      return { result: `review-kit: ${(error as Error).message}` }
    }
  }).catch(() => ({ result: 'review-kit: review_collect не выполнен' }))

  on('tool.call', { tool: 'mcp__review-kit__review_publish' }, async ($, e) => {
    try {
      return { result: await publishReview($, e as unknown as { pr: number; ids: string[] | 'all'; source?: string; verdict?: ExplicitVerdict }) }
    } catch (error) {
      return { result: `review-kit: ${(error as Error).message}` }
    }
  }).catch(() => ({ result: 'review-kit: review_publish не выполнен' }))

  on('tool.call', { tool: 'mcp__review-kit__replies_publish' }, async ($, e) => {
    try {
      return { result: await publishReplies($, (e as unknown as { pr: number }).pr) }
    } catch (error) {
      return { result: `review-kit: ${(error as Error).message}` }
    }
  }).catch(() => ({ result: 'review-kit: replies_publish не выполнен' }))

  on('tool.call', { tool: 'mcp__review-kit__commit_push' }, async ($, e) => {
    try {
      return { result: await commitPush($, e as unknown as { pr: number; message: string; paths: string[] }) }
    } catch (error) {
      return { result: `review-kit: ${(error as Error).message}` }
    }
  }).catch(() => ({ result: 'review-kit: commit_push не выполнен' }))

  on('tool.call', { tool: 'mcp__review-kit__conflict_start' }, async ($, e) => {
    const { pr } = e as unknown as { pr: number }
    if (!Number.isInteger(pr) || pr < 1) return { result: 'not started: номер PR — целое больше нуля' }
    try {
      return { result: await startConflict($, pr) }
    } catch (error) {
      return { result: `review-kit: ${(error as Error).message}` }
    }
  }).catch(() => ({ result: 'review-kit: conflict_start не выполнен' }))

  on('tool.call', { tool: 'mcp__review-kit__review_worktree' }, async ($, e) => {
    try {
      return { result: JSON.stringify(await reviewWorktreesAnswer($, (e as unknown as { prs?: number[] }).prs)) }
    } catch (error) {
      return { result: `review-kit: ${(error as Error).message}` }
    }
  }).catch(() => ({ result: 'review-kit: review_worktree не выполнен' }))

  on('tool.call', { tool: 'mcp__review-kit__guide_prepare' }, async ($, e) => {
    try {
      return { result: await prepareGuide($, String((e as unknown as { target?: unknown }).target ?? '')) }
    } catch (error) {
      return { result: `review-kit: ${(error as Error).message}` }
    }
  }).catch(() => ({ result: 'review-kit: guide_prepare не выполнен' }))

  on('tool.call', { tool: 'mcp__review-kit__memo_prepare' }, async $ => {
    try {
      return { result: await prepareMemo($) }
    } catch (error) {
      return { result: `review-kit: ${(error as Error).message}` }
    }
  }).catch(() => ({ result: 'review-kit: memo_prepare не выполнен' }))

  on('tool.call', { tool: 'mcp__review-kit__memo_save' }, async ($, e) => {
    try {
      return { result: await saveMemo($, e as unknown as { commit: string; from: string }) }
    } catch (error) {
      return { result: `review-kit: ${(error as Error).message}` }
    }
  }).catch(() => ({ result: 'review-kit: memo_save не выполнен' }))

  on('tool.call', { tool: 'mcp__review-kit__review_finish' }, async ($, e) => {
    const { pr } = e as unknown as { pr: number }
    return { result: await finishReview($, pr) }
  })

  on('tool.call', { tool: 'Read' }, async ($, e, next) => {
    const ran = await next(e)
    const agentId = (e as { agentId?: string }).agentId
    const input = e as unknown as { file_path?: string; offset?: number; limit?: number }
    const gated = await readGatedAgent($, agentId)
    const path = input.file_path
    if (!gated || ran.isError || input.offset !== undefined || input.limit !== undefined || !path) return ran

    await changeGatedAgent($, agentId as string, agent => ({ ...agent, read: [...agent.read, path] }))
    return ran
  }).catch(($, e, next) => next(e))

  for (const tool of ['Edit', 'Write', 'NotebookEdit']) {
    on('tool.call', { tool }, async ($, e, next) => {
      const run = await runFacts($)
      const input = e as { file_path?: string; notebook_path?: string }
      const path = String(input.file_path ?? input.notebook_path ?? '').replace(/^\.\//, '')
      const inRunDir = path.startsWith(`${await projectRoot($)}/.review-kit/`) || path.startsWith('.review-kit/')
      if (run?.status !== 'active' || !run.scenario || !READ_ONLY_SCENARIOS.includes(run.scenario) || inRunDir) return next(e)
      return { deny: 'review-kit: в ревью код не правится — оформи находкой' }
    }).catch(($, e, next) => (next.called ? next(e) : { deny: GUARD_FAILED }))
  }

  registerBand(on)
}
