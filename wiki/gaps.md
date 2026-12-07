# Wiki Gaps

| Area | Gap | Notes |
|------|-----|-------|
| Node floor | Real Node 22.5–22.12 runtime not exercised | Full suites passed on Linux with Node v26.2.0 and v22.23.1 (both flag-free probes). The exact floor binaries were unavailable. The flagged re-exec path is covered via the forced-reexec hook and injectable seams; a bare-`wants` smoke on an installed 22.5–22.12 would close this. Do not raise the >=22.5 floor silently. |
| Platforms | macOS unverified | Suite ran on Linux only. Code uses portable stdlib POSIX APIs (atomic mkdir, realpath, pid liveness); XDG path is mandated on both OSes. |
| Network isolation | Full suite not run network-isolated | `test/offline.test.mjs` passed under `unshare -rn`; the whole suite was not re-run in a network namespace. |
| Install story | Public registry install unverified | OpenClaw 2026.11.6 loaded the packed bundle and its eligible skill in a clean profile with only Node on its executable path. Public discovery and installation from a published release remain unverified. See `references/catalogue-install.md`. |
| OpenClaw loader | Coverage limited to the tested OpenClaw build | The skill was eligible for the main agent on OpenClaw 2026.11.6. Live gateway sessions saved and recalled a wishlist fixture and recorded its manual order. See `references/live-verification.md` for the repeatable checks. |
| Text matching | Simple Unicode lowercasing, not full case folding | List-name uniqueness and item reference/find matching both use JS `toLowerCase()` (Unicode-aware simple lowercasing); full case folding/normalization (e.g. ß→ss, accents) is not applied. |
| Research money | Candidate observations still support at most 2dp decimal text | Purchase comparisons use exact ISO minor units/exponents. A refreshed 3dp amount that cannot be represented exactly in research blocks preparation with unsupported/manual guidance; it is never rounded. |
| Lifecycle lock | Local POSIX filesystem assumed | Network filesystems or foreign-host leases count as live and can `busy` until manually cleared; an empty `.lifecycle` dir may remain after crashes. |
| Future features | Return/refund reversal and receipt import remain deferred | Order tracking ships in schema v5 (orders, checks, polling, reminders); order details are excluded from Todero sync and SQLite `todero_mappings` remains reserved while sidecar sync state lives in `XDG_STATE_HOME`. No unattended buying. |
| Order tracking | Live Shop order-read surface and carrier pages unverified | The check-document contract is fully tested offline with synthetic fixtures in test/fixtures/shop-orders/; provider field mappings in references/orders.md are illustrative until the manual smoke in references/smoke.md runs against a real order. |
| Order reminders | Coverage limited to one real account and host | A real one-off reached a personal Telegram chat on OpenClaw 2026.11.6. The private-chat test checks local claim/send state against a single-chat Telegram Desktop export. Other accounts and channel scheduler paths remain unverified. On hosts without one-off schedules a reminder can arrive up to one tick (~6h) late; the workflow discloses which path is in effect. |
| Price watches | Live OpenClaw smoke not run; automation API unverified | The watch CLI, matching, dedup, and delivery handoff are covered by deterministic tests (fake offers, injected clock, simulated notifier). The live smoke in `references/smoke.md` — including creating the shared `openclaw-shopping price watches` automation — was not run: the OpenClaw automation tool names could not be verified from this repo or the local (schema-mismatched) OpenClaw install, so `SKILL.md` uses the documented manual-setup fallback rather than inventing tool names. |
| Price watches | Sources snapshot reads candidate evidence labels | Schema v2 removed `candidate_offers.source`; a comparison's checked sources are its candidate evidence labels, so `watch add` snapshots those distinct labels into the watch's include list. |
| Purchase provider profile | Live response shapes/merchant and UK coverage unverified | Installed Shop tools and input schemas were inspected without account reads or writes. Synthetic account/catalog/checkout/order fixtures and the strict private digest response profile are illustrative. Live unknown terms-bearing shapes fail closed to merchant review/manual guidance. No actual checkout/order was created or signed-in OpenClaw smoke run. |
| Purchase workflow authority | Tests cannot certify arbitrary future LLM conduct | The local CLI enforces durable transitions, locks, approval binding/expiry and confirmation evidence structure. Actual freshness, seller/domain checks, every warning/disclosure, explicit consent, exact instrument copying and external single-send procedure remain agent duties. |
| Downgrade/recovery | No lossless pre-v4 downgrade | Restoring a pre-v4 backup or deleting the store loses subsequent purchase attempts/unknown outcomes and duplicate-charge guards. Inspect open/completion_attempted/unresolved attempts and warn the user first. Backups/deletion never cancel orders. |
| Privacy detection | Free-text screening cannot recognize every possible secret/address | Typed allowlists and minimal fields are the primary boundary. Private complete checkout/order URLs may contain opaque access tokens and intentionally survive export; redirected stdout export permissions belong to the caller. |

The product-card smoke checks Slack and Discord rendering locally. End-user delivery has been observed in Telegram Desktop.

Merchant support for creating a Shop cart varies. An available catalogue offer and a returned checkout link do not establish that the seller supports the cart API.

Web-only list callbacks identify the exact URL by its hash. If the original card is unavailable in a later session, the agent asks for the link. Shop buttons resolve the full variant ID through the provider.

A forwarded wishlist is a static copy. Changes to the local list do not update or recall a message that the shopper forwarded.

Two-way Todero wishlist and shopping-list sync, existing-list pull,
in-place item editing, CLI OAuth credential reuse/refresh, pre-auth
`check_account` gating, and OAuth device login are implemented in
`scripts/todero-list.mjs`, `src/todero-state.mjs`, and `src/todero-sync.mjs`
(keeping per-account sync baselines and plugin OAuth state in `XDG_STATE_HOME`
while SQLite `todero_mappings` remains reserved). Availability on the public
Todero domain depends on deploying Todero's updated MCP and OAuth endpoints.
