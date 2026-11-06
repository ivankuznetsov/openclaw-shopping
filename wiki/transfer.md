# Export, import and deletion

Evidence: `src/transfer.mjs` and `src/cli.mjs` at
`6c0e4b0b521a3308a77f9fb4909352aa82f6b706`.

`wants export` returns a document inside the normal success envelope. The document
has `format: "openclaw-shopping-export"`, `format_version: 1`, `schema_version`,
`exported_at`, and `data` containing lists, items and all five reserved tables.
Requirements are embedded in items. A read transaction holds a single snapshot;
arrays sort by creation time then ID. `export --out <path>` writes the raw,
pretty-printed document with exclusive creation (`wx`), refuses overwrite with
`output_exists`, and returns the output path and counts.

`wants import <path>` or `wants import -` accepts either the raw document or the
CLI success envelope. It validates before and after the export-migration hook
(currently an empty step list). Format/schema versions greater than 1 are
rejected. This is not a strict requirement that supplied versions equal 1.

Import requires exactly one default placeholder list and no items or reserved
rows. It captures the placeholder identity, takes `BEGIN IMMEDIATE`, then
rechecks counts, default flag, ID and `updated_at` to detect concurrent changes.
It inserts within that transaction, runs `foreign_key_check`, and rolls back on
failure. Supplied list/item IDs and timestamps are retained; requirement IDs
are generated anew. Explicitly active imported items discard purchase details.
Reserved rows round-trip through their table columns.

If the document has no lists, import retains the existing default and emits
`kept_default_list`. If lists exist but none is default, the first is promoted
and `promoted_default_list` is emitted. More than one default is invalid.
Returned counts describe imported arrays, so zero imported lists can coexist
with the retained default. This is an empty-store restore, not a merge operation.

`wants delete-all --confirm-delete-all` requires confirmation before path or
store work. It resolves the canonical path, acquires an exclusive lifecycle
lease, and removes the database, `-wal`, `-shm`, `-journal`, and sibling names
starting with `<db-basename>.backup-v`. It tolerates missing files, returns
`db_path`, `existed`, and `removed`, and reports already removed paths if a later
unlink fails. External exports are not deleted. It does not require SQLite or
a valid schema; deletion coordination depends on callers using lifecycle leases.
