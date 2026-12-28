---
name: pr-review-run
description: Use when review-kit opened a review run for a PR (.review-kit/run/<N>/context.json exists, scenario review) — review it with the agents and report. Publishing is review-kit:pr-publish-run. Not for own fixes.
user-invocable: false
---

# pr-review-run

The mod already switched the tree to the PR and opened the run; the agents run on the session's model. Read `.review-kit/run/<N>/context.json`:
`number`, `title`, `author`, `isOwn`, `state`, `status`, `baseFallback`, `baseNote`. Ask nothing before the review.
No `context.json` → tell the user to run `/pr <N> review` and stop.

## 1. Review

1. `review_prepare` with `pr`, `kind: "review"`. An answer starting with `review-kit:` → report it, `review_finish`, stop. Do not review the changes yourself, give no verdict and offer no publishing — unless the user asks for it in a new message.
2. The mod starts the agents itself, in the background; never start them yourself (no Workflow, no Agent tool).
3. While the agents work, prepare the user to read the PR:
   1. follow the `review-kit:memo` skill (Skill tool) — every round, it updates the memo when `main` moved. Its failure
      does not stop the review: show its line and go on.
   2. say «Агенты проверяют PR <N> — пока гайд по изменениям:» and follow the `review-kit:guide` skill (Skill tool) with
      target `<N>`. Its failure does not stop the review — show its `review-kit: …` line.

   Then end the turn with «Отчёт придёт, когда агенты закончат.» and do nothing else until the mod's message
   «review-kit: агенты PR <N> закончили (funnel)» or «… прерваны …» arrives. The message arrived before both were done →
   finish them first.
4. `review_collect` with `pr`, `id: "funnel"`. An answer «review-kit: агенты ещё работают …» → end the turn and wait for
   the mod's message again.
   An answer starting with «PR изменился во время прогона:» → show that line, no report, no verdict, no publishing;
   AskUserQuestion «PR изменился во время прогона — что делаем?» — «Перезапустить» (`review_finish`, then `review_start`
   with `pr` and follow its answer), «Остановить» (`review_finish`, stop). An answer starting with «свежесть PR не
   проверена:» → show that line first in the report and go on as usual.
5. `review_collect` answered any other `review-kit: …` → report «Ревью агентами не состоялось — не проверено» with that
   line, never a verdict; `review_finish`, stop. Do not review the changes yourself, give no verdict and offer no publishing — unless the user asks for it in a new message.

## 2. Report

Start with the guide's «Что меняет PR» block as it was shown, then the report; the rest of the guide is not repeated. The
guide failed → no block. Colours: 🔴 blocking, 🟡 non-blocking, 🟠 `deferred`, ⚪ `belowBar`, `unconfirmed` and `ungated`.
Every finding line starts with its colour, before `<id>`. These circles are for the chat only.

`findings.json` holds `findings` (confirmed), `belowBar` (confirmed, below the bar), `unconfirmed` (refuted or dropped by
a check; `mark` says why, `evidence` has C's argument), `deferred` (confirmed repeats of a thread whose fix the author agreed to but postponed; `deferral` — the author's words), `dropped` (ids with reasons), `ungated` (findings of an agent whose answer the read gate rejected — unchecked candidates, never confirmed), `incomplete` (true when an agent or C did not pass), `notChecked` and `discussion` — the
PR's threads before this run (`threads`: `id`, `place`, `status`, `last` — whose word is last, `opener` — who opened it,
`lastAuthorReply`), `open` — ids of the open threads, `others` — open threads opened by other reviewers or bots (`id`,
`place`, `replied`, `findings` — ids of findings of any group that refer to it), `questions` — questions with no answer, `prior` — our earlier threads and what became of them (`id`, `place`, `status`,
`state`, `evidence`, `findings`). Every finding has `thread` (`T<n>` or `null`); a
follow-up to a thread also has `followUp`. In Russian, in this order; the first line after the «Что меняет PR» block, before the sections, separates old from new:
`Новых находок: <n> · повторов прежних замечаний: <n> · отложено автором: <n>` — `findings` with `thread: null`,
`findings` with a `thread`, `deferred`.
1. `<colour> Вердикт: <verdict>` (🔴 Changes requested, 🟡 Approved with comments or «Не завершено», 🟢 Approved) with one line of reason, from `findings`: Changes requested if any blocking
   finding (including a follow-up to an earlier thread), Approved with comments if only non-blocking, Approved if none.
   When `incomplete` is true the verdict is never Approved or Approved with comments: write `🟡 Вердикт: Не завершено`
   (Changes requested stays if a blocking finding exists) and name the roles that did not pass (`notChecked`), e.g.
   «угол correctness не проверен». Never offer to approve the PR on such a run.
   `deferred` never counts in the verdict and is never a reason for Changes requested. When it holds a blocking finding,
   add to the verdict line «без учёта отсрочки по <threads> — решение за вами».
   Threads never decide the verdict by themselves: an open thread — ours or another reviewer's — that the code still
   does not fix comes back from the agents as a follow-up finding, with the level the agents gave it on the kit's
   scale; another reviewer's thread blocks only through such a finding.
