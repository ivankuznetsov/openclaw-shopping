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
| 5 | `name_exists`, `list_not_empty`, `store_not_empty`, `newer_schema`, `default_list`, `output_exists`, `watch_not_active`, `invalid_transition` | conflicts with current state; `watch_not_active` is a watch in the wrong lifecycle state (or an incomplete legacy watch row); `invalid_transition` refuses a purchase action from the current state or with mismatched evidence |
| 6 | `busy` | another session holds the store or lifecycle lease; retry shortly |
| 7 | `corrupt_db`, `io_error` | unreadable/corrupt database or filesystem failure |
| 8 | `confirmation_required` | `delete-all` without `--confirm-delete-all`, or `purchase close-unresolved` without `--accept-duplicate-risk`; nothing touched |
| 1 | `internal` | unexpected internal error (still one JSON envelope, no stack trace) |

## Item view shape

Every command that returns an item uses this fixed shape (keys are never
omitted; absent values are `null`):
`{id, list_id, list_name, title, kind, status, link, model, variant,
condition, category, recipient, quantity, notes, priority, shortlisted,
chosen_candidate_id, budget, requirements, purchase, created_at,
updated_at}` where `chosen_candidate_id` is the currently chosen
candidate (see Decisions) or `null`,
`budget` is `{amount, currency, kind}` or `null`, `requirements` is
`{must: [], prefer: [], avoid: []}`, and `purchase` is
`{date, amount, currency, where, order_ref}` or `null`. Money amounts are canonical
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
| `list titles <list-ref>` | Read the active item titles in one list, in display order. |
| `card save <title> --link <https-url> --list wishlist\|shopping` | Save an exact active card product once in the named list, creating it when needed. `data.reply` holds the one-line confirmation and the View button. |
| `item add <title> [flags]` | Add an item; title alone is enough. |
| `item list [filters]` | List items; default is active only, ordered priority high to low, then `created_at`, then `id`. |
| `item show <item-ref>` | Show one item. |
| `item find <text> [--status ...] [--list ...]` | All substring matches across title/model/variant/recipient/category. Empty result is success with an empty list. |
| `item edit <item-ref> [flags]` | Edit fields, budget, requirements, shortlist flag. |
| `item move <item-ref> --to <list-ref>` | Move an item to another list (same list is a no-op success with `moved:false`). |
| `item archive <item-ref>` | Move active or purchased item to archived (idempotent). |
| `item reopen <item-ref>` | Return archived or manually purchased item to active and clear purchase fields; provider-confirmed purchases refuse with `invalid_transition`. |
| `item purchase <item-ref> [--date YYYY-MM-DD] [--price <decimal> --currency <ISO3>] [--where <text>] [--order-ref <reference>]` | Record a purchase made elsewhere. |
| `item remove <item-ref>` | Permanently delete one item; returns its final view. |
| `item resume <item-ref>` | Resume research: item, chosen candidate, live candidates with staleness, current rejections with reasons. |
| `candidate add <item-ref> [flags]` | Record a candidate offer (or re-record the same seller/link/variant/condition as a new observation). |
| `candidate list <item-ref> [--include-archived]` | Candidates for an item, freshest `checked_at` first; archived hidden unless flagged. |
| `candidate show <candidate-ref>` | Show one candidate by ULID. |
| `candidate edit <candidate-ref> [flags]` | Patch a candidate (corrections; not a new observation). |
| `candidate archive <candidate-ref>` | Archive a candidate; decisions and history are kept (idempotent). |
| `candidate unarchive <candidate-ref>` | Unarchive a candidate (idempotent). |
| `candidate compare <item-ref>` | Compare live candidates: currency groups, ranking, violations, warnings, exclusions. |
| `decision add <item-ref> [flags]` | Append an `accepted`/`rejected` decision (offer or product scope). |
| `decision list <item-ref> [--candidate <candidate-ref>]` | Decision history for an item, newest first. |
| `watch add <item-ref> [flags]` | Create an active price watch for an item. |
| `watch list [--status ...] [--item <item-ref>]` | List watches; default active and paused. |
| `watch show <watch-ref>` | Show one watch, with `last_alert`. |
| `watch edit <watch-ref> [flags]` | Edit an active or paused watch. |
| `watch pause <watch-ref>` | Pause a watch (idempotent). |
| `watch resume <watch-ref>` | Resume a paused watch (due on the next run). |
| `watch stop <watch-ref>` | Stop a watch terminally; history is kept. |
| `watch due` | Expire overdue watches, then list active watches due for a check. |
| `watch record-check <watch-ref> [--input <path\|-> \| --input-json <json>]` | Record one agent-conducted check; may queue a notification. |
| `watch notifications [--status ...] [--watch <watch-ref>]` | List notifications; default is the delivery queue. |
| `watch confirm-delivery <notification-id>` | Mark a notification delivered. |
| `watch fail-delivery <notification-id>` | Mark a notification undelivered. |
| `export [--out <path>]` | Export the whole store as versioned JSON. |
| `import <path>` / `import -` | Import an export into an empty store. |
| `delete-all --confirm-delete-all` | Delete the whole store permanently. |
| `info` | Canonical `db_path`, `schema_version`, `default_list_id`, and counts (`lists`, `items`, `active_items`, `candidates`, `decisions`, `purchase_attempts`, `purchase_approvals`, `purchase_attempt_events`, `order_references`, `orders`, `open_orders`), plus `purchase_states`. |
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

