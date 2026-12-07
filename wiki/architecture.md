# Architecture

Single-skill Node repository. An OpenClaw agent reads `SKILL.md`
(workflow/rules) and `references/` (CLI reference, runnable examples,
manual smoke), and drives the deterministic JSON-only `wants` CLI,
which is the only writer of a local versioned SQLite store.

Data flow: user -> OpenClaw agent -> `wants` (`bin/wants.mjs` ->
`src/cli.mjs` dispatch, where each `COMMANDS` registry entry carries
its own `handler` and execution `mode` — `no-store`, `delete-all`, or
`store` — and a once-built name→spec map backs lookup; `main()`
dispatches on `mode`, so `no-store` commands never probe SQLite or
touch a DB path, `delete-all` checks confirmation before filesystem
work and delegates to its exclusive lease, and only `store` commands
take the probe/lease/open path) -> per-store lifecycle lease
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
  todero_mappings. Schema v4 promotes order_references and adds purchase_attempts,
  fixed purchase_attempt_lines, purchase_approvals and append-only
  purchase_attempt_events; candidate preflight/current-observation identity and
  manual item order references are additive. A partial unique open-member index
  protects every item in a grouped checkout.
- `src/resolve.mjs` — item reference resolution: trimmed ULID, exact title,
  one combined substring tier (`ambiguous` changes nothing); list refs trim
  and fall back from ULID misses to exact `name_ci` so ULID-shaped list names
  stay addressable; null-prototype `PRIORITY_ORDER`. List, item, and candidate
  by-ID resolution share one private uppercase-first-then-original-case probe
  (fixed SQL per entity); each caller keeps its own errors and fallbacks.
- `src/validate.mjs` — single validation point (enums, safe-integer-bounded
  2dp money/quantities, strict calendar dates and round-trip-idempotent
  `0001`–`9999` UTC ISO-8601 instants, control-char/credential-free HTTP(S)
  URLs, control-char/zero-width-safe names and NUL-free optional text), shared
  by add/edit/purchase/import.
- `src/money.mjs` — preserves research's canonical 2dp BigInt text arithmetic
  with strict input guards and adds exact currency-exponent-aware purchase
  conversion/comparison (`validateExponentMoney`, `validateCurrencyMoney2dp`)
  using the checked-in SIX ISO List One metadata in `src/currency-exponents.json`.
  Unknown exponents/unrepresentable values fail; no rounding or FX. Order
  `amount_paid` uses exponent-aware text (2dp minimum, widened to the currency
  exponent) on write, check, confirm, migration, backfill, and import.
- `src/purchase-records.mjs` — shared field allowlists/validators, purchase
  state constants, shared event transition map and approval TTL, canonical
  safe-terms digest, original approval expiry,
  typed insert validation. Provider IDs/URLs/manual references stay exact;
  human prose gets bounded credential/PAN checks with safe errors, including
  card-number prefixes before pasted expiry/CVV digits. Item title references
  retain foundation matching; optional manual purchase locations retain
  blank-to-null clearing.
- `src/purchase-transfer.mjs` — nested purchase export/import, ownership,
  event-transition/approval/order-proof validation, original approval retention
  and reconstructed open locks. Current-schema documents require both purchase
  attempts and order-reference arrays; only older-schema migrations default missing
  collections to empty. Legacy order rows gain no invented proof.
- `src/commands.mjs` — list/item/candidate/decision commands and the
  snapshot-coherent compare/resume reads (shared evaluator:
  effective rejection, budget, compliance, staleness); writes run under
  `BEGIN IMMEDIATE`, and partial edits that preserve unspecified
  fields (budget, purchase) re-read and merge the current row inside
  that transaction so concurrent commits are not overwritten. Item
  purchase/archive (and list delete with archive-items) stop active/
  paused watches in the same transaction. Purchase commands reserve locally
  before Shop writes, attach immutable checkout IDs, bind one approval to the
  merchant checkout and allow one begin-completion. Separate persisted create,
  update and completion UUIDs identify separate intended writes. Any update
  voids approval. Completion attempts stay locked until completed+order proof,
  typed synchronous complete refusal or unresolved → warned user closure.
  Confirming a group atomically purchases all members and stops/supersedes
  watches/notices. Manual marking and removal cannot bypass open/uncertain
  history, and provider-confirmed purchases cannot be reopened.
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

