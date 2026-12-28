import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CORRECTNESS, FINDINGS, TRIAGE, VERDICTS, answerFormat, readAnswer } from './schemas.ts'

test('ответ в ```json-блоке после текста — берётся последний блок', () => {
  const text = 'Готово.\n```json\n{"findings":[],"notChecked":["x"]}\n```\nстарое:\n```json\n{"findings":[],"notChecked":[]}\n```'
  assert.deepEqual(readAnswer(FINDINGS, text), { value: { findings: [], notChecked: [] } })
})

test('голый JSON без блока принимается', () => {
  assert.deepEqual(readAnswer(VERDICTS, '{"verdicts":[]}'), { value: { verdicts: [] } })
  assert.deepEqual(readAnswer(VERDICTS, '\n  {"verdicts":[{"id":"A-1","verdict":"confirmed","confidence":80}]}  \n'), { value: { verdicts: [{ id: 'A-1', verdict: 'confirmed', confidence: 80 }] } })
})

test('блок ``` без метки json тоже принимается', () => {
  assert.deepEqual(readAnswer(VERDICTS, 'итог:\n```\n{"verdicts":[]}\n```'), { value: { verdicts: [] } })
})

test('лишние ключи отбрасываются, ошибки типов и enum — с путём', () => {
  const ok = readAnswer(TRIAGE, '{"items":[{"id":"1","class":"valid","reason":"r","extra":1}],"note":"x"}')
  assert.deepEqual(ok, { value: { items: [{ id: '1', class: 'valid', reason: 'r' }] } })
  const bad = readAnswer(FINDINGS, '{"findings":[{"id":"x","file":"a","line":0,"severity":"major","confidence":5,"problem":"p"}],"notChecked":[]}')
  assert.ok('error' in bad)
  assert.match(bad.error, /findings\[0\]\.line/)
  assert.match(bad.error, /findings\[0\]\.severity/)
})

test('целое, границы, minLength, вложенный объект rule', () => {
  const finding = { id: 'x', file: 'a', line: 2, severity: 'blocking', category: 'rule', confidence: 101, problem: '', rule: { file: 'r.md' } }
  const bad = readAnswer(FINDINGS, JSON.stringify({ findings: [{ ...finding, line: 1.5 }], notChecked: [] }))
  assert.ok('error' in bad)
  assert.match(bad.error, /findings\[0\]\.line: expected integer/)
  assert.match(bad.error, /findings\[0\]\.confidence: .*≤ 100/)
  assert.match(bad.error, /findings\[0\]\.problem: .*at least 1/)
  assert.match(bad.error, /findings\[0\]\.rule\.quote: missing/)
})

test('не JSON, не объект и пропущенное обязательное поле — ошибка', () => {
  assert.match((readAnswer(VERDICTS, 'не знаю') as { error: string }).error, /JSON/)
  assert.match((readAnswer(VERDICTS, '') as { error: string }).error, /JSON/)
  assert.match((readAnswer(VERDICTS, '[1,2]') as { error: string }).error, /expected object/)
  assert.match((readAnswer(FINDINGS, '{"findings":[]}') as { error: string }).error, /notChecked: missing/)
  assert.match((readAnswer(TRIAGE, '{"items":"нет"}') as { error: string }).error, /items: expected array/)
})

test('answerFormat называет блок json и содержит схему', () => {
  assert.match(answerFormat(VERDICTS), /```json/)
  assert.match(answerFormat(VERDICTS), /"verdicts"/)
  assert.match(answerFormat(VERDICTS), /^## ANSWER FORMAT/)
})

test('слова отсрочки автора (deferral) сохраняются в находке', () => {
  const finding = { id: 'x', file: 'a', line: 2, severity: 'blocking', confidence: 90, problem: 'p', thread: 'T1', deferral: 'сделаем позже' }
  assert.deepEqual(readAnswer(FINDINGS, JSON.stringify({ findings: [finding], notChecked: [] })), { value: { findings: [finding], notChecked: [] } })
})

test('CORRECTNESS: threads необязателен, состояние — из списка; у FINDINGS поля нет', () => {
  const answer = { findings: [], notChecked: [], threads: [{ id: 'T1', state: 'fixed', evidence: 'a.ts:4 — есть проверка' }] }
  assert.deepEqual(readAnswer(CORRECTNESS, JSON.stringify(answer)), { value: answer })
  assert.deepEqual(readAnswer(CORRECTNESS, '{"findings":[],"notChecked":[]}'), { value: { findings: [], notChecked: [] } })
  assert.match((readAnswer(CORRECTNESS, '{"findings":[],"notChecked":[],"threads":[{"id":"T1","state":"ok"}]}') as { error: string }).error, /threads\[0\]\.state/)
  assert.deepEqual(readAnswer(FINDINGS, JSON.stringify(answer)), { value: { findings: [], notChecked: [] } })
})
