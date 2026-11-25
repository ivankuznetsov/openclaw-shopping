# CLI registry dispatch and shared resolver lookup

`src/cli.mjs`: the `COMMANDS` registry now owns dispatch. Each of the 57
entries carries `handler` and `mode` (`no-store` for `help`/`--version`,
`delete-all` for `delete-all`, `store` for the other 54); the parallel
handler map is deleted, the name→spec map is built once at module level,
and `main()` dispatches on `mode` (raw rest args for `no-store`, usage
parsing then confirmation for `delete-all`, probe→lease→open→handler for
`store`, fail-closed on unknown mode). A hoisted `versionCommand` owns
the `--version` arity check. No observable CLI behavior changes: same
stdout JSON, empty stderr, exit codes, and filesystem side effects.

`src/resolve.mjs`: `resolveListRef`, `resolveItemRef`, and
`resolveCandidateRef` now share one private, unexported by-ID lookup
(uppercase first, then original case only if different) with fixed
string-literal SQL per entity. Caller empty-ref handling, errors,
`details`, and text fallbacks are unchanged; purchase attempt
resolution and watch resolution are untouched.

Validation: `node --test test/cli-shell.test.mjs` and
`node --test test/resolve.test.mjs` passed; full `npm test` run before
the final commit.