Purchase data flow: OpenClaw agent → external Shop CLI (live operations) →
allowlisted safe local recording commands. Wants never parses Shop response
bodies, invokes Shop/browser tools, or implements payment/eligibility. One
merchant attempt may include several items/quantities; each item has at most one
open member. Attempt states are prepared, approved, completion_attempted,
unresolved, confirmed, failed, abandoned, expired. The last four are terminal;
notes remain appendable. Attempted/unresolved warn “not confirmed, outcome
unknown; do not buy again until checked”. Resume exposes open/latest attempts,
original approval expiry and exact references; compare suppresses buy suggestions
for inactive/open/confirmed items.

`references/private-terms-digest.mjs` is an agent-side, stdlib private-file helper,
outside the wants CLI. It projects a strict versioned checkout response profile,
including complete destinations transiently, hashes recursively sorted JSON,
and outputs only a digest. Stored data has at most saved address ID/label and
instrument display. The response profile is illustrative until live-verified.

Store connections retain a restrictive creation umask until close, secure
existing DB/sidecars/backups and refuse if that fails. New migration backups
and exclusive file exports are 0600. Stdout export permissions belong to the
caller. Exports intentionally contain private complete checkout/order links.
Export is one snapshot; import validates all relationships before its locked
single transaction and checks emptiness against every purchase table.
Delete-all removes DB/sidecars/backups without opening SQLite, including purchase
recovery history; it never cancels remote orders.

Each CLI invocation captures one canonical timestamp for its reads and writes,
so purchase row, approval and event timestamps agree under the production clock.
Deterministic tests cover illegal state/action combinations without mutation,
confirmation evidence, the exact re-approval expiry boundary, independent import
refusal guards and CLI currency-exponent validation. A real-clock purchase
prepare/approve/begin/confirm/export/delete/import test covers restorable history.
Installed purchase digest recipes resolve helpers from `WANTS_SKILL_DIR`, the
absolute directory containing the loaded skill, including symlink installations.

- `src/orders.mjs` — after-purchase tracking (schema v5): durable
  `orders` records (separate from purchase-confirmation
  `order_references`) with plain-text items, typed links, a
  latest-check summary on the order row (no check-history table),
  strict `openclaw-shopping-order-check` recording with identifier
  binding, per-order ~6h polling with stop rules, deduplicated
  change notifications through the two-phase delivery handoff, and
  request-only return-deadline reminders with an atomic pre-send
  claim. `purchase confirm` materialises the order row in its
  transaction. Its provider and existing order reference stay attached to the
  confirmed order when later edits or tracking matches update its details.
  A scheduled delivery check can report both delivery and a changed return
  deadline after polling stops. Correcting the status invalidates stale
  terminal alerts before delivery or retry. Retailer/tracking dedupe is judged on the effective
  post-update row at the shared order-update point, so an update that
  reopens a history order is refused when an open order already holds
  the recycled key. Imported delivered rows with an unknown delivery time
  keep their original `updated_at` as the start of the 30-day window until
  the order leaves that state. Polling and repeated status updates therefore
  preserve the history boundary. `src/order-records.mjs` holds shared enums and the
  derived history rule; `src/order-transfer.mjs` holds the export
  storage form, typed document validation, import, and the pre-v5
  backfill shared with the v5 migration. The CLI stays network-free;
  the agent performs each live check per `references/orders.md`.

### Live shopping verification

`scripts/verify-local-gateway.mjs` uses distinct sessions on the local gateway to save and recall a tagged fixture. It checks the SQLite record independently. The optional `--examples` run also checks a fictional order and two UK retailer variants against their current storefront prices. `scripts/verify-local-telegram.mjs` generates prompts for a private bot chat and matches a natural shopping conversation to the linked order and reminder times in a private Telegram Desktop export. Product offers use the shared OpenClaw message presentation with a sourced photo, caption and retailer URL. The channel smoke checks the compiled Telegram, Slack and Discord adapters and the plain-text fallback. The two checks and their usage are documented in `references/live-verification.md`.

