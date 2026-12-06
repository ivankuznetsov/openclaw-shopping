# Additive, deduplicated Todero wishlist and shopping-list sync

Updated `src/todero-sync.mjs` and `scripts/todero-list.mjs` so syncing OpenClaw
wishlists and shopping lists into Todero is strictly additive and deduplicated:

- Removed automatic `remoteDeletes` during `sync` (`wishlist` / `shopping` /
  `sync`); existing Todero items are never archived or deleted by sync even when
  deleted or archived locally (explicit remote removal only occurs via
  `todero-list.mjs remove`).
- Strengthened deduplication in `planSync`: matches existing Todero items
  (active and done/received) by recorded `todero_id`/`external_id`, canonical
  normalized product URL (stripping tracking query params like `utm_*`/`_gsid`,
  `www.`, host case, trailing slashes, and fragments), and normalized title
  (case-, whitespace-, punctuation/em-dash-, and embedded-URL-insensitive),
  including when Todero already holds duplicate items.
- Preserved existing non-empty Todero fields (`title`, `link`, `variant`,
  `notes`, status) on first-time adoption, only filling missing (`null`) fields
  from OpenClaw via partial `upsert_list_item` payloads.
- Updated `resolveRemoteList` to automatically prefer a unique canonical
  `Wishlist` or `Shopping list` when multiple lists of that type exist in
  Todero, and scoped sync baselines strictly to the matched `remote.list_id`.
- Ensured valid public HTTPS product links always reach Todero (both natively
  via `upsert_list_item`, including public HTTPS URLs pasted in titles, and in
  legacy `save_list` snapshots while still omitting private checkout/auth URLs).
