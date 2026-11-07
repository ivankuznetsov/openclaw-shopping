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
