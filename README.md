# OpenClaw Shopping

Keep a wishlist in the chat where you thought of the item. Tell OpenClaw what matters, compare offers when you're ready, and keep the return date alongside the order.

> **You** · Save a “Pocket field notebook” with a £12 budget. I want a navy cover and dotted pages.
>
> **You, in a fresh chat** · What budget and cover or page details did I save for the Pocket field notebook?
>
> **OpenClaw** · Target budget: £12.00. Navy cover, dotted pages.

The reply above came from a live OpenClaw gateway reading the saved record in a new session. The demo used a private test database. [Run the same check](references/live-verification.md) · [See the live test result](examples/live-gateway.json)

## What to ask

| When | Try asking |
| --- | --- |
| Comparing offers | “Compare the two notebooks I shortlisted. Include delivery to the UK and flag any shipping price you couldn't verify.” |
| Waiting for a better price | “Watch the dotted notebook and tell me if the delivered price drops below £10.” |
| Recording a purchase elsewhere | “I bought the notebook at Paper Corner. Save receipt DEMO-NB-1042 and the 12 December return deadline.” |
| Remembering a return | “Remind me in this chat three days before the return deadline.” |

Saving an item leaves research and price watches off until you ask. Supported purchases use Shopify's Shop CLI and require your approval. The shopping records live in a local SQLite database. Your configured chat, model and any services used for research or checkout receive the information needed for their part.

[Install from a local package](references/catalogue-install.md) · [Live verification](references/live-verification.md) · [Worked CLI examples](references/examples.md)

## Which notebook actually fits?

For the notebook above, OpenClaw compared two real A6 pads from Cult Pens. The £3.60 wirebound pad had dotted pages in black or orange. The £1.89 black head-stapled pad came lined or squared. Both fit the item budget. Neither offered the requested navy cover, and the comparison left the delivered totals unknown. These were UK prices observed on 29 November 2026. [Wirebound A6](https://cultpens.com/products/rhodia-classic-wirebound-notepad-a6-105-x-148) · [Head-stapled No. 13](https://cultpens.com/products/rhodia-head-stapled-notepad-no-13-a6-105-x-148-black)

## Where did I buy that?

A purchase made elsewhere can go into the same notebook as an online order. In a live gateway example, OpenClaw linked a manual receipt from the fictional retailer Paper Corner to the saved notebook. When asked for the return deadline, it answered **12 December 2026**. The date was stored on the order. The user could still decide whether to request a reminder.

## How it works

The JSON-only `wants` CLI runs on Node 22.5 or later and stores lists,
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