2. `Статус: <status>` from `context.json`.
   Then «Прошлые замечания» — `discussion.prior`, our earlier comments; left out when empty. First the totals: «исправлено
   <n> · снято ответом <n> · отложено <n> · не исправлено <n> · не проверено <n>», zeros left out. Then one line each:
   `<✅ fixed | 💬 answered | 🟠 deferred | ❌ not-fixed | ❔ unchecked> <id> · <place> — <evidence, short>[ → <findings
   ids>]`; for `unchecked` «проверить не удалось»; a `resolved` thread that is `not-fixed` adds «закрыт без правки». The
   states come from agent A and never change the verdict; only findings do.
3. «Подтверждённые» — each of `findings`: `<colour> <id> · <блокирует: <category> | не блокирует>[ · <mark>][ · <thread>] · <file>:<lines>` — the problem; its
   failure scenario or the rule it breaks; with `followUp` also «follow-up к <thread>: <followUp>».
   Then «Автор отложил» — each of `deferred` in the same form, plus «автор: <deferral>» and «риск: <followUp, else
   failureScenario>»; left out when `deferred` is empty.
   Then «Обсуждение PR» — the open threads of `discussion.open` as `<id> · <place> · последнее слово: <last>`, the author's
   answers (`lastAuthorReply`, quoted), and every `questions` entry; nothing of that → «обсуждения нет».
   Then «Замечания других ревьюеров» — each of `discussion.others`: `<id> · <place> · <автор ответил | без ответа
   автора> · <→ <findings ids> | находки нет — агенты сочли закрытым или пропустили>`; left out when `others` is empty.
4. «Подтверждено, ниже порога» — each of `belowBar` in the same form plus `<confidence>%`.
5. «Не подтверждено» — each of `unconfirmed` in the same form plus the reason: «опровергнуто: <evidence>» or the `mark`.
6. «Не прошли gate» — each of `ungated` in the form of «Подтверждённые» (`⚪ <id> · <role> · <file>:<line>` — the problem; its
   failure scenario), under the line «Агент не прошёл проверку чтения — находки не проверены, их надёжность неизвестна»;
   left out when `ungated` is empty. They never change the verdict and never go to `review_publish`.
7. «Не проверялось» — every `notChecked` entry, duplicates from `dropped` as «<id> — дубль <id>», and, when `baseFallback`
   is true, «база ревью взята от main: базовая ветка PR удалена — в diff могут попасть чужие коммиты»; when `baseNote`
   is present, `baseNote` as is. A finding dropped as a repeat of a thread sits in «Не подтверждено» with its `mark`
   («повтор T1, автор ответил: …» or «закрыто в обсуждении»).
A section with no entries is left out, except «Не проверялось».

Levels: **blocking** — only five categories: `regression` (something that worked before the PR is broken), `goal` (the
task's goal is not reached), `architecture`, `security`, `rule` (a project rule is broken); **non-blocking** — everything
else: a bug in new code that breaks nothing that worked and does not defeat the goal, an edge case, a missing test,
style, naming. Non-blocking findings go to the author as TODOs, fixed in a later PR. A finding states the problem, not
the author. A rule quote stays in the report, never in a published comment.

## 3. Next

Own PR (`isOwn`) or closed PR: the report is the result — `review_finish`, stop. A foreign open PR: use the
review-kit:pr-publish-run skill for PR <N> right after the report.

`review_finish` answers with a `worktree … удалён` line when the review ran in its own review worktree: show that line as
the last thing and call no tools after it — the tree is gone. After a background review it answers with a `worktree … уберётся после «← назад»` line instead: show it the same way, as the last thing, and call no tools after it. A `worktree … оставлен` line → show it.
