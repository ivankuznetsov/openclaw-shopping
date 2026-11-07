# Command contract

Evidence: `src/cli.mjs`, `src/commands.mjs`, `src/resolve.mjs`,
`src/validate.mjs`, and `src/errors.mjs` at commit
`6c0e4b0b521a3308a77f9fb4909352aa82f6b706`. CLI parsing and database-override
behavior below incorporate `src/cli.mjs` and `src/paths.mjs` at
`e2f9225ab8aeaba1726844a24aeb262f9f861ccc`.

Commands emit one JSON line to stdout: `{ok:true,data:...}` with optional
root `warnings`, or `{ok:false,error:{code,message,details?}}`.
Use `wants help` for the machine-readable catalogue or `wants help item add`
for a command. `wants --version` reports CLI and schema versions. Global `--db`
accepts a separate value or `--db=value`, once only, before or after the command.
Extraction respects command flag arity: a token consumed by a value-taking or
repeatable flag is literal data, even if it is `--db` or `--db=other.sqlite3`.
For example, `wants item add Chair --notes --db` sets notes to `--db` and does
not select a database. The extractor uses the recognized command's flag types,
or the union of command flags when no command is recognized.

An actual `--db ""` or `--db=` returns `invalid_input` (exit 2), including for
help/version, because extraction runs first. Missing or duplicate global values
are also rejected. At path resolution, an explicitly empty
`OPENCLAW_SHOPPING_DB` returns `invalid_input` instead of falling back to the
default path; a valid `--db` takes precedence over that environment setting.
Help/version do not resolve paths, so an empty environment override alone does
not reject those commands.

After global `--db` extraction, `--version` rejects any remaining arguments with
`invalid_input` (exit 2, `--version takes no arguments`), before store access.
A valid global override may still accompany `--version`; it is not used to open
a database.

| Command | Behavior / flags |
|---|---|
| `list create <name>` | Trimmed, case-insensitively unique name. |
| `list list` | Default first, then creation time and ID; total and active counts. |
| `list rename <ref> --name <name>` | Default list may also be renamed. |
| `list delete <ref>` | Default cannot be deleted. Nonempty requires `--move-items-to <ref>` or `--archive-items`. |
| `item add <title>` | Defaults to default list, `need`, `active`, quantity 1, priority `medium`. |
| `item list` | Active by default; filters `--list`, `--status active\|purchased\|archived\|all`, `--shortlisted`, `--priority`, `--kind`. |
| `item show <ref>` | Full item view. |
| `item find <text>` | Searches title/model/variant/recipient/category; all statuses by default, optional `--status` and `--list`. |
| `item edit <ref>` | Updates supplied fields, including `--title` and list. |
| `item move <ref> --to <list-ref>` | Returns `moved`; same destination is a no-op. |
| `item archive <ref>` | Sets archived, preserves purchase details; returns `changed`. |
| `item reopen <ref>` | Sets active and clears purchase fields; returns `changed`. |
| `item purchase <ref>` | Records external purchase; `--date`, paired `--price`/`--currency`, optional `--where`. |
| `item remove <ref>` | Permanently deletes item and cascading child rows. |
| `info` | Canonical DB path, schema version, default-list ID, list/item/active counts. |
| `export`, `import`, `delete-all` | See [[transfer]]. |

Add/edit accept `--list`, `--kind specific|need`, `--link`, `--model`,
`--variant`, `--condition`, `--category`, `--recipient`, `--quantity`, `--notes`,
`--priority low|medium|high`, and budget amount/currency/kind flags.
New budgets require `--budget-amount` plus `--budget-currency`; kind is
`target` (default) or `firm_max`. On add, `--shortlisted` sets the shortlist flag;
on edit, use `--shortlist` / `--unshortlist`. Edit rejects `--shortlisted` as an
unknown flag (`invalid_input`, exit 2) as of `e2f9225ab8aeaba1726844a24aeb262f9f861ccc`;
it remains available for add and list.

