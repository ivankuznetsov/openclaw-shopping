# OpenClaw Shopping

Keep a wishlist in chat. When you're ready to choose, see the products, what they cost and which one fits what you asked for.

> **You** · I'm after a little navy notebook with dotted pages, about £12. Can you save that for later?
>
> **Later** · Wait, how much did I say I wanted to spend on the notebook?
>
> **OpenClaw** · You said about £12.

That exchange happened in Telegram. Shopping saved the notebook and its budget locally. On the same gateway, a separate test also recovered the saved budget and preferences from a fresh conversation.

## From a recommendation to your cart

![Telegram product card for an ASUS Zenbook with Buy, Add to cart, wishlist and shopping-list buttons](assets/telegram-shopping-actions.png)

Tap **Add to cart** to prepare a merchant cart and see its total. In this
30 November 2026 example, Shop confirmed one Zenbook at £1,114. The shopper
could open the cart to review delivery and payment. **Add to wishlist** and
**Add to shopping list** save the exact product locally. Tap **View wishlist**
after saving or ask “Show my wishlist.” To share it, tap **Share**,
review the item names, then use Telegram’s **Forward** to choose a recipient.
The copy stays as it was when you shared it.

Want a synced list or a link you can send to a friend? **Share to Todero** on
the wishlist syncs your wishlist with Todero (using an existing Todero wishlist
if you already have one, or creating a free shared page) with wishlist-safe
details like titles, product links, variants, and notes while keeping budgets,
research, watches, and orders local. On a shopping list, **Save to Todero**
syncs a private shopping list and gives you a link to open it yourself. You can
also pull an existing wishlist or shopping list from Todero, edit its items in
place from chat, or disconnect sync without deleting either copy. The plugin
connects only when you choose Todero. To manage a shared wishlist, ask “Open my
wishlist in Todero.” Keep the private account link in your own chat. If several
people use one gateway, give each shopper a separate agent and shopping
database.

## “Which would you get?”

The shopper had spotted two Rhodia A6 pads at Cult Pens. They asked to see both with pictures. OpenClaw recommended the black wirebound pad because it had the dotted pages they wanted. It also pointed out that neither cover was navy.

| What showed up in chat | What mattered |
| --- | --- |
| **Rhodia A6 wirebound · £3.60** | Black cover, dotted pages. The closer match for someone who wants to sketch or plan on a dot grid. |
| **Rhodia No. 13 head-stapled · £1.89** | Orange cover and a slimmer top edge. The retailer offered lined or squared paper. |

The Telegram reply included both product photos and retailer links. The individual wirebound card also offered a **View at Cult Pens** button for the exact dotted variant. These are UK item prices checked on 29 November 2026. Postage and delivered totals were unknown. [View the wirebound notebook at Cult Pens](https://cultpens.com/products/rhodia-classic-wirebound-notepad-a6-105-x-148?variant=43185211867379) · [View the stapled notebook at Cult Pens](https://cultpens.com/products/rhodia-head-stapled-notepad-no-13-a6-105-x-148-orange?variant=43185207738611)

## Try it in your chat

- **Something to come back to** — “I'm after a little navy notebook with dotted pages, about £12. Can you save that for later?”
- **Help deciding** — “Can you show me those two with pictures? Which would you get?”
- **After buying elsewhere** — “I bought the dotted one in the end. The shop gives me 14 days for returns. Can you remind me the day before?”

In the live Telegram run, the shopper asked for a reminder in five minutes. One reminder appeared, and the shopper replied directly to it 83 seconds later.

Saving and comparing work without a shopping account. Your lists and receipts live in SQLite on your machine. Research uses your agent's web tools or the optional Shop skill. Your chat provider receives the replies. You choose when to start a price watch or set a reminder. Supported checkouts need the separate Shopify Shop CLI and your explicit approval.

## Try the local package

Install a reviewed bundle into your test profile and confirm the skill is available to your agent:

```sh
openclaw plugins install ./openclaw-shopping-0.1.0.tgz --force --accept-capabilities
openclaw skills info openclaw-shopping --agent main --json
```

The package includes the guides `references/catalogue-install.md` and `references/live-verification.md`, recorded results at `examples/live-gateway.json` and `examples/live-telegram.json`, and a portable product card at `examples/product-card.json`. Open these paths in the installed package or checkout. Use the install command shown by ClawHub once a public release is available.

## Reproduce the examples

From a checkout, use a local agent that shares the gateway workspace:

```sh
node scripts/verify-local-gateway.mjs --agent main --workspace "$AGENT_WORKSPACE" --examples
node scripts/verify-local-telegram.mjs plan --bot-username MyShoppingBot
node scripts/verify-product-cards.mjs "$OPENCLAW_SOURCE"
```

The gateway runner checks live retail prices and a fictional order in an isolated store. The Telegram runner checks the receiving chat separately. The card check exercises OpenClaw's channel renderers offline. In the checkout, `node --test` runs the local regression suite. The bundled `wants` CLI uses Node 22.5 or newer and supports export and deletion. Exports may include private order and checkout links.
