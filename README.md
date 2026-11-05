# openclaw-shopping

A local-first shopping companion skill for OpenClaw: research, remember,
compare and buy, with optional wishlist sharing to Todero.

The product direction is in [docs/product-brief.md](docs/product-brief.md)
(part A is this product; part C covers the optional Todero connection).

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
