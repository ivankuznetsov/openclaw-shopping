# 2026-11-07 — Transactional partial budget and purchase merges

Source: `1569d429e3c8c35dfa527fff5892c0154449ce8a` on
`local-shopping-store-cli-and-261105-856c` (one queued commit).

Updated [[architecture]] and [[commands]] for re-reading budget/purchase fields
inside the write transaction, preserving intervening commits, and the scoped
missing-item errors. Updated [[dependencies]] with the deterministic
same-connection partial-merge regression and its limits. Reconciled [[gaps]]
for provenance and unexecuted validation. Corrected stale null-budget and
repeat-purchase-date claims against the source snapshot; those behaviors
predate this diff. No schema, dependency or coverage category changed, so
[[index]] remains unchanged.

Inspected the commit diff and all three changed paths with `git show`.
Searched project wiki and configured main wiki
`/home/asterio/Dev/hive/wiki` with `rg`; the targeted main-wiki search found
no shopping implementation evidence. Validation was source inspection and
wiki whitespace/local-link checks; application tests were not run.
Only wiki files changed; no QMD invocation or compiled log edit.
