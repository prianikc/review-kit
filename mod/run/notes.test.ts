import { test } from 'node:test'
import assert from 'node:assert/strict'
import { notesOf } from './notes.ts'

const LINES = new Map([['a.ts', 5]])
const note = { id: 'N-1', file: 'a.ts', line: 2, severity: 'non-blocking', problem: 'имя непонятно' }

test('notesOf: пометка становится находкой пользователя', () => {
  assert.deepEqual(notesOf({ items: [note] }, LINES), [{ ...note, role: 'user', confidence: 100 }])
  assert.deepEqual(notesOf({ items: [] }, LINES), [])
})

test('notesOf: каждая ошибка — с причиной', () => {
  const bad = (over: object) => () => notesOf({ items: [{ ...note, ...over }] }, LINES)
  assert.throws(() => notesOf({}, LINES), /нет списка items/)
  assert.throws(() => notesOf({ items: [null] }, LINES), /id/)
  assert.throws(bad({ id: 'A-1' }), /id/)
  assert.throws(() => notesOf({ items: [note, note] }, LINES), /N-1: id повторяется/)
  assert.throws(bad({ file: 'x.ts' }), /N-1: файла x\.ts нет среди изменённых в PR/)
  assert.throws(bad({ line: 6 }), /N-1: строки 6 нет в a\.ts/)
  assert.throws(bad({ line: 0 }), /N-1: строки 0 нет в a\.ts/)
  assert.throws(bad({ severity: 'major' }), /N-1: severity/)
  assert.throws(bad({ problem: ' ' }), /N-1: пустой problem/)
})
