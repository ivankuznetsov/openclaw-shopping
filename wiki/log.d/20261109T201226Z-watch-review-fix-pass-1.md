# Price-watches review fix pass 1

Fixed 8 review findings: watch creation revalidates its item inside
the insert transaction; title resolution for edit/pause/resume/stop
and `record-check` judges ambiguity on active/paused watches with a
terminal-only fallback (stopped/expired by title is
`watch_not_active`, `watch show` still sees all statuses); alert
offers are deduplicated by identity; carried offers keep original
per-offer source/checked-at attribution and carried-only alerts
reuse the original payload's source lists; imported watch
timestamps are canonicalized to Z; the verbatim check-document
source-name copy rule is pinned in `SKILL.md`,
`references/check-format.md`, and the runnable examples.
Regression tests cover each fix, including a `watch-add-race`
sqlite-child scenario.
