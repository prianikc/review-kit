export type Schema = {
  type?: 'object' | 'array' | 'string' | 'integer' | 'boolean'
  enum?: readonly unknown[]
  required?: readonly string[]
  properties?: Record<string, Schema>
  items?: Schema
  minimum?: number
  maximum?: number
  minLength?: number
  additionalProperties?: boolean
}

const SEVERITY: Schema = { enum: ['blocking', 'non-blocking'] }

const CATEGORY: Schema = { enum: ['regression', 'goal', 'architecture', 'security', 'rule'] }

const CONFIDENCE: Schema = { type: 'integer', minimum: 0, maximum: 100 }

export const FINDINGS: Schema = {
  type: 'object',
  additionalProperties: false,
  required: ['findings', 'notChecked'],
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'file', 'line', 'severity', 'confidence', 'problem'],
        properties: {
          id: { type: 'string' },
          file: { type: 'string' },
          line: { type: 'integer', minimum: 1 },
          severity: SEVERITY,
          category: CATEGORY,
          confidence: CONFIDENCE,
          problem: { type: 'string', minLength: 1 },
          failureScenario: { type: 'string' },
          rule: {
            type: 'object',
            additionalProperties: false,
            required: ['file', 'quote'],
            properties: { file: { type: 'string' }, quote: { type: 'string' } },
          },
          suggestion: { type: 'string' },
          thread: { type: 'string' },
          authorReply: { type: 'string' },
          followUp: { type: 'string' },
          deferral: { type: 'string' },
        },
      },
    },
    notChecked: { type: 'array', items: { type: 'string' } },
  },
}

export const CORRECTNESS: Schema = {
  ...FINDINGS,
  properties: {
    ...FINDINGS.properties,
    threads: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'state'],
        properties: { id: { type: 'string' }, state: { enum: ['fixed', 'answered', 'deferred', 'not-fixed'] }, evidence: { type: 'string' } },
      },
    },
  },
}

export const VERDICTS: Schema = {
  type: 'object',
  additionalProperties: false,
  required: ['verdicts'],
  properties: {
    verdicts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'verdict'],
        properties: {
          id: { type: 'string' },
          verdict: { enum: ['refuted', 'confirmed', 'cannot-refute', 'closed'] },
          thread: { type: 'string' },
          evidence: { type: 'string' },
          duplicateOf: { type: 'string' },
          severity: SEVERITY,
          category: CATEGORY,
          confidence: CONFIDENCE,
        },
      },
    },
  },
}

export const TRIAGE: Schema = {
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'class', 'reason'],
        properties: {
          id: { type: 'string' },
          class: { enum: ['valid', 'todo', 'invalid', 'question', 'out-of-scope'] },
          reason: { type: 'string', minLength: 1 },
          evidence: { type: 'string' },
          fixed: { type: 'boolean' },
        },
      },
    },
  },
}

const FENCE = /```(?:json)?[ \t]*\n([\s\S]*?)\n[ \t]*```/g

function jsonText(text: string): string {
  const blocks = [...text.matchAll(FENCE)].map(match => match[1] as string)
  return (blocks.at(-1) ?? text).trim()
}

function typeOk(type: Schema['type'], value: unknown): boolean {
  if (type === 'object') return typeof value === 'object' && value !== null && !Array.isArray(value)
  if (type === 'array') return Array.isArray(value)
  if (type === 'integer') return Number.isInteger(value)
  return typeof value === type
}

function check(schema: Schema, value: unknown, path: string, errors: string[]): unknown {
  const at = path || 'answer'
  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${at}: expected one of ${schema.enum.map(item => JSON.stringify(item)).join(', ')}`)
    return value
  }
  if (schema.type && !typeOk(schema.type, value)) {
    errors.push(`${at}: expected ${schema.type}`)
    return value
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${at}: expected a number ≥ ${schema.minimum}`)
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${at}: expected a number ≤ ${schema.maximum}`)
  }
  if (typeof value === 'string' && schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${at}: expected at least ${schema.minLength} character(s)`)
  if (Array.isArray(value) && schema.items) return value.map((item, index) => check(schema.items as Schema, item, `${path}[${index}]`, errors))
  if (schema.type === 'object' && schema.properties) {
    const box = value as Record<string, unknown>
    for (const key of schema.required ?? []) if (!(key in box)) errors.push(`${path ? `${path}.` : ''}${key}: missing`)
    const kept = Object.entries(box).filter(([key]) => schema.additionalProperties !== false || key in (schema.properties ?? {}))
    return Object.fromEntries(kept.map(([key, item]) => {
      const inner = schema.properties?.[key]
      return [key, inner ? check(inner, item, `${path ? `${path}.` : ''}${key}`, errors) : item]
    }))
  }
  return value
}

export function readAnswer(schema: Schema, text: string): { value: unknown } | { error: string } {
  const raw = jsonText(text)
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { error: 'the final message has no JSON object — reply with one ```json block' }
  }
  const errors: string[] = []
  const value = check(schema, parsed, '', errors)
  return errors.length ? { error: errors.join('; ') } : { value }
}

export function answerFormat(schema: Schema): string {
  return [
    '## ANSWER FORMAT',
    'Your final message is one fenced ```json block with a single object matching this JSON Schema, and nothing after the block:',
    JSON.stringify(schema),
  ].join('\n')
}