## Candidates

A candidate is one researched offer for exactly one item. The fixed
candidate view is `{id, item_id, title, model, variant, condition,
seller, link, price, delivery, delivered_total, availability, pros,
cons, unknowns, evidence, notes, checked_at, archived, history,
created_at, updated_at}`. `price`/`delivery`/`delivered_total` are
`{amount, currency}` or `null`; `delivered_total` is computed only
when price and delivery are both known in the same currency (integer
minor-unit addition, never a conversion). `evidence` is a list of
`{label, url}`. `history` lists previous price observations
`{price, delivery, checked_at}` oldest-first. `condition` is one of
`new`, `used`, `refurbished`, `open-box`, `unknown`; `availability`
is one of `in_stock`, `out_of_stock`, `unknown`. Candidate references
are ULIDs only (from `candidate list`/`candidate compare`/`item resume`
output); anything else is `not_found`.

`candidate add` requires `--seller`, `--link`, `--checked-at` (a full
ISO-8601 instant with `Z` or an offset, stored canonicalised to `Z`;
a bare date is refused), and at least one `--evidence` (repeatable,
`"<label>|<url>"` split on the first `|`, or a bare URL which becomes
its own label; avoid `|` inside labels). Optional flags: `--title`,
`--model`, `--variant`, `--condition` (default `unknown`),
`--price-amount` with `--price-currency`, `--delivery-amount` with
`--delivery-currency`, `--availability` (default `unknown`),
`--notes`, and repeatable `--pro`/`--con`/`--unknown`. Amount and
currency must come as a pair. Unknown delivery is `null`, never `0`.
Any validation failure is `invalid_input` (exit 2) and writes nothing.

Missing facts surface as material unknowns with fixed texts, computed
automatically: `price not confirmed`, `delivery cost not confirmed`,
`availability not confirmed`, `exact model not confirmed`,
`exact variant not confirmed`, `condition not confirmed`. They are
appended after your own `--unknown` entries and disappear when the
fact becomes known.

Identity: re-recording the same item, seller (case-insensitive), link
(exact after trimming), variant (case-insensitive), and condition
updates the same candidate (`created:false`) as a new observation: the
previous price/delivery/`checked_at` move into `history`, and omitted
price/delivery/availability become unknown again rather than carrying
forward under the new `checked_at`. A match on an archived candidate
updates it in place, leaves it archived, and returns an
`archived_match` warning. Different sellers, or the same link with a
different variant or condition, are different candidates.

`candidate edit` is a patch for corrections: omitted fields keep their
stored values and no observation is appended. It accepts the add field
flags plus `--clear-title`, `--clear-model`, `--clear-variant`,
`--clear-notes`, `--clear-price`, `--clear-delivery`, and
`--clear-points pro|con|unknown|all`. Giving any `--pro` replaces the
whole pro set (likewise `--con`, `--unknown`, `--evidence`
independently). Seller, link, and `checked_at` can be corrected but
never cleared, and the merged candidate must still have a seller,
link, at least one evidence entry, and a valid `checked_at`. An edit
that would duplicate another candidate's identity is refused. There
is no per-candidate delete; archive instead.

## Decisions

