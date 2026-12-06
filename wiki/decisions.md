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
  confused with Shopify's `shop`; wants records local procedure while Shop
  performs live purchase actions.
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
- 2026-11-06 — Foundation manual-only reopen clears purchase fields: every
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

- 2026-11-14 — Purchase procedure is durable local state; remote truth stays
  with Shop. The agent must fetch fresh exact options/terms, show disclosures,
  obtain explicit consent and copy the full offered instrument transiently.
  Local guards cannot prove those actions occurred. No unattended buying or
  browser/spend-request fallback is introduced.
- 2026-11-14 — One attempt/approval/completion describes one merchant checkout,
  with fixed item/candidate member lines and unique open memberships. Candidate
  seller display labels may differ from the exact Shop domain; agent verification
  establishes the domain, and grouping requires the same recorded seller.
- 2026-11-14 — Approval binds canonical safe terms, private terms digest, selected
  instrument display and currency mismatch acknowledgement for 15 minutes. Any
  local checkout update voids it, including identical values. Separate UUIDs are
  persisted before create/update/completion. An attempted state in a later process
  never authorises another completion; a crash before sending intentionally
  leaves conservative uncertainty too.
- 2026-11-14 — Unknown outcomes stay unresolved, never safe failures. Only
  completed+order for the attached checkout confirms; get confirmation requires
  a recorded user-requested read. A synchronous typed complete-call refusal
  can close attempted failed/expired; later reads cannot. Explicit warned closure
  abandons unresolved while retaining was_unresolved and acknowledgement history.
- 2026-11-14 — Confirmation atomically records exact order references for all
  members, purchases them, stops active/paused watches and supersedes pending
  alert/failing notices. Checkout paid totals are shared checkout totals, never
  invented per-item allocations. Provider-confirmed reopen/reversal is deferred.
- 2026-11-14 — Purchases use safe integer minor units and verified ISO exponents;
  research retains its shipped 2dp format. Unsupported exact catalog precision
  blocks purchase preparation with manual guidance. Firm maximums have no override
  and grouped budgets require returned attributable totals, never allocation/FX.
- 2026-11-14 — Typed minimal records replace raw response storage. Full addresses
  and instruments remain transient; private provider links remain exact and
  exportable. Import preserves original approvals, validates event/proof history
  and rebuilds locks rather than trusting open flags. Existing manual/reserved
  records gain no invented provider proof. Restoring pre-v4 backups or delete-all
  loses later guards/recovery history and is never a recovery-buy shortcut.
- 2026-11-25 — After-purchase tracking (schema v5): a separate
  `orders` table is the tracking record while `order_references`
  stays the purchase-confirmation record; delivery estimates and
  return deadlines are day-granular dates while checks/reminders are
  instants; push notifications are scheduled-check-only and
  deduplicated per transition; reminders are request-only local
  records delivered through an atomic claim (no exactly-once claim);
  order details are excluded from any Todero sync shape.
- 2026-12-05 — Todero sync state lives as store-scoped `0o600` sidecar
  files under `XDG_STATE_HOME/openclaw-shopping/todero` (`src/todero-state.mjs`,
  4 MiB cap, fail-loudly on corrupt/unreadable sync state rather than silently
  resetting baselines) while SQLite `todero_mappings` remains reserved. A
  per-store/kind exclusive `.lock` file serializes concurrent pulls, syncs,
  and mutations; `wants delete-all` cleans up only that store's local Todero
  sidecars under its exclusive lifecycle lease without touching remote Todero
  lists.
- 2026-12-05 — Additive, deduplicated Todero sync (`src/todero-sync.mjs`,
  `scripts/todero-list.mjs`): sync never deletes or archives existing Todero
  items (explicit remote removal uses `todero-list.mjs remove`, which deletes
  remotely first and requires exact matching). Outbound transfer enforces an
  allowlist of `title`, public HTTPS `link` (private hosts, IPv6/CGNAT/single-
  label hosts, credentialed `#hash` fragments, and tracking query parameters
  screened/stripped), `variant` (wishlists only), and `notes` across all four
  fields without destroying raw private local fields or screened non-empty
  remote fields. `external_id`-matched items without a local baseline (e.g.
  after `unlink`) resolve differing non-null fields by `updated_at`, and
  `external_id` is only rebound when newly linking or empty on remote so
  multiple stores do not ping-pong. Locally purchased items are never
  auto-reopened (`purchase_recorded_locally`).
- 2026-12-05 — Todero publishing & privacy controls: `add wishlist` creates
  private wishlists by default; "Share to Todero" only auto-publishes a list
  OpenClaw just created (or that is already shared) and returns
  `confirm_share` for pre-existing private Todero wishlists so the shopper
  explicitly confirms before making them public. Wishlist share requests fail
  closed (never falling back to private `owner_url`), shared shopping lists
  are rejected during common list resolution before any transfer, and
  `was_shared` persists monotonically across sync/pull/add/edit/remove so
  owner unshare decisions stay protected until renewed `--share`.
- 2026-12-05 — Shopping vs wishlist `done` semantics: `done` remote items are
  excluded from step-4 adoption and step-6 dedup on `shopping` lists so
  re-adding recurring groceries pushes a fresh active item, while `done`
  adoption is preserved on `wishlist` for received gifts. Shared product cards
  (`renderCard(..., { shared: true })`) use the public product `url` rather
  than a merchant `checkout_url`.
- 2026-12-06 — Todero OAuth credential reuse, email-check gate, and device
  login (`src/todero-state.mjs`, `scripts/todero-list.mjs`): credentials resolve
  in strict priority order (`OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN` -> owner-only
  origin-matching `${XDG_CONFIG_HOME:-~/.config}/todero/credentials.json` ->
  store-scoped `.oauth.json` -> local `.key`), with lock-serialized automatic
  refresh (60s window) via an injected network callback so `src/` remains
  strictly offline. Refresh failures (`invalid_grant`) fail closed with
  `login_required` instead of silently minting an anonymous `.key` (falling
  through from expired CLI credentials only to a valid plugin `.oauth.json` so
  `todero-list.mjs login` unblocks recovery). Pre-auth `check_account` gates
  first-time anonymous account creation whenever `--email` /
  `OPENCLAW_SHOPPING_TODERO_EMAIL` is supplied (unless `--anonymous` is set),
  returning structured `login_required` with a same-origin-validated device
  authorization link and saving pending `.device.json` (`0o600`) for
  `login --complete`; `create_account` returning `account_exists` deletes any
  newly created `.key` before failing with `login_required`.
