# Architecture

Single-skill Node repository. An OpenClaw agent reads `SKILL.md`
(workflow/rules) and `references/` (CLI reference, runnable examples,
manual smoke), and drives the deterministic JSON-only `wants` CLI,
which is the only writer of a local versioned SQLite store.

Data flow: user -> OpenClaw agent -> `wants` (`bin/wants.mjs` ->
`src/cli.mjs` dispatch) -> per-store lifecycle lease
(`src/lifecycle-lock.mjs`) -> `src/store.mjs`/`src/schema.mjs` (open,
migrate, backup) -> `src/commands.mjs` / `src/transfer.mjs` -> SQLite
file at the canonical path. One JSON object on stdout per invocation.

Key modules:

- `src/sqlite.mjs` — sole dynamic loader of the built-in SQLite
  module: warning filter, capability probe, one-shot flagged re-exec
  for Node 22.5–22.12.
- `src/paths.mjs` — DB path resolution (`--db` > `OPENCLAW_SHOPPING_DB`
  > XDG > `~/.local/share`) and canonical symlink-resolved store
  identity used by open/backup/sidecars/lock/delete.
- `src/lifecycle-lock.mjs` — fs-only shared/exclusive per-store lease
  (atomic `gate/` mkdir mutex, pid-liveness crash reaping). Every
  store command holds a shared lease before open through after
  close; confirmed delete-all holds the exclusive lease. Independent
  of SQLite, so it also guards corrupt/newer-schema stores.
- `src/store.mjs` — open sequence: acceptance gate (version +
  quick_check, read-only) before any WAL application; `VACUUM INTO`
  backup before migration; `BEGIN IMMEDIATE` with version re-decided
  in-lock; default list ensured in the same transaction; WAL applied
  only after acceptance/commit.
- `src/schema.mjs` — ordered migrations; v1 DDL for lists, items,
  item_requirements, plus reserved tables; v2 migration (preflight
  abort for unrestorable legacy rows) gives candidate_offers
  structured points/evidence/observations and decisions offer/product
  scope, plus `items.chosen_candidate_id`; v3 (additive only) extends
  watches with model/variant snapshots and scheduling fields and adds
  watch_check_runs, watch_observations, watch_notifications,
  watch_notification_offers. Reserved tables are now
  order_references, todero_mappings.
- `src/resolve.mjs` — item reference resolution: ULID, exact title,
  one combined substring tier; `ambiguous` changes nothing.
- `src/validate.mjs` — single validation point (enums, money as
  2dp decimal text + currency, dates, quantity), shared by
  add/edit/purchase/import.
- `src/money.mjs` — integer minor-unit money arithmetic over
  canonical 2dp text (no floats, no conversion).
- `src/commands.mjs` — list/item/candidate/decision commands and the
  snapshot-coherent compare/resume reads (shared evaluator:
  effective rejection, budget, compliance, staleness); writes run under
  `BEGIN IMMEDIATE`, and partial edits that preserve unspecified
  fields (budget, purchase) re-read and merge the current row inside
  that transaction so concurrent commits are not overwritten. Item
  purchase/archive (and list delete with archive-items) stop active/
  paused watches in the same transaction.
- `src/watches.mjs` — price watches: lifecycle, due/expiry sweep,
  `record-check` document validation and the pure offer matcher,
  alert dedup/re-arm against delivered-only baselines (scoped by
  `alert_generation`), pending-alert reconciliation, failing-streak
  and expiry notices, and the two-phase delivery handoff
  (pending -> confirm/fail) to OpenClaw messaging. The CLI stays
  network-free; the agent performs checks per `SKILL.md`. Watch
  creation revalidates the item inside its insert transaction;
  title resolution for management/record-check commands judges
  ambiguity on active/paused watches and falls back to terminal
  rows only when none is eligible (so stopped/expired by title is
  `watch_not_active`); alert offers are deduplicated by identity
  and carried offers keep their original per-offer
  source/`checked_at` attribution (carried-only alerts reuse the
  original payload's source lists). Check-document `source` names
  must copy the watch's `sources.include` strings verbatim.
- `src/transfer.mjs` — export as one read-snapshot transaction;
  import into an empty store with emptiness decided under
  `BEGIN IMMEDIATE` and row shapes validated before any id is
  dereferenced (imported watch timestamps are canonicalized to Z,
  since due/expiry compare them as strings); delete-all that never
  opens the DB.
- `src/ids.mjs` — ULIDs with injectable clock/random for tests.

Tests (`node --test`, stdlib only) spawn the real CLI. Test-side
SQLite access goes only through the spawned
`test/support/sqlite-child.mjs` (probe-selected flag), never the test
runner process. `test/examples.test.mjs` executes every documented
`wants` invocation verbatim; `test/offline.test.mjs` forbids network
and third-party imports.
