# `wants` CLI reference

`wants` is deterministic and JSON-only. Every invocation prints exactly
one JSON object on stdout and nothing on stderr for handled outcomes.

- Success: `{"ok":true,"data":...}` (optionally with top-level
  `warnings`).
- Failure: `{"ok":false,"error":{"code":"...","message":"..."}}`, with
  an optional `error.details` object for structured extra data.

Global flag `--db <path>` is accepted before or after the subcommand.
There is no plain-text output mode; `wants --version` and
`wants help [command]` also return JSON.

## Database path

Resolution order (first wins): `--db` flag, then the
`OPENCLAW_SHOPPING_DB` environment variable, then
`$XDG_DATA_HOME/openclaw-shopping/shopping.sqlite3`, then
`~/.local/share/openclaw-shopping/shopping.sqlite3`. The default never
lives inside the skill directory. Relative paths resolve against the
current working directory. An explicit override inside the skill
directory is allowed (the default is what is constrained).

Every path is canonicalised to one store identity: symlinked parent
directories and a symlinked final component are resolved to the real
target. Opening, backups, sidecars, the lifecycle lock, and `delete-all`
all use the canonical path. `info` reports the canonical path as
`db_path`. Invoking through a symlink operates on — and deletes — the
link's target store; the symlink itself is never removed. A symlink
loop or unresolvable parent is `io_error` (exit 7) and nothing is
created or deleted under an unverified identity.

Store commands hold a per-store shared lifecycle lease from before
opening until after closing; confirmed `delete-all` holds the exclusive
lease. While another session is mid-operation a command can return the
bounded `busy` error (2000 ms budget); simply retry. Never remove store
or `.lifecycle` lock files by hand while a session may be running. The
store is supported on local disk only.

## Runtime

Node >=22.5 on Linux and macOS, standard library only, using the
built-in SQLite module. On Node 22.5–22.12 the binary transparently
re-executes itself once with the SQLite feature flag only when a
capability probe proves it is needed. If the SQLite module is
unavailable after that, the error message states
`node:sqlite is unavailable; Node >=22.5 is required`. `engines` in
`package.json`, `SKILL.md`, and this reference all state the same
>=22.5 floor. No network access is used at install or runtime.

Test-only environment hooks (never needed by users):
`OPENCLAW_SHOPPING_NOW` (ISO instant used as "now") and
`OPENCLAW_SHOPPING_ID_SEED` (deterministic ID random source).

## Exit codes and error codes

| Exit | Codes | Meaning |
| --- | --- | --- |
| 0 | — | success |
| 2 | `invalid_input`, `unknown_command` | usage or validation failure; nothing written |
| 3 | `not_found` | referenced list or item does not exist |
| 4 | `ambiguous` | text reference matches several items; `error.details.candidates` lists them; nothing changed |
| 5 | `name_exists`, `list_not_empty`, `store_not_empty`, `newer_schema`, `default_list`, `output_exists` | conflicts with current state |
| 6 | `busy` | another session holds the store or lifecycle lease; retry shortly |
| 7 | `corrupt_db`, `io_error` | unreadable/corrupt database or filesystem failure |
| 8 | `confirmation_required` | `delete-all` without `--confirm-delete-all`; nothing touched |
| 1 | `internal` | unexpected internal error (still one JSON envelope, no stack trace) |

## Item view shape

Every command that returns an item uses this fixed shape (keys are never
omitted; absent values are `null`):
`{id, list_id, list_name, title, kind, status, link, model, variant,
condition, category, recipient, quantity, notes, priority, shortlisted,
budget, requirements, purchase, created_at, updated_at}` where
`budget` is `{amount, currency, kind}` or `null`, `requirements` is
`{must: [], prefer: [], avoid: []}`, and `purchase` is
`{date, amount, currency, where}` or `null`. Money amounts are canonical
decimal strings with two places (for example `70.00`) plus a separate
3-letter uppercase currency code; zero-decimal currencies are stored
with `.00`.

Item kinds are `specific` (a specific product) and `need` (an
open-ended need, the default). Priorities are `low`, `medium`
(default), and `high`. Budget kinds are `firm_max` and `target`
(default). Timestamps are UTC ISO-8601 strings. IDs are ULIDs. Names
and titles are at most 500 characters; free-text fields (notes, link,
model, and similar) are at most 5000 characters; longer values are
`invalid_input`.

