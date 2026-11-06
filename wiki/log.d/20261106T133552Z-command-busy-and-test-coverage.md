# 2026-11-06 — Command busy mapping and assertion suites

Source: `30357501178bf4575fb854ba71230d43a872c2bc` on
`local-shopping-store-cli-and-261105-856c` (one queued commit).

Updated [[architecture]] and [[commands]] for SQLite error mapping at command
transaction startup, including `busy` / exit 6. Updated [[dependencies]] with
the seven new assertion suites and their coverage. Replaced the stale absence
of assertion tests in [[gaps]], retaining unverified execution/integration and
recording the sequential writer-loop and static offline-check limits.

Inspected the commit diff and source paths using `git show` without checkout.
Searched the project and configured main wiki (`/home/asterio/Dev/hive/wiki`)
using `rg`; no main-wiki shopping implementation evidence was found. Validation
was source/documentation inspection and diff/link checks; application tests were
not run. Coverage remains within existing pages, so the index is unchanged.
No QMD invocation or compiled log edit.