The optional `scripts/recommendation-card.mjs` adapter looks up retailer URLs with Shop, requiring an exact variant or a confirmed selection. Product recommendations use `bin/shopping-card.mjs` to render Shop variants or source-checked web offers into portable OpenClaw buttons. Wishlist and shopping-list taps save exact links atomically with `wants card save`. The external Shop CLI owns cart state. Each cart button carries a request key for replay of that tap.

List-button saves produce a one-line receipt with a View button. `scripts/shopping-list.mjs` uses `wants list titles` for private list views and forwardable, titles-only snapshots. Both go to the requesting shopper. Telegram handles forwarding.

An explicit Todero action runs `scripts/todero-list.mjs` against the Todero
MCP endpoint. Credential resolution in `src/todero-state.mjs` follows strict
priority: `OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN`, shared Todero CLI OAuth
credentials at `${XDG_CONFIG_HOME:-~/.config}/todero/credentials.json` (when
owner-only `0o600` and matching endpoint origin), plugin-stored OAuth
credentials (`<prefix><context>.oauth.json`), and finally a store-scoped local
anonymous `.key` file. Expiring OAuth tokens (within 60s) refresh automatically
via an injected token-refresh callback serialized under a store-scoped lock and
atomically rewrite the credential file (`0o600`), failing closed with
`login_required` on `invalid_grant` rather than creating an anonymous key; all
OAuth sources share `"oauth-account:" + accountId` as their sync receipt
principal. `scripts/todero-list.mjs` also provides pre-auth `check-email <email>`
(calling MCP `check_account` without an `Authorization` header), OAuth 2.0
Device Authorization Grant `login [--scopes ...] [--no-wait] [--complete]`
(discovering endpoints from `/.well-known/oauth-authorization-server` with
same-origin checks and storing pending flows in `0o600` `.device.json`), and an
email-check gate (`--email` / `OPENCLAW_SHOPPING_TODERO_EMAIL`, opt-out via
`--anonymous`) that refuses anonymous `.key` creation for registered emails and
cleans up any newly created `.key` if `create_account` returns `account_exists`.
When the server advertises sync tools (`list_lists`, `get_list`,
`create_list`, `share_list`, `upsert_list_item`, `delete_list_item`), the
connector discovers existing wishlists or shopping lists (reusing a sole list
or a unique canonical `Wishlist`/`Shopping list` before asking for `--list-id`,
and creating one only when zero lists of that type exist; requiring explicit
`confirm_share` confirmation before publishing a pre-existing private wishlist;
failing closed on wishlist sharing and on any shared shopping list), pulls
existing Todero items into local `wants`, runs deterministic additive
deduplicated merges via `src/todero-sync.mjs` (matching by
`todero_id`/`external_id`, canonical product URL stripping tracking params/host
case/trailing slash, and punctuation/URL-normalized title with URL and wishlist
variant compatibility; excluding `done` remote items on shopping lists while
retaining `done` adoption on wishlists for received gifts; preserving existing
non-empty Todero fields including screened raw fields on first-time adoption
and filling only missing fields; resolving `external_id`-matched post-unlink
edits by `updated_at`; never archiving or deleting existing Todero items during
`sync`; never reopening locally purchased items), and supports explicit
in-place `add`/`edit`/`remove`/`unlink` operations (with `edit` patching only
supplied flags and `remove` mutating Todero before local store with exact-match
resolution) keyed by stable local-to-Todero mappings stored per `(db, endpoint,
account, kind)` in `src/todero-state.mjs` (`0o600` store-prefixed state files
under `XDG_STATE_HOME` up to 4 MiB, serialized by a per-store/kind `.lock` file
and cleaned up on `wants delete-all` without touching remote lists). Only
wishlist-safe fields (`title`, public HTTPS `link` with private hosts,
credentialed hashes, and tracking params screened/stripped, `variant` on
wishlists, and `notes`, all screened for private URLs and payment/secret
patterns) leave the local store; budgets, research candidates, rejected
decisions, watches, checkout links, and orders stay local. On older
snapshot-only MCP servers (or explicit JSON-RPC `-32601` on `tools/list`),
`wishlist` and `shopping` fall back to `save_list` while preserving safe public
HTTPS product links and omitting private URLs. Owner links for managing lists
stay private; local views and native forwarding never invoke this connector.
