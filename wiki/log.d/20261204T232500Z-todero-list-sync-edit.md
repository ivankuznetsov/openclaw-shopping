# Two-way Todero wishlist and shopping-list sync and editing

`scripts/todero-list.mjs` now discovers existing Todero wishlists and shopping
lists (`lists`, `pull`), performs deterministic three-way sync in place (`sync`,
`wishlist`, `shopping`), edits items directly across both stores (`add`, `edit`,
`remove`), and disconnects cleanly (`unlink`). Sync transfers only wishlist-safe
fields (`title`, safe public HTTPS `link`, `variant` on wishlists, `notes`) and
keeps private research, rejections, budgets, watches, checkout links, and orders
strictly local. Older snapshot-only Todero MCP servers retain the `save_list`
fallback.
