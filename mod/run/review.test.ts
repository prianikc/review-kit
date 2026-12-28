import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildDraft, buildReplies, chosenVerdict, openThreads, othersThreads, parseCovered, priorThreads, verdictName } from './review.ts'
import { MARKER } from '../status.ts'
import type { Finding } from './findings.ts'
import type { DiscussionThread } from './discussion.ts'
import type { IntakeItem } from '../status.ts'

const f = (id: string, severity: Finding['severity'], line = 3): Finding => ({ id, role: 'correctness', file: 'a.ts', line, severity, confidence: 90, problem: 'p' })
const CAPS = { inline: true, requestChanges: true }
const COVERED = new Map([['a.ts', new Set([3, 4])]])

test('verdictName: блокирующая — запрос изменений; только неблокирующие — одобрение с комментариями; ничего — одобрение', () => {
  assert.equal(verdictName([f('A-1', 'blocking')]), 'Changes requested')
  assert.equal(verdictName([f('A-1', 'non-blocking')]), 'Approved with comments')
  assert.equal(verdictName([]), 'Approved')
})

test('chosenVerdict: явный вердикт пользователя сильнее находок; иначе только по выбранным находкам', () => {
  assert.equal(chosenVerdict({ selected: [] }), 'Approved')
  assert.equal(chosenVerdict({ selected: [f('A-1', 'non-blocking')] }), 'Approved with comments')
  assert.equal(chosenVerdict({ selected: [f('A-1', 'blocking')], verdict: 'approve' }), 'Approved with comments')
  assert.equal(chosenVerdict({ selected: [f('A-1', 'non-blocking')], verdict: 'request-changes' }), 'Changes requested')
  assert.equal(chosenVerdict({ selected: [], verdict: 'approve' }), 'Approved')
  assert.equal(chosenVerdict({ selected: [f('A-1', 'blocking')] }), 'Changes requested')
})

test('buildDraft: явное одобрение без выбранных находок — голое одобрение', () => {
  const { draft } = buildDraft({ selected: [], texts: { summary: 'Итог', comments: {} }, verdict: chosenVerdict({ selected: [], verdict: 'approve' }), approve: true, covered: COVERED, capabilities: CAPS })
  assert.deepEqual(draft, { verdict: 'approve', body: '', comments: [] })
})

test('parseCovered: строки новых хунков по файлам', () => {
  const diff = '--- a/a.ts\n+++ b/a.ts\n@@ -1,0 +3,2 @@\n+x\n+y\n--- a/gone.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-z\n'
  assert.deepEqual([...parseCovered(diff)], [['a.ts', new Set([3, 4])]])
})

test('buildDraft: inline в diff, вне diff — в тело; request changes без лишнего текста', () => {
  const { draft } = buildDraft({ selected: [f('A-1', 'blocking', 3), f('A-2', 'non-blocking', 9)], texts: { comments: { 'A-1': 'один', 'A-2': 'два' } }, verdict: 'Changes requested', approve: false, covered: COVERED, capabilities: CAPS })
  assert.deepEqual(draft, { verdict: 'request-changes', body: 'Вне diff:\n- a.ts:9 — TODO: два', comments: [{ path: 'a.ts', line: 3, body: 'один' }] })
})

test('buildDraft: approve только при одобряемом вердикте; без approve — комментарий', () => {
  assert.throws(() => buildDraft({ selected: [f('A-1', 'blocking')], texts: { comments: { 'A-1': 'x' } }, verdict: 'Changes requested', approve: true, covered: COVERED, capabilities: CAPS }), /одобрение при вердикте Changes requested невозможно/)
  assert.equal(buildDraft({ selected: [], texts: { comments: {} }, verdict: 'Approved', approve: true, covered: COVERED, capabilities: CAPS }).draft.verdict, 'approve')
  assert.deepEqual(buildDraft({ selected: [], texts: { comments: {} }, verdict: 'Approved', approve: false, covered: COVERED, capabilities: CAPS }).draft, { verdict: 'comment', body: 'Замечаний нет.', comments: [] })
})

test('buildDraft: одобрение без находок — без тела и комментариев, даже с summary', () => {
  assert.deepEqual(buildDraft({ selected: [], texts: { summary: 'Всё хорошо', comments: {} }, verdict: 'Approved', approve: true, covered: COVERED, capabilities: CAPS }).draft, { verdict: 'approve', body: '', comments: [] })
  assert.equal(buildDraft({ selected: [f('A-1', 'non-blocking')], texts: { summary: 'Итог', comments: { 'A-1': 'x' } }, verdict: 'Approved with comments', approve: true, covered: COVERED, capabilities: CAPS }).draft.body, 'Итог')
})

