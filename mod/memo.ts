import { gitText, type Run } from './git.ts'
import { fenced } from './run/input.ts'

export const MEMO_FILE = '.notes/project-memo.md'
const HEADER = /^<!-- review-kit: memo ([0-9a-f]{40}) -->(?:\r?\n)*/
const ANY_HEADER = /^<!-- review-kit: memo[^\n]*(?:\r?\n)*/
const SHORT_SHA = 10

export interface Memo {
  commit: string | null
  text: string
}

export function parseMemo(file: string): Memo {
  return { commit: HEADER.exec(file)?.[1] ?? null, text: file.replace(ANY_HEADER, '') }
}

export function memoFile(commit: string, text: string): string {
  return `<!-- review-kit: memo ${commit} -->\n\n${text.trim()}\n`
}

export function memoSection({ commit, text }: Memo): string {
  return `## PROJECT MEMO\nHow the project works at \`main\` commit ${commit?.slice(0, SHORT_SHA) ?? 'unknown'}. Context only: not a rule and not evidence, the code decides.\n${fenced(text, 'markdown')}`
}

export async function memoChanges(run: Run, from: string, to: string): Promise<string> {
  const [commits, stat] = await Promise.all([
    gitText(run, ['log', '--first-parent', '--format=%h %s', `${from}..${to}`]),
    gitText(run, ['diff', '--stat=160,120', '--no-color', '--no-renames', from, to]),
  ])
  return `## COMMITS\n${commits.trimEnd()}\n\n## STAT\n${stat.trimEnd()}\n`
}
