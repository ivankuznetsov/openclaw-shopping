# Decisions

- 2026-11-06 — Runtime: Node >=22.5, stdlib only, built-in SQLite via
  dynamic load + capability probe + one-shot `--experimental-sqlite`
  self re-exec on 22.5–22.12 (flag-gated there, unflagged >=22.13).
  Consequence: zero dependencies, bare `wants` works across the
  floor; terminal sqlite-unavailable errors state the >=22.5
  requirement. Test-side SQLite only via a spawned child in its
  probe-selected mode, so bare `node --test` never imports the
  flag-gated module.
- 2026-11-06 — CLI binary named `wants` (package stays
  `openclaw-shopping`): short, matches product language, cannot be
  confused with Shopify's `shop`, implies no checkout behaviour.
- 2026-11-06 — One canonical symlink-resolved store identity
  (realpath parent + final component / dangling-link chain) used for
  open, backup names, sidecars, lifecycle lock and delete-all.
  Consequence: invoking via a link operates on and deletes the
  target store; the link itself is never removed.
- 2026-11-06 — Per-store shared/exclusive lifecycle exclusion, fs
  only (no SQLite, no flock): delete-all is exclusive, dead-owner
  leases reaped by pid liveness, foreign/unreadable leases count as
  live (fail closed to bounded `busy`). Consequence: a concurrent
  session's acknowledged writes can never vanish into an unlinked
  file; PID reuse degrades to `busy`, never unsafe deletion.
- 2026-11-06 — WAL applied only after the version/acceptance
  decision. Consequence: newer-schema and corrupt stores are
  rejected byte-unchanged; accepted rollback-mode stores convert to
  WAL exactly once.
- 2026-11-06 — Export is one read-snapshot transaction; import
  emptiness is decided under `BEGIN IMMEDIATE` in the same
  transaction as the replacement; input-caused constraint failures
  are `invalid_input`, never `internal`. Consequence: exports are
  always restorable single states; imports never silently merge.
- 2026-11-06 — Money stored as canonical 2dp decimal text plus a
  3-letter currency; no floats, no arithmetic in v1.
- 2026-11-06 — Duplicate policy: `item add` always creates, never
  merges; warns (`possible_duplicate`) on same link or same
  list+title+model versus an active item.
- 2026-11-06 — Reopen always clears purchase fields: every
  transition into `active` nulls `purchase_*` (DB CHECK backstop),
  including purchase -> archive -> reopen.
- 2026-11-06 — Delete-all never opens the DB (paths + lifecycle lock
  only), making it the recovery path for corrupt/newer-schema
  stores. The `--confirm-delete-all` check precedes all filesystem
  access.
- 2026-11-06 — `list delete --archive-items`: actives become
  archived, purchased stay purchased, all items are reassigned to
  the default list before deletion. Rejected alternative: tombstone
  list (leaks deleted names forever).
- 2026-11-06 — Import into an empty store only; IDs preserved (no
  remapping), so a self-colliding export file is invalid input.