test('chosenVerdict: только по выбранным находкам — открытые треды и прошлые замечания вердикт не поднимают; без содержания запроса изменений нет', () => {
  assert.equal(chosenVerdict({ selected: [f('A-1', 'non-blocking')] }), 'Approved with comments')
  assert.equal(chosenVerdict({ selected: [f('A-1', 'blocking')] }), 'Changes requested')
  assert.equal(chosenVerdict({ selected: [] }), 'Approved')
  assert.throws(() => chosenVerdict({ selected: [], verdict: 'request-changes' }), /запрос изменений без комментариев не отправляется/)
  assert.equal(chosenVerdict({ selected: [], verdict: 'request-changes', content: 1 }), 'Changes requested')
})

test('buildDraft: request changes с пустым телом — «Нужны правки.», с комментариями к строкам и без (Forgejo требует тело)', () => {
  assert.equal(buildDraft({ selected: [f('A-1', 'blocking')], texts: { comments: { 'A-1': 'x' } }, verdict: 'Changes requested', approve: false, covered: COVERED, capabilities: CAPS }).draft.body, 'Нужны правки.')
  assert.equal(buildDraft({ selected: [], texts: { comments: {} }, verdict: 'Changes requested', approve: false, covered: COVERED, capabilities: CAPS }).draft.body, 'Нужны правки.')
})

test('buildReplies: пункты прошлых замечаний — тред или цитата', () => {
  const prior = [{ id: 'r1/c1', threadId: 'r1:a.ts:3', quote: 'null тут' }, { id: 'review/r1', threadId: null, quote: 'Общее\nвторая' }]
  assert.deepEqual(buildReplies(prior, { 'r1/c1': 'Не принято', 'review/r1': 'Ответ' }), [
    { threadId: 'r1:a.ts:3', body: `Не принято\n\n${MARKER}` },
    { quote: 'Общее', body: `Ответ\n\n${MARKER}` },
  ])
})

test('buildDraft: система без request changes и без inline — комментарий, всё в теле, заметки', () => {
  const { draft, notes } = buildDraft({ selected: [f('A-1', 'blocking')], texts: { comments: { 'A-1': 'x' } }, verdict: 'Changes requested', approve: false, covered: COVERED, capabilities: { inline: false, requestChanges: false } })
  assert.deepEqual(draft, { verdict: 'comment', body: 'Вне diff:\n- a.ts:3 — x', comments: [] })
  assert.equal(notes.length, 2)
})

test('buildDraft: нет текста для находки — ошибка', () => {
  assert.throws(() => buildDraft({ selected: [f('A-1', 'non-blocking')], texts: { comments: {} }, verdict: 'Approved with comments', approve: false, covered: COVERED, capabilities: CAPS }), /нет текста для: A-1/)
})

test('buildReplies: тред/общий, цитата — первая строка до 200, маркер, пустые пропускаются, неизвестный id — ошибка', () => {
  const items: IntakeItem[] = [
    { id: 'r1/c1', kind: 'thread', reviewId: 'r1', threadId: 'r1:a.ts:3', path: 'a.ts', position: 3, commitId: 'h', author: 'carol', quote: 'carol: x', stale: false, disagree: false },
    { id: 'issue/9', kind: 'issue', reviewId: null, threadId: null, path: null, position: null, commitId: '', author: 'dave', quote: `${'я'.repeat(250)}\nвторая`, stale: false, disagree: false },
  ]
  const replies = buildReplies(items, { 'r1/c1': ' Сделано ', 'issue/9': 'Ответ', })
  assert.deepEqual(replies[0], { threadId: 'r1:a.ts:3', body: 'Сделано\n\n<!-- review-kit -->' })
  assert.equal(replies[1].quote, 'я'.repeat(200))
  assert.equal(buildReplies(items, { 'r1/c1': '   ' }).length, 0)
  assert.throws(() => buildReplies(items, { nope: 'x' }), /нет пункта для ответа: nope/)
})

test('buildDraft: неблокирующая в строке — с префиксом TODO; находка человека (без role) — как есть', () => {
  const human: Finding = { id: 'h1', file: 'a.ts', line: 4, severity: 'non-blocking', confidence: 100, problem: 'своё' }
  const { draft } = buildDraft({ selected: [f('A-1', 'non-blocking', 3), human], texts: { comments: { 'A-1': 'вынести в константу', h1: 'своё' } }, verdict: 'Approved with comments', approve: true, covered: COVERED, capabilities: CAPS })
  assert.deepEqual(draft.comments.map(c => c.body), ['TODO: вынести в константу', 'своё'])
})

