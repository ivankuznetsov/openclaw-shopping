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
