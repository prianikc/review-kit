import type { Finding } from './findings.ts'

const NOTE_ID = /^N-\d+$/

export function notesOf(value: unknown, lineCounts: Map<string, number>): Finding[] {
  const items = (value as { items?: unknown } | null)?.items
  if (!Array.isArray(items)) throw new Error('нет списка items')
  const seen = new Set<string>()
  return (items as Array<Partial<Finding> | null>).map(item => {
    const { id, file = '', line = 0, severity, problem } = item ?? {}
    if (typeof id !== 'string' || !NOTE_ID.test(id)) throw new Error(`id пометки — N-<номер>, а не ${String(id)}`)
    if (seen.has(id)) throw new Error(`${id}: id повторяется`)
    seen.add(id)
    const lines = lineCounts.get(file)
    if (lines === undefined) throw new Error(`${id}: файла ${file} нет среди изменённых в PR`)
    if (!Number.isInteger(line) || line < 1 || line > lines) throw new Error(`${id}: строки ${line} нет в ${file}`)
    if (severity !== 'blocking' && severity !== 'non-blocking') throw new Error(`${id}: severity — blocking или non-blocking`)
    if (typeof problem !== 'string' || !problem.trim()) throw new Error(`${id}: пустой problem`)
    return { id, role: 'user', file, line, severity, confidence: 100, problem }
  })
}