## Commands

Syntax sketches with placeholders live in this table (never in shell
code fences). References in `list-ref` positions resolve by ULID or
exact case-insensitive list name; unknown gives `not_found`. Item
references resolve as described under "Reference resolution".

| Command | Description |
| --- | --- |
| `list create <name>` | Create a list. Names are unique case-insensitively (`name_exists`, exit 5). |
| `list list` | All lists (default first), each with `item_count` and `active_item_count`. |
| `list rename <list-ref> --name <name>` | Rename a list. The default list may be renamed and stays default. |
| `list delete <list-ref> [--move-items-to <list-ref> \| --archive-items]` | Delete a list; see "List deletion" below. |
| `item add <title> [flags]` | Add an item; title alone is enough. |
| `item list [filters]` | List items; default is active only, ordered priority high to low, then `created_at`, then `id`. |
| `item show <item-ref>` | Show one item. |
| `item find <text> [--status ...] [--list ...]` | All substring matches across title/model/variant/recipient/category. Empty result is success with an empty list. |
| `item edit <item-ref> [flags]` | Edit fields, budget, requirements, shortlist flag. |
| `item move <item-ref> --to <list-ref>` | Move an item to another list (same list is a no-op success with `moved:false`). |
| `item archive <item-ref>` | Move active or purchased item to archived (idempotent). |
| `item reopen <item-ref>` | Return archived or purchased item to active; always clears purchase fields. |
| `item purchase <item-ref> [--date YYYY-MM-DD] [--price <decimal> --currency <ISO3>] [--where <text>]` | Record a purchase made elsewhere. |
| `item remove <item-ref>` | Permanently delete one item; returns its final view. |
| `export [--out <path>]` | Export the whole store as versioned JSON. |
| `import <path>` / `import -` | Import an export into an empty store. |
| `delete-all --confirm-delete-all` | Delete the whole store permanently. |
| `info` | Canonical `db_path`, `schema_version`, `default_list_id`, and counts. |
| `help [command]` | Command catalogue, or one command's flags. |
| `--version` | `{version, schema_version}`. |

`item add` flags: `--list`, `--kind specific|need`, `--link`,
`--model`, `--variant`, `--condition`, `--category`, `--recipient`,
`--quantity` (integer >= 1, default 1), `--notes`,
`--priority low|medium|high`, `--shortlisted`, the budget trio
`--budget-amount --budget-currency [--budget-kind firm_max|target]`,
and repeatable `--must`, `--prefer`, `--avoid`. Amount and currency
must come as a pair. Saving never starts a watch or any background
activity.

`item edit` accepts the add field flags plus `--title`, `--kind`,
`--shortlist` / `--unshortlist`, explicit clear flags `--clear-link`,
`--clear-model`, `--clear-variant`, `--clear-condition`,
`--clear-category`, `--clear-recipient`, `--clear-notes`,
`--clear-budget`, and `--clear-requirements must|prefer|avoid|all`.
Omitting a flag never clears a value. Giving any `--must` replaces the
whole must-have set (likewise `--prefer` / `--avoid` independently).
Contradictory flags (set plus clear for one field, or both shortlist
flags) are `invalid_input` and nothing is written. Status never
changes via edit; use the lifecycle verbs.

`item list` filters: `--list`, `--status active|purchased|archived|all`,
`--shortlisted`, `--priority`, `--kind`. Default `--status active` is
the "outstanding wants" review. A list's shortlist is
`item list --list <list> --shortlisted`; the shortlist flag is per item
within its list and travels with the item when moved.

## Lifecycle

Status moves `active -> purchased` or `active -> archived`;
`archived -> active` and `purchased -> active` via `reopen`;
`archived -> purchased` via `purchase` ("I bought it after all").
`purchase` accepts items in active, archived, or purchased status;
purchasing an already-purchased item updates the purchase record. The
purchase date defaults to today (UTC); price and currency must be
supplied together or not at all.

Every transition into `active` clears all purchase fields, so an active
item always shows `purchase: null`. Archiving a purchased item keeps
its purchase fields while archived; reopening then clears them.
Archive of an archived item and reopen of an active item are
idempotent successes reporting `changed:false`.

