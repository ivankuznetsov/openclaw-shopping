# Wiki Changelog

Append-only log of all wiki operations.

<!-- BEGIN GENERATED WIKI LOG FRAGMENTS -->
# 2026-11-07 — Candidate-offer import row validation

Source: `dcbc8648c1b63140fdb47263c72a2fc7931bb51e` on
`local-shopping-store-cli-and-261105-856c` (one queued commit).

Updated [[transfer]] and [[architecture]] for row-shape checks before collecting
candidate IDs, with malformed rows returning `invalid_input` / exit 2. Updated
[[dependencies]] for the null/string regression assertions and [[gaps]] to
supersede the stale null-row warning while retaining unverified execution and
branch-integration boundaries. The source architecture/log's partial-merge
claims are already covered at `1569d429e3c8c35dfa527fff5892c0154449ce8a`;
this diff changes no command implementation, schema or package dependencies.
Existing page coverage is sufficient, so the index is unchanged.

Inspected the full commit diff and all four changed paths with `git show`, plus
the source error-code mapping. Searched the project wiki and configured main
wiki `/home/asterio/Dev/hive/wiki` with `rg`; the targeted main-wiki search found
no shopping implementation evidence. Validation: source inspection, whitespace
and local wiki-link checks only. Application tests were not run. Only wiki files
changed; no QMD invocation or compiled log edit.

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

# 2026-11-07 — Import validation and documentation corrections

Sources: `7b264667654190d21b6043139ca5125108f43454` and
`c32ec87d0615c473b7cab22a3f1f23ab35148076` on
`local-shopping-store-cli-and-261105-856c` (coalesced batch).

Updated [[transfer]] for required version 1 fields, row/field validation,
reserved-column allowlists, active-item purchase refusal, insertion error mapping,
and backup-enumeration failures stopping deletion. Updated [[dependencies]] for
12 asynchronously launched writer processes and the test's actual assertions.
Updated [[skill]] and [[commands]] for the corrected Node floor, Unicode
lowercasing and documented text limits. Reconciled [[gaps]], retaining runtime
uncertainty and recording residual import-validation limits. No coverage category,
schema or package dependency changed, so the index remains unchanged.

Inspected both diffs and all changed paths with `git show`, plus validators and
resolver source. The source review-log fragment contains broader claims; those
were not treated as proof of unrelated implementation changes. Searched the
project wiki and configured main wiki `/home/asterio/Dev/hive/wiki` with `rg`;
the targeted main-wiki search found no shopping implementation evidence.
Validation: source inspection, wiki whitespace and local-link checks only;
application tests and live OpenClaw checks were not run. Only wiki files changed;
no QMD invocation or compiled log edit.

# 2026-11-07 — CLI database override and argument validation

Source: `e2f9225ab8aeaba1726844a24aeb262f9f861ccc` on
`local-shopping-store-cli-and-261105-856c` (one queued commit).

Updated [[commands]] and [[architecture]] for arity-aware global `--db`
extraction, empty override rejection and precedence, the no-store help/version
boundary, extra `--version` argument rejection, and removal of `--shortlisted`
from edit (add/list retain it). Updated [[gaps]] with source provenance and the
unverified runtime boundary. No schema or dependency changes; existing coverage
is sufficient, so the index is unchanged.

Inspected the full diff and both changed files using `git show`, plus the
source error-code mapping. Searched the project wiki and configured main wiki
`/home/asterio/Dev/hive/wiki` with `rg`; the targeted main-wiki search found no
shopping implementation evidence. Validation was source inspection and wiki
whitespace/link checks; no application tests were run. Only wiki files changed;
no QMD invocation or compiled log edit.

# 2026-11-06 — Foundation documentation and reported validation

Source: `26042c18f4914bc9ec6e0fba98332a64fd2c5d87` on
`local-shopping-store-cli-and-261105-856c` (one queued commit).

Reconciled README status and branch-authored wiki notes into [[architecture]],
[[decisions]] and [[dependencies]]. Recorded the author's 63/63 Linux / Node
v26.2.0 test report separately from this refresh's source-only checks. Expanded
[[gaps]] for Node-floor, platform, filesystem, network-isolation and publication
limits, and for source-documentation discrepancies in text matching and currency
precision. Existing API/schema coverage and index remain unchanged.

Read the full diff and all six changed paths with `git show`, plus the queued
commit's resolver and validators to check conflicting claims. Searched this wiki
and configured main wiki `/home/asterio/Dev/hive/wiki` with `rg`; the targeted
main-wiki search found no shopping implementation evidence. Checked wiki diff
whitespace and local links. No application tests, publication or live OpenClaw
checks were run. Only wiki files changed; no QMD invocation or compiled log edit.

# 2026-11-06 — OpenClaw skill documents and example checks

Source: `eff8af8de775fa74735653946710b21e8cae07a8` on
`local-shopping-store-cli-and-261105-856c` (one queued commit).

Added [[skill]] for declarative installation metadata, agent workflows and the
manual smoke procedure; updated [[index]] for the new coverage. Updated
[[architecture]], [[commands]] and [[dependencies]] for the documentation layer,
worked examples, example-test boundaries and no-scenario child-helper exit.
Updated [[gaps]] with provenance, unverified execution/live integration and the
Node-floor documentation mismatch. No API, schema or dependency change inferred.

Inspected the diff and all six changed paths with `git show`. Searched this wiki
and configured main wiki `/home/asterio/Dev/hive/wiki` with `rg`; the targeted
shopping search found no main-wiki implementation evidence. Validation was source
inspection and wiki diff/link checks; application tests and OpenClaw smoke were
not run. Only wiki files changed; no QMD invocation or compiled log edit.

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
