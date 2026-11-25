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

Validation (U1): `node --test test/cli-shell.test.mjs` passed; full
`npm test` run before the final commit.