Repeated `--must`, `--prefer`, and `--avoid` supply ordered requirements. On edit,
each supplied kind replaces that whole kind. `--clear-requirements` accepts a
kind or `all`. Edit supports `--clear-budget` and `--clear-<field>` for the
optional text fields above. Conflicting clear/set flags are rejected.

`list delete --archive-items` archives only active items, moves every item to
the default list, then deletes the list; purchased items retain their status.
At source snapshot `1569d429e3c8c35dfa527fff5892c0154449ce8a`, an omitted purchase
date defaults to the current UTC date, including repeat purchases. Omitted
price/currency/location preserve prior purchase fields, including those retained
on archived items; the item timestamp is updated. This corrects the earlier
wiki claim that a repeat purchase preserves the date. Archive and reopen already in their target status
leave the record unchanged.

Commit `1569d429e3c8c35dfa527fff5892c0154449ce8a` makes partial budget edits
merge omitted amount/currency/kind from the row re-read inside the write
transaction. Purchase likewise preserves omitted price/currency/location from
that transaction's current row, so intervening commits are retained. Explicit
price and currency must still be supplied together. If either re-read finds
the item deleted, the command returns `not_found` (exit 3) with empty candidates.
Clearing a budget still clears all budget fields. At this source snapshot,
kind-only input without an existing budget returns `invalid_input` because
amount and currency are required; it does not dereference a null budget.

List-name uniqueness and item reference/search matching use JavaScript
`toLowerCase()` (Unicode lowercasing), without full case folding or Unicode
normalization. List references use full ULID or trimmed case-insensitive name. Item references
use full ULID, then case-insensitive exact title, then substring of title/model/
variant across all statuses. Multiple matches return `ambiguous`, never a
silent selection, with at most ten candidates and a truncation indicator.
Item lists/search/candidates sort by high → medium → low priority, then creation
time and ID. Add can emit `possible_duplicate` for an active item with the same
trimmed link, or matching case-insensitive title/model in the same list; it
still inserts the new item.

Names/titles are trimmed, nonempty, at most 500 characters. Optional text fields
are limited to 5,000 characters. Quantity must be an integer >=1. Amounts are
nonnegative decimals with at most two fractional digits, normalized to two;
currencies are uppercased three-letter strings, without a currency registry
lookup. Dates must be real `YYYY-MM-DD` calendar dates.

| Exit | Error codes |
|---|---|
| 0 | Success |
| 1 | `internal` or unknown internal error |
| 2 | `invalid_input`, `unknown_command` |
| 3 | `not_found` |
| 4 | `ambiguous` |
| 5 | `name_exists`, `list_not_empty`, `store_not_empty`, `newer_schema`, `default_list`, `output_exists` |
| 6 | `busy` |
| 7 | `corrupt_db`, `io_error` |
| 8 | `confirmation_required` |

As of `30357501178bf4575fb854ba71230d43a872c2bc`, list/item command transaction
startup maps SQLite errors too: contention at `BEGIN IMMEDIATE` returns `busy`
(exit 6) instead of escaping as an internal error. `test/store.test.mjs` adds a
held-write-lock regression asserting this response, subsequent `quick_check`,
and a successful write after releasing the lock (not run in this refresh).

## Maintained command documentation

Commit `eff8af8de775fa74735653946710b21e8cae07a8` adds
`references/cli.md` as the user/agent command reference, covering paths,
JSON envelopes, flags, errors, lifecycle, reference resolution and transfer.
It adds documentation rather than changing the CLI contract. Syntax placeholders
are kept in tables, while executable examples use `sh` fences.
`references/examples.md` contains seven sequential workflows: specific-product
capture, a gift with a firm-max budget, requirements for an open-ended need,
review/shortlist, external purchase, ambiguity followed by exact-title recovery,
and export/import into a second store selected with a relative `--db` path.
See [[dependencies]] for the example checks and [[gaps]] for documentation limits.

Documentation correction `7b264667654190d21b6043139ca5125108f43454`
replaces the reference's ASCII-only matching claim with JavaScript lowercasing
and documents the existing 500/5000 text limits. These limits use JavaScript
string length (UTF-16 code units); import optional-text checks differ from CLI
field validation, as noted in [[gaps]].
