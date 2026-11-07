# Architecture

## Evidence and scope

This page describes source commit `6c0e4b0b521a3308a77f9fb4909352aa82f6b706`
with transaction-start handling updated by
`30357501178bf4575fb854ba71230d43a872c2bc`, both on
`local-shopping-store-cli-and-261105-856c`, inspected with `git show`.
The refresh worktree is based on the default branch; this coverage does not
assert that the source branch has merged. CLI argument extraction and path
selection incorporate `e2f9225ab8aeaba1726844a24aeb262f9f861ccc` on the same branch.

The implementation is a local Node.js CLI, `wants`, backed by SQLite. It manages
lists, item lifecycle, and portable exports. Purchase records describe purchases
made elsewhere. Research, checkout, monitoring, and Todero sync remain outside
the implemented CLI; related tables are reserved. Commit
`eff8af8de775fa74735653946710b21e8cae07a8` adds a declarative OpenClaw skill
and reference documents over that CLI, not new store operations. See [[skill]]
for the agent workflow and its unverified live-integration boundary.

Commit `26042c18f4914bc9ec6e0fba98332a64fd2c5d87` adds README status and
branch-authored architecture/decision/dependency notes; it changes no runtime
code. The README now separates the implemented local foundation from future
research, price watches, checkout and Todero integration, and documents
`node bin/wants.mjs ...` as the checkout invocation.

## Modules and flow

| Module | Responsibility |
|---|---|
| `bin/wants.mjs` | Calls async `main()` and assigns its exit code. |
| `src/cli.mjs` | Command catalogue, flags, JSON envelopes, dispatch, store lifetime. |
| `src/commands.mjs` | List/item operations, views, immediate write transactions. |
| `src/resolve.mjs` | List and item references, search, deterministic item ordering. |
| `src/paths.mjs` | Database selection and canonical filesystem identity. |
| `src/sqlite.mjs` | Lazy built-in SQLite import and guarded re-execution. |
| `src/lifecycle-lock.mjs` | Shared store leases and exclusive deletion lease. |
| `src/store.mjs` | Opening, integrity/version gates, migrations, backups, default list. |
| `src/schema.mjs` | Schema version 1, DDL and reserved-table list. |
| `src/transfer.mjs` | Snapshot export, empty-store import, confirmed deletion. |
| `src/ids.mjs`, `src/validate.mjs`, `src/errors.mjs` | ULIDs, validation, error/exit contract. |

The CLI extracts global `--db` using command flag arity, preserving tokens used
as values (see [[commands]]), and validates command syntax before opening a
store. Empty global overrides and extra `--version` arguments are usage errors. `help` and `--version` need neither SQLite nor a database; confirmed
`delete-all` uses the filesystem lifecycle lock without opening SQLite.
Other commands probe SQLite, canonicalize the path, take a shared lease, open
the store, dispatch, close the database, then release the lease in `finally`.
Even read commands can initialize a missing store and default list.

## Paths and concurrency

Database precedence is explicit `--db`, then a defined `OPENCLAW_SHOPPING_DB`,
then `${XDG_DATA_HOME:-$HOME/.local/share}/openclaw-shopping/shopping.sqlite3`.
An empty explicit override is `invalid_input`, not permission to fall through
to a lower-precedence path. The resolver treats a null/undefined flag as absent;
a valid flag bypasses environment-override validation. Help/version bypass path
resolution, but still undergo global-flag extraction.
Relative overrides resolve against the working directory. Canonicalization
resolves parent and leaf symlinks (including dangling targets), creates needed
parents for store operations, and rejects loops and non-regular existing files.

Leases live at `<canonical-db>.lifecycle`: a `gate` directory serializes lease
bookkeeping, `shared/<token>` tracks users, and `exclusive` tracks deletion.
Payloads record PID, hostname, token and creation time. Same-host leases whose
PID returns `ESRCH` can be reclaimed; unreadable or foreign-host leases remain
live. Default acquisition timeout is 2 seconds with 25 ms polling. This is a
cooperating-process protocol; arbitrary SQLite clients do not acquire it.

Store opening enables foreign keys and a 2-second SQLite busy timeout, rejects
newer schema versions before persistent pragmas, and runs `quick_check` on
existing nonempty files. Accepted stores use WAL and `synchronous=NORMAL`.
Migration/default-list setup uses `BEGIN IMMEDIATE` and re-reads the version
under that lock. A version-zero database with existing user tables is rejected.
Upgrades from a positive older version first use `VACUUM INTO` to create
`<db>.backup-v<old>-<timestamp>-<ULID>`; failed migration transactions roll back.
Only the migration to v1 is shipped here.

List/item command transactions also map failures from `BEGIN IMMEDIATE` through
`mapSqliteError(e, "store")` before running the transaction body. Lock contention
therefore produces the structured `busy` error (exit 6); unmapped errors are
rethrown. Existing body/commit rollback and error mapping remain in place.

At `1569d429e3c8c35dfa527fff5892c0154449ce8a`, partial budget edits and purchase
updates re-read the item by resolved ID after acquiring `BEGIN IMMEDIATE`.
Budget merging/validation runs against that current row; purchase input
validation runs before the transaction, but omitted price/currency/location
are taken from the current row inside it. This prevents these preserved fields
from restoring values read before an intervening commit. Both re-read paths
raise `not_found` with empty candidates if the item has disappeared.
The budget re-read applies when setting budget flags, not to `--clear-budget`
or unrelated edits. This is not a general change to all command read timing.

At `dcbc8648c1b63140fdb47263c72a2fc7931bb51e`, import checks candidate-offer row
shapes before collecting IDs for decision-reference validation. Null, array or
primitive rows produce `invalid_input` (exit 2) before import writes; see
[[transfer]]. The source architecture/log also describe the partial-merge fix
above, whose implementation was already covered at `1569d429e3c8c35dfa527fff5892c0154449ce8a`.

See [[commands]], [[data-model]], [[transfer]], and [[dependencies]].