test('openThreads: неблокирующий тред не открыт для вердикта; тред без префикса — открыт', () => {
  const threads = [{ id: 'T1', place: 'a:1', status: 'open', last: 'мы', nonBlocking: true, commentIds: ['1'] }, { id: 'T2', place: 'a:2', status: 'open', last: 'мы', nonBlocking: false, commentIds: ['2'] }] as DiscussionThread[]
  assert.deepEqual(openThreads(threads), ['T2'])
})

test('othersThreads: только открытые чужие треды, с находками всех групп', () => {
  const t = (id: string, opener: string, status = 'open', reply?: string) => ({ id, place: `a:${id.slice(1)}`, status, last: opener, opener, nonBlocking: false, commentIds: [id], ...(reply ? { lastAuthorReply: reply } : {}) }) as DiscussionThread
  const threads = [t('T1', 'мы'), t('T2', 'ревьюер'), t('T3', 'ревьюер', 'resolved'), t('T4', 'автор'), t('T5', 'ревьюер', 'open', 'поправлю')]
  const a1 = { ...f('A-1', 'blocking', 2), thread: 'T2' }
  const b1 = { ...f('B-1', 'non-blocking', 5), thread: 'T5' }
  assert.deepEqual(othersThreads(threads, { findings: [a1], belowBar: [], unconfirmed: [b1] }), [{ id: 'T2', place: 'a:2', replied: false, findings: ['A-1'] }, { id: 'T5', place: 'a:5', replied: true, findings: ['B-1'] }])
  assert.deepEqual(othersThreads([t('T2', 'ревьюер')], { findings: [], belowBar: [], unconfirmed: [] }), [{ id: 'T2', place: 'a:2', replied: false, findings: [] }])
})

test('priorThreads: только наши треды, включая закрытые; каждое состояние', () => {
  const t = (id: string, opener: 'мы' | 'ревьюер' = 'мы', status: 'open' | 'resolved' = 'open'): DiscussionThread => ({ id, place: `a.ts:${id.slice(1)}`, status, last: opener, opener, nonBlocking: false, commentIds: [] })
  const none = { findings: [], belowBar: [], unconfirmed: [], deferred: [] }
  const state = (threads: DiscussionThread[], answers: Parameters<typeof priorThreads>[1], groups: Partial<typeof none> | object = {}) => priorThreads(threads, answers, { ...none, ...groups }).map(item => [item.id, item.state])
  assert.deepEqual(state([t('T1'), t('T2', 'ревьюер'), t('T3', 'мы', 'resolved')], [{ id: 'T1', state: 'fixed', evidence: 'a.ts:4 — да' }, { id: 'T3', state: 'not-fixed' }, { id: 'T9', state: 'fixed', evidence: 'a.ts:1 — да' }]), [['T1', 'fixed'], ['T3', 'not-fixed']])
  assert.deepEqual(state([t('T1'), t('T2')], [{ id: 'T1', state: 'answered', evidence: 'так задумано' }, { id: 'T2', state: 'deferred' }]), [['T1', 'answered'], ['T2', 'deferred']])
  assert.deepEqual(state([t('T1'), t('T2')], [{ id: 'T2', state: 'fixed', evidence: 'исправлено' }]), [['T1', 'unchecked'], ['T2', 'unchecked']])
})

test('priorThreads: находки сильнее ответа агента', () => {
  const thread: DiscussionThread = { id: 'T1', place: 'a.ts:1', status: 'open', last: 'мы', opener: 'мы', nonBlocking: false, commentIds: [] }
  const on = (id: string, verdict: string): Finding => ({ ...f(id, 'blocking'), thread: 'T1', verdict })
  const none = { findings: [], belowBar: [], unconfirmed: [], deferred: [] }
  const fixed = [{ id: 'T1', state: 'fixed' as const, evidence: 'a.ts:4 — да' }]
  assert.deepEqual(priorThreads([thread], fixed, { ...none, findings: [on('A-1', 'confirmed')] }), [{ id: 'T1', place: 'a.ts:1', status: 'open', state: 'not-fixed', findings: ['A-1'] }])
  assert.equal(priorThreads([thread], fixed, { ...none, belowBar: [on('A-1', 'confirmed')] })[0].state, 'not-fixed')
  assert.equal(priorThreads([thread], fixed, { ...none, belowBar: [on('A-1', 'cannot-refute')] })[0].state, 'fixed')
  assert.equal(priorThreads([thread], fixed, { ...none, deferred: [on('A-1', 'confirmed')] })[0].state, 'deferred')
  assert.equal(priorThreads([thread], [{ id: 'T1', state: 'not-fixed' }], { ...none, unconfirmed: [on('A-1', 'refuted')] })[0].state, 'unchecked')
})