Decisions are append-only `accepted`/`rejected` rows. `decision add
<item-ref> --decision accepted|rejected` takes exactly one target:
`--candidate <candidate-ref>` (offer scope, one seller's offer) or
`--scope product --model <text> [--variant <text>]` (that model — and
variant, if given — at any seller, including candidates recorded
later; matching is case-insensitive exact). `--reason` is mandatory
for `rejected` and optional for `accepted`. The latest row per scope
key wins (`current` in `decision list`, ordered by insertion order on
timestamp ties); a reversal is a new row, and history is never erased.

A candidate is effectively rejected when its current offer decision
or any matching current product decision is `rejected`. One scope's
`accepted` never lifts the other scope's rejection: reverse each on
its own key. A product-scope `accepted` is a neutral reversal of that
product key only — it never shortlists or chooses anything. An
offer acceptance for a currently product-rejected candidate is
refused until the product rejection is reversed.

An offer-scope acceptance also shortlists the item and sets
`chosen_candidate_id` to the most recent still-current accepted offer
that is not effectively rejected (recomputed after every decision, so
product-rejecting the chosen model clears the pointer — without
unshortlisting — and reversing restores it). Decision writes never
touch the item's `updated_at`, status, or purchase fields: accepting
chooses, it never buys. Unshortlisting stays an explicit `item edit`.

## Compare and resume

`candidate compare` returns `{item, sources_checked,
checked_at_oldest, checked_at_newest, groups, excluded}` as one
consistent snapshot. `sources_checked` is always present: the
distinct evidence entries across all non-archived candidates,
including excluded ones. `groups` are keyed by each candidate's price
currency (budget currency first, then alphabetical, unpriced last
under `currency: null`); currencies are never cross-ranked. Within a
group, compliant candidates rank before violating ones, then by
delivered total, then price alone (flagged), then freshest
`checked_at`. Each entry adds `violations` (`variant_mismatch`,
`variant_unconfirmed`, `condition_mismatch`, `condition_unconfirmed`,
`avoid_match`), `warnings` (`over_target_budget`,
`budget_currency_differs`, `price_unknown`, `delivery_unknown`,
`delivery_currency_differs`, `must_unconfirmed`,
`checked_at_unknown`), and `stale` (checked more than 7 days before
now; also true with `checked_at_unknown` for legacy rows). A delivery
in a different currency than the price yields no total and ranks as
price-only with `delivery_currency_differs`. `excluded` lists
over-firm-maximum candidates (`over_firm_budget`) and currently
rejected ones (`rejected`, `product_rejected`) with reasons; archived
candidates appear in neither list. Requirement matching is a shallow
text heuristic: an `avoid` substring match is a violation, an absent
`must` is only a warning for the agent to judge from evidence.

`item resume` returns `{item, chosen_candidate, live_candidates,
rejected, sources_checked, checked_at_oldest, checked_at_newest}` —
one read to resume research. A chosen candidate that is effectively
rejected is reported as `null` here. `rejected` merges current offer
rejections (`{scope, candidate, reason, decided_at, needs_rereview}`)
and product rejections (`candidate: null` with `model`/`variant`);
`needs_rereview` marks rejections made before the item last changed.
No new error codes were introduced for any of these commands.

## Price watches

A watch belongs to exactly one existing item and snapshots the exact
model and variant to match. The fixed watch view is `{id, item_id,
item_title, model, variant, target, include_shipping, conditions,
sources, frequency, expires_at, destination, status, stop_reason,
alert_generation, next_due_at, last_checked_at, last_alert_at,
last_check, created_at, updated_at}`; `target` is `{amount,
currency}` or `null`, `conditions` a list drawn from `new`, `used`,
`refurbished`, `open-box`, `sources` is `{include, exclude_sources,
exclude_sellers}`, `frequency` is `6h`, `12h`, `daily`, or `weekly`,
and `last_check` is `{checked_at, sources_checked, sources_failed}`
or `null`. `watch show` adds `last_alert`. A watch reference is a
ULID, or an item reference that resolves to that item's single
active/paused watch (`ambiguous`, exit 4, when it has several;
`watch show` considers every status). When an item has no
active/paused watch, the management and `record-check` commands
fall back to its terminal watch so a stopped/expired watch
addressed by item title fails with `watch_not_active`, not
`not_found`.

`watch add` requires `--target-amount`; the currency is
`--target-currency` or the item's budget currency, else
`invalid_input`. The item must be active and a specific product
(`kind: need` is refused), with a model and variant from `--model` /
`--variant` or the item. Optional flags: `--include-shipping`,
repeatable `--condition`, repeatable `--source`, `--exclude-source`,
`--exclude-seller`, `--frequency`, `--expires-at`, and `--destination`.
Defaults: conditions `["new"]`, frequency `daily`, item price only
unless `--include-shipping`, sources snapshotted from the item
comparison's checked sources (its candidate evidence labels) unless
`--source` is given. The watch is created `active` and due immediately.
Several watches per item are allowed and never merged; `item add` never
creates a watch.

`watch edit` (active/paused only, else `watch_not_active`, exit 5)
merges `--target-amount`/`--target-currency` as a pair, replaces the
condition set (`--condition`) and each source list (`--source`,
`--exclude-source`, `--exclude-seller`) wholesale when given, and accepts
`--include-shipping`/`--exclude-shipping`, `--clear-sources`,
`--frequency`, `--expires-at`/`--clear-expires-at`, and
`--destination`/`--clear-destination`. Omitting a flag never clears.
Changing the target, conditions, or shipping rule resets the alert
baseline (`alert_generation`); changing target, conditions, shipping,
sources, or destination supersedes queued alert/failing
notifications. Item, model, and variant are not editable.

`watch pause` is reversible; `watch resume` makes the watch due on
the next run; `watch stop` is terminal (`stop_reason: user`) and
keeps history. Pause and stop supersede queued alert/failing
notifications. Recording a purchase of, or archiving, the item stops
its active/paused watches (`stop_reason: purchased` / `archived`),
including the items archived by `list delete --archive-items`.
There is no per-watch delete; `item remove` and `delete-all` remove
watch history with everything else.

`watch due` first expires active/paused watches whose `expires_at`
has passed (each gets exactly one `expired` notification), then
returns active watches with `next_due_at` reached. Legacy watch rows
missing required fields are never due and never alert.

`watch record-check` takes exactly one of `--input <path|->` or
`--input-json <json>`: the versioned check document in
`references/check-format.md`. It records one check run and one
observation per offer from non-failed sources, verdicts each offer
in fixed precedence (`model_mismatch`, `variant_mismatch`,
`condition_mismatch`, `currency_mismatch`, `out_of_stock`,
`excluded`, `shipping_unknown`, `above_target`), and advances
`next_due_at` by one frequency interval from the check time. The
compared total is the stated total, else price plus delivery, when
shipping is included — unknown delivery is `shipping_unknown`,
never zero — and the item price alone otherwise. Recording against
a non-active or incomplete watch is `watch_not_active` and writes
nothing; a watch past its expiry is expired (with its final notice)
and the check refused.

Notifications are a delivery handoff: a check that should alert
creates a `pending` notification `{id, watch_id, kind, status,
payload, created_at, delivered_at}` with `kind` `alert`, `failing`,
or `expired`. The agent sends `payload.text` through OpenClaw
messaging, then calls `watch confirm-delivery` or
`watch fail-delivery`. Only `delivered` alerts count for
deduplication: the same offer at the same or a higher total stays
silent, a total at least 5% below the lowest alerted re-alerts, a
new offer re-alerts, and an offer that rose above target and dropped
back re-alerts. `watch notifications` with no `--status` is the
delivery queue: every `pending` notification plus undelivered
`expired` notices awaiting retry. Three consecutive checks where
every expected source failed queue one `failing` notice per streak.
Confirming a stale notification (watch no longer active, baseline
reset, or destination changed since it was queued) supersedes it and
fails with `invalid_input`; an `expired` notice can be confirmed
from `pending` or `undelivered` (the same notice retried, never
duplicated).

## Orders

After-purchase tracking records live in `orders` (schema v5), one row
per tracked order, created automatically by `purchase confirm` for
provider orders or by `order add` for manual records. An unresolved
checkout never creates one. The order view has stable keys with
explicit nulls: `id`, `source` (`provider`/`manual`),
`manually_tracked`, `provider`, `retailer`, `order_ref`,
`order_reference_id`, `item_id`, `item_title`, `carrier`,
`tracking_number`, `tracking_link`, `tracking_link_out`, `items`
(plain-text `{text, status}` entries; no quantity/unit/variant
fields), `ordered_at`, `status` (`placed`, `shipped`,
`partially_shipped`, `partially_delivered`, `delivered`,
`cancelled`), `disposition` (`returned`/`kept`/null), `amount_paid`
(`{amount, currency}` or null), `delivery_estimate` and
`return_deadline` (`YYYY-MM-DD` dates), `delivery_estimate_text`,
`estimate_source`, `estimate_checked_at`, `return_deadline_source`,
`links` grouped by kind (`product`, `retailer_order`, `returns`,
`manufacturer`, `warranty_registration`), `polling`
(`enabled`, `enabled_at`, `next_poll_at`, `last_checked_at`,
`stop_reason`, `destination`), the pending `reminder` or null,
`delivered_at`, `cancelled_at`, `in_history`, `last_check`,
`tracking_state`, and `availability_notes`. Dates are day-granular
UTC; check and reminder times are ISO instants. `in_history` is
derived: cancelled, returned, or delivered and (past a known return
deadline, or 30 days after delivery with no known deadline). Links
are shown as stored and never re-checked; every stored URL is
absolute http/https without embedded credentials, enforced at
intake. No command accepts address or payment fields, and free text
passes the shared card/credential guard.

| Command | Purpose |
| --- | --- |
| order add | Manual record: `--retailer` (required) plus at least one of `--order-ref`, `--tracking-number`, `--item` (repeatable), `--items-text`. Optional `--provider` (a newly created record stays `source: manual`), `--carrier`, `--tracking-link`, `--ordered-at` (date or instant; dates stored at `T00:00:00.000Z`), `--status`, `--amount`+`--currency`, `--return-deadline`, `--delivery-estimate`, `--item-ref`, repeatable `--link kind=url` with `--link-source`. Same non-`manual` provider+order-ref, or same retailer+tracking-number on an open order, merges in place (`created:false`); a second-key collision with a different order is `invalid_input` naming it. A tracking match must agree with the provider and order reference already recorded by purchase confirmation. The result reports `reminder_rescheduled` and `reminder_cancelled` as booleans. |
| order list | `--status open` (default), `history`, `all`, or a lifecycle status; `--item <ref>` filters. Open first, then newest. |
| order show | One order by ULID, exact order reference, exact tracking number, or linked item (open orders first; ambiguity returns candidate summaries). |
| order edit | Patch semantics with `--clear-carrier`, `--clear-tracking-number`, `--clear-tracking-link`, `--clear-amount`, `--clear-return-deadline`, `--clear-delivery-estimate`, `--clear-items`, repeatable `--clear-links <kind>`, and `--clear-item` (paired with `--item-ref`; contradictory set/clear pairs refused). `--status` is the user-correction path out of delivered/cancelled (clears the matching stamp, never restarts polling). A confirmed order keeps its existing provider order reference. Deadline changes report `reminder_rescheduled`; clearing a deadline cancels an offset reminder and reports `reminder_cancelled`. Any order update (edit, add-merge, record-check, disposition) that would reopen a history order while an open order holds the same retailer+tracking-number is `invalid_input` naming that order. |
| order mark-returned | Sets the `returned` disposition marker (record-keeping only), stops polling, cancels any pending reminder; idempotent. |
| order mark-kept | Sets the `kept` disposition marker (record-keeping only), stops polling, cancels any pending reminder; idempotent. |
| order remove | Deletes the order and its children; the linked item and purchase `order_references` row are untouched. Removing the item instead retains the order with nulled links. |
| order record-check | Records one strict `openclaw-shopping-order-check` document (see `references/order-check-format.md`); `--scheduled` marks automation-tick checks, the only ones that can queue notifications. Returns `{order, check, changes, notification, reminder_rescheduled, reminder_cancelled}`. |
| order start-polling | Per-order opt-in at ~6h cadence; `--destination` stores the alert destination. Refused for delivered/cancelled/returned/kept. Nothing enables polling implicitly. |
| order stop-polling | Stops polling (`stop_reason: user`) and supersedes pending notifications; idempotent. |
| order due | Applies stop rules (delivered, cancelled, estimate + 14 days, 30 days without an estimate since `poll_enabled_at`, disposition), returns due orders, `stopped` ids, and `reminders_due`. |
| order notifications | Default: the delivery queue (pending plus undelivered retries). `--status`, `--order` filters. Payloads carry ready-to-send `text` and `destination`. |
| order confirm-delivery | Confirms from `pending` or `undelivered`; re-verifies destination and polling inside the transaction. A delivery or cancellation alert can be confirmed after polling stops automatically if that status is still current. A provider return-deadline alert from the same check is eligible while its deadline and status remain current. Correcting the terminal status invalidates the corresponding queued alerts. |
| order fail-delivery | Marks a pending notice `undelivered` for one retry per tick. |
| order reminder-add | The only reminder creation path. `--destination` (required) is stored on the reminder. Default offset mode: 3 days before the deadline at 09:00 UTC (`--offset-days` to change; needs a known deadline, clamps to now with `due_immediately` when already past); `--at <instant>` is explicit mode. One pending reminder per order. Returns the reminder plus `schedule.name` (`openclaw-shopping return reminder <id>`). |
| order reminder-list | Default pending, by `fire_at`; `--status`, `--order` filters. |
| order reminder-show | One reminder with freshly rendered text (inspection only; delivery must claim first). |
| order reminder-cancel | Cancels a pending reminder; idempotent; returns the schedule name to remove. |
| order reminder-claim | Atomic pre-send claim: pending + due + eligible order transitions to `claimed` and returns `text`, `destination`, `idempotency_key`. Otherwise `claimed:false` with a reason and nothing is sent. |
| order reminder-sent | Acknowledges `claimed` → `sent`; already-sent reports `changed:false`; pending/cancelled are refused. |
| order reminder-reclaim | Returns a `claimed` reminder older than one tick cadence (6h) to `pending` when no send landed. Ambiguous outcomes stay `claimed` until re-acknowledged or reclaimed; no exactly-once delivery is claimed. |

Reminder text is rendered by the CLI from current order fields:
item text, order reference, retailer, return deadline, and the
returns link when one is stored. Offset reminders reschedule when
the deadline moves; explicit reminders do not. See
`references/orders.md` for the agent procedure.

Store, WAL/SHM, migration-backup, and export files are created
owner-only (`0600`) under a data directory created `0700` by the
tool; a pre-existing user-chosen parent directory is never chmodded,
but files created inside it via `--db`/`--out` are still `0600`.

## Schema v5 migration

Opening a v4 store migrates it to schema 5 automatically (with the
usual pre-migration backup): additive `orders`, `order_items`,
`order_links`, `order_notifications`, and `order_reminders` tables.
Existing `order_references` backfill one `orders` row per distinct
non-null `(provider, order_ref)` group (earliest reference linked;
one row per reference when `order_ref` is null; legacy null fields
become provider/retailer `unknown`). Estimates, deadlines, and
carriers start null — nothing is invented. Exports before v5
materialize the same backfill on import; at v5 an intentionally
removed order stays removed. Order data is never part of any Todero
sync shape: `todero_mappings.local_entity_type` stays
`('list','item')`.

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
"schema_version":5,"exported_at":...,"data":{...}}`) containing every
entity: lists, items (including `chosen_candidate_id`), candidates in
storage form (the candidate view without the computed
`delivered_total`, with `evidence`, points, and `history`), decisions
in insertion order (the order that carries latest-wins timestamp
ties — never reorder them), watches with their check runs,
observations, notifications, and notification offers in the
`watch_check_runs`, `watch_observations`, `watch_notifications`, and
`watch_notification_offers` arrays, typed order_references, orders (with nested items/links) plus order_notifications and order_reminders arrays, and reserved todero_mappings arrays. Purchase attempts
include nested lines/approvals/events (original history order breaks equal-clock
ties); computed expiry/current flags and line open flags are excluded. Locks are
reconstructed from state on import. Export validates the document with the
importer's rules before succeeding: a store that could not be
restored (for example, a legacy candidate missing seller, link,
evidence, or a valid `checked_at`) makes export fail with
`invalid_input` naming the rows and writes no file — repair them
(`candidate edit` can supply the missing fields) and re-export before
any delete-all.
The export is read as one consistent snapshot transaction, so a
concurrent session's changes are either wholly in or wholly out.
Without `--out`, the document is the `data` of the stdout envelope.
With `--out <path>`, the file contains the bare document and stdout
returns `{path, counts}`; an existing file is refused
(`output_exists`, exit 5) and left unchanged. This stdout/file shape
asymmetry is by design: `import` accepts both a file written by
`--out` and a captured stdout envelope.

`import` writes only into an empty store (exactly the auto-created
default list, no items, no candidate/decision or reserved rows).
Import applies the same record-time validation as the CLI: candidates
without seller, link, evidence, or a strict `checked_at` instant,
reasonless rejections, dangling references, and a
`chosen_candidate_id` that disagrees with the document's decisions
are all refused and nothing is written. Documents exported at
`schema_version: 1` (which contain no candidates) are migrated on
import. Emptiness is decided under
the import transaction's write lock, so a concurrent change in the gap
makes it refuse with `store_not_empty` (exit 5) and write nothing.
Malformed JSON, wrong shape, dangling references, invalid candidate,
decision, or reserved rows, duplicate IDs/names inside the file, or
two default lists are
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
tool-created backup files next to it, and store-scoped local Todero
sidecar state under `XDG_STATE_HOME` (without touching remote Todero
lists). Export files written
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

## Schema v2 migration

Opening a v1 store migrates it to schema 2 automatically (with the
usual pre-migration backup): candidates gain structured points,
evidence, delivery currency, condition/availability enums, an archive
flag, and observation history; decisions gain offer/product scope;
items gain `chosen_candidate_id`. A v1 `source` plus `link` becomes
one evidence entry, and free-text conditions become `unknown`. A few
legacy row shapes have no restorable mapping and abort the migration
before any change, with `invalid_input` naming the table, field, and
row IDs (database and backup intact): a candidate with no item, an
unpaired or invalid price, any delivery amount (v1 stored no delivery
currency), a decision with no item, no candidate, or no decision
value, or a rejection with no reason. Repair those rows under the v1
binary and its export/import path (fix or remove them in a v1 export,
re-import at v1), then open the store with the v2 binary. Legacy
candidates missing seller/link/evidence/`checked_at` do migrate, but
they read as stale (`checked_at_unknown`) and export refuses until
they are repaired with `candidate edit`.

## Schema v3 migration

Opening a v2 store migrates it to schema 3 automatically (with the
usual pre-migration backup): watches gain model/variant snapshots,
scheduling fields, and an alert generation, and the watch check-run,
observation, and notification history tables are created empty.
Loose legacy watch rows survive untouched; rows missing the fields a
real watch needs are simply never due.

## Not in this version

Receipt-email import, return/refund execution, warranty expiry
tracking, and confirmed-purchase reversal remain deferred (returned/kept
are record-keeping markers only). Optional two-way wishlist and
shopping-list sync with Todero (plus OAuth login and email checks) lives
in the separate `scripts/todero-list.mjs` helper while `wants` itself
stays local and network-free; order details are excluded from Todero
sync and SQLite `todero_mappings` remains reserved while sidecar sync
state lives in `XDG_STATE_HOME`. Purchase commands record local procedure only; live
Shop calls belong to the agent workflow in `references/purchase.md`. Price-watch checks and
product research happen in the agent workflow (see `SKILL.md` and
`references/research.md`) — the CLI itself makes no network calls
and runs no scheduler: `watch due` is evaluated when the agent's
automation next runs. There is no currency conversion, no
email/SMS notification, and no human-readable output mode or
Markdown/CSV export.

`invalid_transition` (exit 5): a purchase state or lifecycle guard refuses the action.

Purchase recording commands (all local, no Shop invocation):

| Command | Purpose |
| --- | --- |
| purchase prepare | Reserve accepted/chosen active items, refreshed catalog baseline and create UUID before checkout create. Requires `--candidate`, `--shop`, `--product-id`, `--variant-id`, `--price-minor`, `--currency`, `--country`, `--checked-at`; optional `--observation-id`, repeatable `--option`, `--quantity`, `--delivery-minor`, `--total-minor`, `--idempotency-key`, `--checkout-id`, `--continue-url`, `--mode`, and repeatable allowlisted `--line` JSON. |
| purchase show | Attempt, lines, approval history, events and exact provider references. |
| purchase list | Item history; optional `--state` filter. |
| purchase update | Attach immutable `--checkout-id`, patch supplied safe terms (`--continue-url`, `--provider-status`, `--mode`, `--price-minor`, `--delivery-minor`, `--total-minor`, `--currency`, `--address-id`, `--address-label`, `--delivery-option-id`, `--delivery-option-label`, `--delivery-date`, `--private-terms-digest`) or repeatable `--line-update` members; explicit `--clear-delivery`/`--clear-address`. Always voids approval, even identical values. Persist update `--idempotency-key` before an external update. |
| purchase preflight | Candidate `--status` supported/unsupported, optional `--reason`, and canonical `--checked-at` for `--candidate`; no attempt needed. |
| purchase note | Append `--note` or `--checked-at` recheck / `--provider-status` / `--error-category`; `--user-requested` records read intent. |
| purchase abandon | Close prepared/approved locally with required `--reason`. |
| purchase expire | Record expiry with required `--reason` (plus `--evidence-category` and `--provider-error-code` after `completion_attempted`). |
| purchase fail | Record refusal with required `--reason` (plus `--evidence-category` and `--provider-error-code` after `completion_attempted`). |

Purchase timestamps are canonical ISO instants such as `2026-11-14T12:00:00.000Z`.
Money is nonnegative safe integer minor units plus explicit uppercase currency.
Unknown delivery is null. Typed opaque provider IDs and complete URLs remain exact.

| Approval/outcome command | Gate and result |
| --- | --- |
| purchase approve | Ready agent checkout, complete terms, explicit `--utterance` and safe `--instrument-description` or `--instrument-brand` + `--instrument-last-digits` (2–4). Optional `--acknowledge-currency-mismatch`. Records one whole-checkout approval, valid for 15 minutes. |
| purchase void-approval | Required `--reason`; approved → prepared. |
| purchase begin-completion | Fresh `--checkout-id`, `--provider-status` ready_for_complete and independently recomputed `--terms-digest` must match the current approval. Generates/persists a distinct completion UUID (optional `--idempotency-key`) and records attempted state before one external send; persisted state never authorises another send. |
| purchase confirm | Exact `--checkout-id`, `--provider-status` completed, returned `--order-id`, `--source` complete/get; optional returned `--paid-total-minor`/`--currency`/`--permalink-url`. A get needs `--user-requested` plus a recorded completed recheck. Atomically marks all members purchased and stops watches. |
| purchase mark-unresolved | Required `--reason`; completion_attempted → unresolved. Outcome unknown, never a safe failure. |
| purchase close-unresolved | Required `--reason`, `--utterance` and `--accept-duplicate-risk`; warned decision → abandoned, preserving history. |

After completion_attempted, fail requires evidence-category complete_declined or
complete_validation_refused; expire requires complete_expired. Both require the
synchronous complete-call provider-error-code. Later reads never qualify.
`item purchase --order-ref` records a bounded exact manual reference only after
the user explicitly says they bought it. Attempted/unresolved and provider-confirmed
items refuse manual marking. Prepared/approved groups close locally; only the
explicitly reported item is marked purchased. Provider-confirmed reopen is refused.

## Purchase data and migration

Schema v4 adds attempts, fixed member lines, approvals, append-only events,
preflight metadata and manual order references; order_references is now typed.
Opening an older store creates a private pre-v4 migration backup. Older binaries
refuse v4 stores/exports with newer_schema. Restoring a pre-v4 backup/downgrading
loses subsequent purchase guards/history: first inspect open,
completion_attempted and unresolved attempts and warn of duplicate-charge risk.
No lossless downgrade exists. Explicit delete-all removes recovery history and
backups, never cancels a remote order; exports elsewhere survive.

File and stdout exports contain sensitive complete checkout/order links,
including opaque access tokens. Keep links out of chat except when giving the
continue_url to the user. Files use exclusive creation mode 0600 regardless of
umask; DB/sidecars/backups are owner-only. Redirected stdout permissions are the
caller's responsibility. Import checks all purchase relationships/history/proof,
retains original approval expiry and rebuilds open locks atomically.

Attempt views always expose identity/state/shop, checkout_id/continue_url,
price/delivery/total `{amount_minor,currency}` or null, safe address/delivery
fields, keys, timestamps, lines, approval plus history, events, was_unresolved,
warning and canonical order_references. Pending states never assert purchase.
`item resume.purchase` carries open/latest attempts, approval expiry, checkout
link and confirmed references; buy_suggestion_allowed is false for open or
provider-confirmed purchases. Watch views/notifications carry current open
purchase state and an unknown-outcome warning where relevant.

Additional prepare --line JSON fields: item_ref, candidate_ref, product_id,
variant_id, selected_options (ordered name/label pairs), quantity, checked_at,
observation_id, price_minor, currency, nullable checkout_unit_minor,
checkout_line_minor, attributable_total_minor. Unknown fields are refused.
All additional members must belong to the same merchant; no implicit acceptance.
An omitted observation-id uses the accepted candidate's current identity, while
an explicitly supplied identity must match exactly. Fresh agent context and
remote ID/seller/stock verification remain mandatory.

Update --line-update permits only id (existing local member), shop_line_id,
quantity and returned checkout_unit_minor/checkout_line_minor/
attributable_total_minor. It never changes member/candidate/variant identity.
Address input is only address-id/address-label; full address/instrument objects
are unsupported. UUIDs are canonical, money and quantities safe integers,
text bounded; credential-like human prose is refused without echo. Typed exact
provider IDs/URLs/manual references are exempt from token/PAN heuristics.
PAN checking covers Luhn-valid bounded 13–19 contiguous digits or four-digit
space/hyphen groups with a final 1–4 digits, using Visa (13/16/19), Mastercard
(16), Amex (15), Discover (16/19), JCB (16–19), Diners (14) and their documented
IIN ranges in `src/purchase-records.mjs`. Arbitrary order-number separators are
never collapsed. These checks cannot recognize every secret/address.

Create, update and completion UUIDs belong to distinct operations. Begin-completion
persists completion_idempotency_key before the one allowed external send; copying
the key after a restart never authorises a replay. Purchase/preflight clocks cannot
precede recorded history, and checked-at cannot be future-dated. Seller display
labels may differ from shop domain; grouped candidates need the same recorded
seller and the agent separately verifies their exact shared domain.
