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

## Skill documentation checks

Commit `eff8af8de775fa74735653946710b21e8cae07a8` adds
`test/examples.test.mjs` with three tests: a small argument tokenizer,
documented invocations, and command/error-name coverage in `references/cli.md`.
The collector scans `SKILL.md` and the three `references/*.md` documents for
lines starting with `wants ` inside exact `sh` fences. It rejects `<`
placeholders, recognizes trailing `# exits: N` annotations (otherwise exit 0),
and passes tokenized arguments directly to the CLI helper, not through a shell.
Each document gets an isolated temporary directory/store; its commands run in
order. Checks require the expected exit, JSON with boolean `ok`, empty stderr,
and at least 15 collected invocations overall. The worked-example import also
checks that the second store exists and has the same item count (at least five).
Command/error coverage is a text-presence check, not semantic validation of all
reference prose. Inline commands, tables and conversational smoke steps are not
executed by this collector.

The same commit makes `test/support/sqlite-child.mjs` exit successfully when no
scenario argument is supplied, before its dynamic SQLite import. This handles
incidental collection by bare `node --test`; explicit scenarios remain intact.
No dependency or engine change accompanies the commit. These tests were inspected,
not executed by this refresh.

## Reported execution and installation status

The documentation-only commit `26042c18f4914bc9ec6e0fba98332a64fd2c5d87`
reports in `wiki/log.d/20261106T134440Z-local-shopping-store-cli.md`:
63/63 tests passing with no skips on Linux / Node v26.2.0, without an install
step; flag-free SQLite probing and child execution; forced re-exec/failure
coverage; an offline-test pass under `unshare -rn`; and a manual happy-path run.
These are committed author reports, not test executions reproduced by this
refresh. Real Node 22.5–22.12, macOS, the full suite under network isolation and
live OpenClaw smoke remain unverified.

The same commit reports npm/ClawHub publication pending. Skill installer metadata
is declarative and does not establish package availability. Use the documented
checkout invocation `node bin/wants.mjs ...` in the meantime; neither CLI nor
stdlib tests require dependency installation. Current commands require no Todero,
Hive, Shopify Shop or network-service integration. Future product reuse of Shop
in the README is outside this local foundation.

## Concurrent writer test update

At `c32ec87d0615c473b7cab22a3f1f23ab35148076`, the transfer writer test
launches 12 CLI child processes before awaiting `Promise.all`, each with a
distinct deterministic ID seed. This replaces the sequential synchronous loop.
It asserts every exit is success or busy (0/6), stored item count equals successful
writers, and `PRAGMA quick_check` returns `ok`. The test permits busy outcomes
and does not guarantee simultaneous lock contention. This refresh did not run
it. The commit adds no dedicated regression cases for its new malformed-import
checks or backup-enumeration error path. Only built-in `node:child_process` is
added to the test imports; package dependencies are unchanged.

## Partial-merge regression

Commit `1569d429e3c8c35dfa527fff5892c0154449ce8a` adds a
`lists-items.test.mjs` regression backed by the `partial-merge-race` scenario
in `test/support/sqlite-child.mjs`. A proxy intercepts the first
`BEGIN IMMEDIATE` and performs an autocommitted update on the same SQLite
connection just before beginning the transaction. It deterministically simulates
a commit between reference resolution and write-lock acquisition; it does not
launch a competing writer or test lock contention.

The assertions require a kind-only budget edit to retain the injected
`20.00 GBP` amount with `firm_max`, and a location-only repeat purchase to
retain injected `20.00 EUR` with the new location `shop-b`. The new test
does not assert purchase date behavior or deletion between reads. No package,
runtime dependency or schema change accompanies this commit. The regression
was inspected, not executed by this refresh.

## Candidate-row import regression

Commit `dcbc8648c1b63140fdb47263c72a2fc7931bb51e` extends the existing transfer
validation test with `candidate_offers: [null]` and
`candidate_offers: ["not-an-object"]`. Each case imports into a separately
initialized empty store and asserts exit 2, `invalid_input`, and unchanged
reported counts of one list, zero items and zero active items. These count
assertions do not check every reserved table or byte-for-byte database identity.
The cases were inspected, not executed here. No package or runtime dependency
changes accompany this fix.
