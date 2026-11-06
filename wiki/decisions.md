# Decisions

## 2026-11-06: local SQLite and JSON CLI foundation

Observed implementation decisions in commit
`6c0e4b0b521a3308a77f9fb4909352aa82f6b706` (not a separate authored ADR):

- Node built-in SQLite keeps the package free of third-party runtime dependencies.
- Structured JSON output and stable error/exit codes make `wants` callable by agents.
- Canonical-path lifecycle leases coordinate ordinary opens with filesystem deletion;
  SQLite transactions separately coordinate writes and migrations.
- Import restores only an empty store, preserving source entity IDs and avoiding
  an implicit conflict/merge policy.
- Schema v1 reserves research/watch/order/Todero records without implementing
  those integrations. A manual purchase record is the implemented purchase path.

See [[architecture]], [[commands]], [[data-model]], and [[transfer]] for the
implemented contracts; [[gaps]] records limits of this evidence.

## 2026-11-06: documented rationale and operational boundaries

Commit `26042c18f4914bc9ec6e0fba98332a64fd2c5d87` explicitly records these
choices for the existing implementation, without changing code:

- Name the binary `wants` while retaining package name `openclaw-shopping`,
  matching capture-oriented language and distinguishing it from Shopify `shop`.
- Resolve symlinks to one store identity for opens, backups, sidecars, locks and
  deletion. Deletion targets the store, leaving the symlink itself in place.
- Use filesystem leases independently of SQLite so deletion can recover corrupt
  or newer-schema stores. Treat foreign/unreadable leases as live; PID reuse can
  cause `busy`. Protection depends on cooperating clients and filesystem semantics.
- Apply WAL only after acceptance; decide migration version and import emptiness
  inside write transactions, and export from one read snapshot.
- Keep money as two-decimal text plus currency, without price arithmetic in v1.
- Always create on `item add`, warning about possible duplicates instead of merging.
  Reopening into active clears purchase fields, including after archival.
- Reassign items to the default list on `list delete --archive-items`, archiving
  active items and preserving purchased status. The documented rejected alternative
  is a tombstone list that retains deleted names.

These are design choices, not broader guarantees of arbitrary import validity,
platform support or live installation; see [[gaps]].
