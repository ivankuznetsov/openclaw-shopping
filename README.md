# Shopping for OpenClaw

A local-first shopping companion inside the chat you already use. Save wishlists and shopping lists, compare real offers with product photos and checked prices, remember why you rejected alternatives, watch prices on request, track orders and return deadlines, and optionally sync your lists with Todero.

> **You** · I'm after a little navy notebook with dotted pages, about £12. Can you save that for later?
>
> **Later** · Wait, how much did I say I wanted to spend on the notebook?
>
> **OpenClaw** · You said about £12.

Every want, budget, note, comparison, and decision lives in a local SQLite database on your machine—no shopping account required.

## What you can do

- **Capture wants naturally** — Drop a product link, model name, or rough idea with an optional budget, must-haves, and preferences. Pick up the same research weeks later without repeating yourself.
- **Compare offers honestly** — See product photos, exact variants, checked timestamps, and source links side by side. Unknown postage stays explicitly unknown rather than assumed free, and rejected models stay out of future recommendations.
- **Act directly from product cards** — Open the exact variant at the retailer, prepare a merchant cart through the optional Shopify Shop CLI, or tap once to save to your Wishlist or Shopping list.
- **Watch prices on request** — Monitor an exact model or variant against a target price (with optional delivery included) and receive deduplicated alerts when an offer matches.
- **Track orders and return deadlines** — Record confirmed Shop purchases or manual orders from anywhere, check delivery progress, and set explicit reminders before your return window closes.
- **Share and sync lists optionally** — Forward a clean titles-only wishlist copy in chat, or connect **Todero** for shared web wishlists with gift reservations, private shopping lists, existing-list import, and two-way in-place editing.

## From a recommendation to your cart

![Telegram product card for an ASUS Zenbook with Buy, Add to cart, wishlist and shopping-list buttons](assets/telegram-shopping-actions.png)

When Shop covers a product, Shopping renders a native chat card with the selected variant, live price, photo, and action buttons:

- **Buy at retailer** and **Product details** open the exact merchant listing.
- **Add to cart** prepares a real merchant cart through the separate Shop CLI and shows the subtotal before you decide anything. In this live Telegram run, Shop confirmed one ASUS Zenbook S 14 at £1,114 with an **Open cart** link.
- **Add to wishlist** and **Add to shopping list** save the exact product link locally with a one-line confirmation and a **View** button.

## Honest comparisons with photos and checked prices

![Telegram product recommendation card for a Rhodia A6 wirebound notebook with price, checked date, and retailer button](assets/telegram-product-card.png)

Ask “Which would you get?” and OpenClaw compares live listings against your saved requirements and budget, labelling every price with its check date and source:

| Offer shown in chat | Fit against saved requirements |
| --- | --- |
| **Rhodia A6 wirebound · £3.60** | Black cover, dotted pages. Closest match for dot-grid sketching and planning; UK postage noted as unknown. |
| **Rhodia No. 13 head-stapled · £1.89** | Orange cover, slimmer top edge. Lined or squared paper rather than dotted. |

Verified against Cult Pens live UK listings: [Wirebound A6](https://cultpens.com/products/rhodia-classic-wirebound-notepad-a6-105-x-148?variant=43185211867379) · [Head-stapled No. 13](https://cultpens.com/products/rhodia-head-stapled-notepad-no-13-a6-105-x-148-orange?variant=43185207738611).

## Wishlists, forwarding, and optional Todero sync

![Telegram wishlist view showing saved items with Share and Share to Todero buttons](assets/telegram-wishlist-todero.png)

Tap **View wishlist** or ask “Show my wishlist” to see your saved items in private chat:

- **Share** prepares a clean, titles-only message in your own chat so you can review it and forward it yourself—no external account needed.
- **Share to Todero** (on a wishlist) or **Save to Todero** (on a shopping list) connects only when you choose Todero. It discovers and syncs with an existing Todero wishlist or shopping list if you already have one, or creates one (a shared web wishlist with gift reservations, or a private shopping list).
- **Pull and edit existing lists** — Browse existing wishlists and shopping lists in your Todero account, pull them into your local store, edit or remove items in place from chat, and merge changes two-way without creating duplicate items.
- **Disconnect cleanly** — Unlinking stops sync locally without deleting your local items or deleting/unsharing the published Todero list.

## Privacy and safety by design

- **Local-first storage:** Your lists, research candidates, rejected options, budgets, watches, and orders stay in a local SQLite database (`wants`) on your machine with export and confirmed delete-all controls.
- **Selective sync only:** When you opt in to Todero, only wishlist-safe fields (title, safe public HTTPS product link, variant on wishlists, and notes) sync. Budgets, candidate research, rejected decisions, price watches, checkout links, and personal order details stay strictly local.
- **Explicit consent for buying:** Save, shortlist, prepare checkout, approve, and confirm are separate steps. Shopping never places unattended purchases or stores payment credentials.
- **Multi-shopper separation:** One store belongs to one shopper. On shared gateways, give each shopper a separate agent, store, and credentials.

## Try it in your chat

- **Save for later** — “I'm after a little navy notebook with dotted pages, about £12. Can you save that for later?”
- **Compare with pictures** — “Can you show me those two Rhodia A6 pads with pictures? Which would you get?”
- **Watch a price** — “Watch this exact model and tell me when it drops below £120 delivered.”
- **Track returns** — “I bought the dotted one in the end. The shop gives me 14 days for returns. Can you remind me the day before?”
- **Sync with Todero** — “Pull my existing wishlist from Todero and update the espresso tamper note to 58.5mm walnut.”

## Install

Install from ClawHub with OpenClaw:

```sh
openclaw plugins install openclaw-shopping
openclaw skills info openclaw-shopping --agent main --json
```

Or install a reviewed local archive:

```sh
openclaw plugins install ./openclaw-shopping-0.1.0.tgz --force --accept-capabilities
```

### Requirements and optional integrations

- **Required:** Node.js `>=22.5` (zero third-party runtime dependencies; uses Node's built-in SQLite).
- **Optional — Shopify Shop CLI (`shop`):** Enables live Shopify catalogue search, cart creation, and checkout preparation. Without it, research continues with web tools.
- **Optional — Todero MCP:** Enables two-way wishlist and shopping-list sync, shared gift wishlists, and existing-list editing (wishlists and shopping lists only; non-shopping list types such as places are ignored). Automatically reuses existing OAuth credentials in priority order (`OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN`, shared Todero CLI credentials at `~/.config/todero/credentials.json` with automatic refresh, then plugin-stored OAuth tokens from `scripts/todero-list.mjs login`), checks email before first-time setup (`check-email` / `--email`), and supports an explicit free anonymous agent account (`--anonymous`).

## Verification and evidence

This bundle ships with reproducible verification guides ([catalogue install](references/catalogue-install.md), [live verification](references/live-verification.md)), recorded evidence ([live gateway](examples/live-gateway.json), [live Telegram](examples/live-telegram.json), [portable card](examples/product-card.json)), and runnable checks:

```sh
node --test
sh test/catalogue-bundle.sh
node scripts/verify-local-gateway.mjs --agent main --workspace "$AGENT_WORKSPACE" --examples
node scripts/verify-product-cards.mjs "$OPENCLAW_SOURCE"
node scripts/verify-local-todero.mjs http://127.0.0.1:PORT/mcp
```