## List deletion

The default list cannot be deleted (`default_list`, exit 5). A
non-empty list without flags is refused (`list_not_empty`, exit 5,
with `error.details.item_count`) and nothing changes.
`--move-items-to <list-ref>` moves all items (any status, shortlist
flags preserved) to the target, then deletes the list, atomically.
`--archive-items`: every active item becomes archived, purchased items
stay purchased, and all items are reassigned to the default list before
the list is deleted, atomically. Records stay queryable under the
default list with `--status archived` or `--status all`. Items are
never silently lost.

## Reference resolution and duplicates

An item reference resolves in this order: (1) a ULID-shaped value is an
ID — found gives that item, absent gives `not_found` (never a text
fallback); (2) exact case-insensitive title match; (3) one combined
case-insensitive substring tier across title, model, and variant. One
row resolves; none gives `not_found`; several give `ambiguous` (exit
4) with `error.details.candidates` (up to 10, `truncated:true` when
more) and nothing changes. All statuses participate. Text matching is
case-insensitive via Unicode lowercasing (JavaScript `toLowerCase()`),
the same folding used for list-name uniqueness.

Duplicate policy: `item add` always creates the item and never merges.
When another active item has the same non-empty link (after trimming),
or the same list plus the same title and same model (case-insensitive,
model present on the new item), the success payload includes a
`possible_duplicate` warning with candidates so the user can decide.
Title-only duplicates and duplicates of purchased items produce no
warning.

## Export, import, delete-all

`export` produces a versioned JSON document
(`{"format":"openclaw-shopping-export","format_version":1,
"schema_version":1,"exported_at":...,"data":{...}}`) containing every
entity: lists, items, and the reserved candidate_offers, decisions,
watches, order_references, and todero_mappings arrays (normally
empty; reserved for future features, no commands exist for them).
The export is read as one consistent snapshot transaction, so a
concurrent session's changes are either wholly in or wholly out.
Without `--out`, the document is the `data` of the stdout envelope.
With `--out <path>`, the file contains the bare document and stdout
returns `{path, counts}`; an existing file is refused
(`output_exists`, exit 5) and left unchanged. This stdout/file shape
asymmetry is by design: `import` accepts both a file written by
`--out` and a captured stdout envelope.

`import` writes only into an empty store (exactly the auto-created
default list, no items, no reserved rows); emptiness is decided under
the import transaction's write lock, so a concurrent change in the gap
makes it refuse with `store_not_empty` (exit 5) and write nothing.
Malformed JSON, wrong shape, dangling references, invalid reserved
rows, duplicate IDs/names inside the file, or two default lists are
`invalid_input` (exit 2) — input-caused constraint failures are never
reported as `internal`. A document from a newer schema is refused
(`newer_schema`, exit 5); older documents are migrated on import. IDs
and list-item links round-trip losslessly through
export -> delete-all -> import.

`delete-all` never opens the database, so it is the recovery path for a
corrupt or newer-schema store. Without `--confirm-delete-all` it
returns `confirmation_required` (exit 8) before any filesystem access.
With the flag, under the exclusive lifecycle lease, it deletes the
canonical database file, its `-wal`, `-shm`, and `-journal` sidecars,
and tool-created backup files next to it. Export files written
elsewhere and unrelated sibling files are not deleted; the success
payload lists what was removed. If another session is using the
store, it returns bounded `busy` and deletes nothing. Missing files
are fine (idempotent, `existed:false`). The next store command
creates a fresh store with a new default list.

## Store notes

A missing database is created and migrated automatically. A corrupt
database yields `corrupt_db` (exit 7) and is never overwritten or
"repaired" implicitly; restore from an export or backup, or delete it
with `delete-all --confirm-delete-all`. A database written by a newer
version yields `newer_schema` (exit 5) and is left byte-unchanged.
`help`, `--version`, and the delete-all confirmation check work
without opening the store, so they also work against corrupt or
newer-schema databases.

## Not in v1

Product research/comparison, price watches, purchase/checkout, order
tracking, and account sync do not exist in this version; there are no
commands for them. There is no human-readable output mode and no
Markdown/CSV export.
