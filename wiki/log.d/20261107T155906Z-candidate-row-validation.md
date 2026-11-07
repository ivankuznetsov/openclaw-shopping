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
