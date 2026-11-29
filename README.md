# openclaw-shopping

A local-first shopping companion skill for OpenClaw: research, remember,
compare and buy, with optional wishlist sharing to Todero.

The product direction is in [docs/product-brief.md](docs/product-brief.md)
(part A is this product; part C covers the optional Todero connection).

Current status: the JSON-only, stdlib Node >=22.5 `wants` CLI stores lists,
research candidates/history/decisions, shortlists, price watches, guarded
purchase-attempt records and after-purchase order tracking (delivery
estimates, opt-in polling, return-deadline reminders) in local SQLite
(schema v5). The OpenClaw agent follows
[the purchase workflow](references/purchase.md) and uses the optional external
Shop CLI for live supported checkouts. Wants never makes network calls or
handles payment credentials. Every purchase needs explicit user approval;
uncertain outcomes remain locked until a confirming requested read or warned
user closure. Todero sync remains deferred; order details are never synced.

Run `node bin/wants.mjs …` from this checkout. `node --test` runs offline local
recording and synthetic workflow tests; these do not establish live merchant,
UK delivery or arbitrary future agent behavior. MacOS/Node-floor/live smoke
coverage must be reported separately. Schema upgrades make private backups;
restoring an older backup loses later purchase/recovery protections. There is
no lossless downgrade. Exports contain private complete checkout/order links.

Boundaries that every change must respect:

- Works fully without Todero or any Todero account; connecting is a choice,
  never a prerequisite or a repeated prompt.
- Shopping records (lists, wants, research, decisions, watches, order
  references) live in a local structured store with deterministic CLI
  operations and portable export/delete.
- Reuses OpenClaw for conversation, input, tools and scheduling, and the
  Shopify Shop skill/CLI for supported catalogue, cart, checkout and orders;
  never copies payment logic or stores payment credentials.
- No unattended buying, proprietary catalogue, hosted storage requirement,
  automatic email ingestion, or dependence on Hive.
