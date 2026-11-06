# Wiki Changelog

Append-only log of all wiki operations.

<!-- BEGIN GENERATED WIKI LOG FRAGMENTS -->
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

# 2026-11-06 — Local shopping store and wants CLI

Source: `6c0e4b0b521a3308a77f9fb4909352aa82f6b706` on
`local-shopping-store-cli-and-261105-856c` (one queued commit).

Replaced architecture/dependency placeholders, recorded observed decisions,
and added command, data-model and transfer coverage. Updated the index for
these new pages. Documented canonical paths, lifecycle leases, SQLite version
and integrity gates, JSON errors, list/item lifecycle, reserved entities,
snapshot export, empty-store import and confirmed deletion.

Read source with `git show` without checkout. Searched the configured main wiki
at `/home/asterio/Dev/hive/wiki` using `rg`; its SQLite/control-plane material
was not treated as evidence for this project's runtime. Recorded branch,
test, integration, migration and input-validation limits in [[gaps]].
Validation was documentation/source inspection and wiki diff/link checks;
application tests were not run. No QMD invocation or compiled log edit.
<!-- END GENERATED WIKI LOG FRAGMENTS -->
