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
