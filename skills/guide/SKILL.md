---
name: guide
description: Use when someone needs a short guide to what a pull request or a commit changes — to understand what they are reviewing (/guide 140, /guide 3edsf3a, «что в этом PR», «что сделано в коммите abc123»). Called by pr-review-run while its agents run; people, agents and other skills may call it too.
argument-hint: "<номер PR | id коммита>"
---

# guide

Target: `$ARGUMENTS` (or the target the caller named) — a PR number (`140`, `#140`) or a commit id or ref. No target →
ask in text «Какой PR или коммит?» and end the turn.

This is a guide, not a review: no verdict, no levels, no publishing, no tree switching, and no files written except the
`hotspots` file of step 4.

1. `guide_prepare` with `target`. An answer starting with `review-kit:` → show it and stop.
2. The answer is `guide: <path>`, the heading line and, inside a review run of that PR, `hotspots: <path>`. Read the whole file with Read (in parts when it is long): the
   heading and URL, `MESSAGE` (PR description or commit message), `COMMITS`, `STAT`, `NOTES`, `DISCUSSION` (a PR's
   threads and comments so far), `PROJECT MEMO` (when the project has one — how the project works at `main`) and `DIFF`.
3. Write the guide in Russian, right in the chat, short enough to fit one screen:
   - **Heading** — the heading line, then the URL when there is one.
   - «Сообщение» — the PR description or the commit message quoted as is (`>`); empty → «описания нет». For a PR also
     the commits, `<hash> <subject>`, at most 15 (more → «и ещё N»).
   - «Что меняет PR» («Что меняет коммит» for a commit) — at most 7 lines by meaning, not file by file, the most
     important first: `<mark> <app or module> — <what it does now>; раньше <what it did before> · <key files in
     backticks>`. Leave «раньше» out for something new. Name the app or module as `PROJECT MEMO` does. Marks:
     🟥 changes behaviour that already works, a contract, data or security; 🟨 new behaviour or a local change of logic;
     🟦 behaviour stays the same (tests, docs, refactoring). Say what changes for the app, not which lines moved.
     Something in the diff the message does not mention, or promised in the message but missing in the diff, is a line of
     its own. For a PR with `PROJECT MEMO` the last line is «Памятка: изменятся <its sections>» or «Памятка: без
     изменений» — what merging would change; never edit the memo here.
   - «Узкие места» — at most 5 bullets `<mark> <file>:<line> — what to look at and why`, the same marks: tricky logic, error and edge cases,
     concurrency, data and migrations, security, changed public contracts, changed behaviour without tests. Nothing
     stands out → «не видно». These are pointers for the reader, not findings.
   - «Обсуждение» (a PR only) — open threads as `T<n> · <path>:<line> — <the point in a few words>`, the author's answers
     and questions with no answer, at most 5 bullets; `DISCUSSION` says «обсуждения нет» → «обсуждения нет».
   - «Размер» — one line from `STAT`: files, `+added −removed`. Every `NOTES` entry follows; a file whose diff was not
     attached is named as not covered by the guide.
4. The answer had `hotspots: <path>` → write that file with Write: `{"items": [{"file": "<path from the repository
   root>", "line": <line in the PR's version of the file>, "text": "<the bullet's what and why, in Russian, without the mark>"}]}`, one
   item per «Узкие места» bullet (none → `{"items": []}`). A publishing extension may show them next to the findings.
5. Called from another skill or by an agent → the guide is your whole output for this step; return to the caller.
