# Export, import and deletion

Evidence: `src/transfer.mjs` and `src/cli.mjs` at
`6c0e4b0b521a3308a77f9fb4909352aa82f6b706`, with import validation and
backup enumeration updated by `c32ec87d0615c473b7cab22a3f1f23ab35148076`
and candidate-row shape validation by `dcbc8648c1b63140fdb47263c72a2fc7931bb51e`.

`wants export` returns a document inside the normal success envelope. The document
has `format: "openclaw-shopping-export"`, `format_version: 1`, `schema_version`,
`exported_at`, and `data` containing lists, items and all five reserved tables.
Requirements are embedded in items. A read transaction holds a single snapshot;
arrays sort by creation time then ID. `export --out <path>` writes the raw,
pretty-printed document with exclusive creation (`wx`), refuses overwrite with
`output_exists`, and returns the output path and counts.

`wants import <path>` or `wants import -` accepts either the raw document or the
CLI success envelope. It validates before and after the export-migration hook
(currently an empty step list). Both version fields must be present positive
integers: missing, null, noninteger or nonpositive values are `invalid_input`;
values greater than 1 are `newer_schema`. Only version 1 is currently accepted.

Validation checks object rows, ULID list/item IDs and item list references,
duplicate IDs/names, default/shortlist flags (boolean or 0/1), and required
creation/update timestamps. Timestamp checks use nonempty strings accepted by
`Date.parse`, not strict ISO syntax. Item optional text must be string or null;
budget, purchase and requirements must have object shapes. Requirement groups
must be arrays of strings. Existing enum, quantity, money and date validators
also apply. A non-null purchase on an active item (including omitted status,
which defaults to active) is rejected before writes.

Candidate-offer rows are checked for non-null, non-array object shape before
reading `id` into the set used to validate decision references. Invalid shapes
return `invalid_input` (exit 2), with message `candidate_offers row must be an
object` and details naming the table, before import writes. ULID and other
reserved-field validation still occurs in the subsequent reserved-table loop.

Reserved rows reject unknown columns and nonscalar values; insertion selects
columns from a fixed per-table allowlist. Checks include ULID IDs/item references,
required timestamps, price/target currencies and parseable optional checked,
expiry and placement dates, alongside existing reference, enum and amount checks.
Constraint and missing-column errors during insertion roll back and map to
`invalid_input`. This is not exhaustive schema validation; see [[gaps]].

Import requires exactly one default placeholder list and no items or reserved
rows. It captures the placeholder identity, takes `BEGIN IMMEDIATE`, then
rechecks counts, default flag, ID and `updated_at` to detect concurrent changes.
It inserts within that transaction, runs `foreign_key_check`, and rolls back on
failure. Supplied list/item IDs and timestamps are retained; requirement IDs
are generated anew. Active items cannot import purchase details.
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

Backup-directory enumeration occurs before any target unlink. An enumeration
error other than `ENOENT` returns `io_error` (exit 7) without deleting targets;
a missing directory is treated as having no backups. The exclusive lease is
released on either success or failure.
