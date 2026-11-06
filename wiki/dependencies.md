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

`npm test` maps to `node --test`. This commit supplies helpers and a child-process
scenario driver, but no assertion test files. The helpers isolate temporary
working directories, clear ambient database/re-exec overrides, and provide
readiness/release barriers. Scenarios exercise SQLite access, busy transactions,
leases, synthetic successful/failing v2 migrations, and paused export/import/
delete operations; their presence is not a passing test result.

Deterministic hooks: `OPENCLAW_SHOPPING_NOW` fixes a valid ISO clock value;
`OPENCLAW_SHOPPING_ID_SEED` seeds generated IDs;
`OPENCLAW_SHOPPING_FORCE_SQLITE_REEXEC=1` forces the fallback path for tests.
