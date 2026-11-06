# Dependencies

Evidence: `package.json`, `src/sqlite.mjs`, `src/ids.mjs`,
`test/helpers.mjs`, and `test/support/sqlite-child.mjs` at commit
`6c0e4b0b521a3308a77f9fb4909352aa82f6b706`.

- Package: `openclaw-shopping`, declared version `0.1.0`, ES modules.
- Runtime: Node.js `>=22.5`, using built-in `node:sqlite` / `DatabaseSync`.
- Executable mapping: `wants` → `bin/wants.mjs`.
- No npm runtime or development dependencies are declared. Filesystem, crypto,
  paths, OS information and child processes use Node built-ins.
- No external service or account is required by the implemented commands.

SQLite loading is lazy. If the import fails, the CLI re-executes once using
`process.execPath --experimental-sqlite`, inherits stdio, and sets
`OPENCLAW_SHOPPING_SQLITE_REEXEC=1` to prevent recursion. It propagates the child
status and reports spawn/signal failures as internal errors. The warning filter
suppresses SQLite ExperimentalWarning messages only.

`npm test` maps to `node --test`. Commit `30357501178bf4575fb854ba71230d43a872c2bc`
adds seven assertion suites using the built-in test runner; no package dependency
change accompanies them:

| Suite under `test/` | Assertions covered |
|---|---|
| `cli-shell.test.mjs` | Help/version, invalid syntax, JSON output, SQLite probe/re-exec success and failure, ULID shape/determinism/uniqueness. |
| `lists-items.test.mjs` | Persistent capture, field round-trips, list naming/default rename, edits/clears, invalid inputs, budgets and filtering/order. |
| `lifecycle.test.mjs` | Move, archive/reopen, purchase details, removal, shortlist preservation and list deletion policies. |
| `resolve.test.mjs` | Ambiguity without mutation, exact-title precedence, combined substring tier, unknown ULIDs, filtered/literal search and duplicate warnings. |
| `store.test.mjs` | Path precedence/canonicalization, migration backup/rollback, version/corruption gates, WAL, simultaneous first open, held-write busy response and lease recovery. |
| `transfer.test.mjs` | File/stdin round-trips, import refusals and rollback, reserved rows, snapshot/emptiness races, deletion coordination/recovery and fresh HOME. |
| `offline.test.mjs` | Static source checks for selected network APIs and third-party imports, plus isolation of SQLite loading. |

Helpers isolate temporary working directories, clear ambient database/re-exec
overrides, and provide readiness/release barriers. Child scenarios coordinate
held write locks and paused export/import/delete operations. Synthetic v2
migration tests exercise the runner, not a shipped v2 schema. The offline suite
is a source-text guard, not runtime network isolation. These suites were inspected
but not executed during this documentation refresh; see [[gaps]].

Deterministic hooks: `OPENCLAW_SHOPPING_NOW` fixes a valid ISO clock value;
`OPENCLAW_SHOPPING_ID_SEED` seeds generated IDs;
`OPENCLAW_SHOPPING_FORCE_SQLITE_REEXEC=1` forces the fallback path for tests.
