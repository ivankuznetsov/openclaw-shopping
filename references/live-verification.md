# Verify shopping through OpenClaw and Telegram

Run these checks from a checkout on the gateway host. They create named test records. The examples use a manual order, so they require no merchant account or purchase.

## Save and recall through a live gateway

Install the skill or bundle, then check that the target agent lists `openclaw-shopping` as eligible. Run the live gateway test with a new fixture in the agent workspace. It opens two independent sessions. The first saves a want with a budget and a note. The second receives the title and reads back the note. The runner checks the SQLite record as well as the reply.

```sh
node scripts/verify-local-gateway.mjs --agent main --workspace "$AGENT_WORKSPACE"
```

Set `AGENT_WORKSPACE` to the workspace used by the target agent. The runner accepts `--openclaw` and `--node` for installations where the gateway runs a different build from the shell command. The fixture is removed at the end of the run.

Pass `--examples` to repeat the public notebook comparison and the manual-order example below in two more sessions. The runner independently checks the saved variant and price against the retailer’s live UK storefront and verifies the fictional receipt, linked item, return deadline and absence of reminders in the store. A changed or withdrawn listing can make the example fail. The runner reads the public storefront without signing in. A four-session run on 29 November 2026 returned both independently verified prices and a linked manual order with polling off and no reminder. [Recorded gateway result](../examples/live-gateway.json)

On November 29, 2026, OpenClaw 2026.11.6 saved “Pocket field notebook” with a GBP 12.00 target and the note “navy cover, dotted pages.” A second session received only the item title and the demo store location. It returned “Target budget: £12.00. Navy cover, dotted pages.” That isolated gateway run is separate from the natural-language Telegram exchange in the README.

In an earlier demonstration a third live session recorded a manual order for the notebook using the fictional retailer Paper Corner and receipt DEMO-NB-1042. OpenClaw replied, “Your return deadline is **12 December 2026**.” A separate CLI read confirmed the link and date, with polling and reminders off. The repeatable runner chooses a return date two weeks from execution, so its recorded example has a different date.

The gateway also compared two real Cult Pens offers against the same note. On 29 November 2026 it saved two candidate records, both with source URLs and observation times. The £3.60 black wirebound variant had dotted paper. The £1.89 black head-stapled variant had lined or squared paper. Independent reads of the retailer’s variant data confirmed those prices and options. The store kept both postage and delivered total unknown. [Wirebound variants](https://cultpens.com/products/rhodia-classic-wirebound-notepad-a6-105-x-148.js) · [Head-stapled variants](https://cultpens.com/products/rhodia-head-stapled-notepad-no-13-a6-105-x-148-black.js)

## Verify delivery in your private Telegram chat

Use Telegram Desktop and your own OpenClaw bot. Replace `MyShoppingBot` below with its username. The planner prints a fresh `run` ID, three draft links and a `windowMarker`. Opening a link puts the prompt in the composer. You choose when to send it.

```sh
node scripts/verify-local-telegram.mjs plan --bot-username MyShoppingBot
```

1. Send the save prompt and wait for the bot to confirm the notebook and its budget.
2. Ask what you said you wanted to spend. The reply should recall £12. You can also ask to see two products with pictures before the order step.
3. Send the manual-order prompt with its sample paper receipt. Wait for the scheduling confirmation, then for a separate return reminder about five minutes later. Leave the conversation idle during the observation.
4. Wait at least 60 seconds after the reminder appears. Use Telegram’s **Reply** on that specific reminder and send the exact `windowMarker`. This gives the checker a timestamped end to the duplicate check.
5. From the bot chat menu, choose **Export chat history**, select JSON and include the dates of this run. Keep the export on your machine. Set `RUN_ID` from the plan and `BOT_ID` to the expected numeric bot account ID. For bots using BotFather tokens, the ID is the numeric part before the colon. The checker takes the ID alone.

```sh
node scripts/verify-local-telegram.mjs check --run "$RUN_ID" \
  --telegram-export "/path/to/single-chat/result.json" --bot-id "$BOT_ID"
```

Use a unique sample receipt and a fresh example wishlist entry each time. The run ID stays in the verifier. The shopper sees a normal item name and shop receipt. The checker compares the exported conversation with the linked local order, budget and reminder created during those turns. Use the same `--receipt` with plan and check if you choose your own sample receipt. Older runs using tagged prompts can be checked with `--protocol tagged`. A passing export shows the expected replies, exactly one unsolicited reminder after it was due, and the observation window. The output reports `telegram-desktop-export` and omits message bodies and chat identifiers. Use `--db` for a custom shopping database. Share the checker's result if you need a receipt. The export contains your private chat history.

If you observed the run yourself and have no export, record the count actually seen using `--observed-save --observed-recall --observed-reminders <count>`. This is labeled `operator-attestation`. Running `check` with only the run ID reports local progress. Missing evidence returns exit code 3.

OpenClaw's `automations show <id> --json` and `automations runs <id> --json` can help diagnose scheduling and delivery. Inspect just the matching job locally. Raw output may contain private destinations. When done, identify the sample order by its exact receipt and the linked item by ID. Remove only the records created by this test. For an interrupted run, cancel its outstanding reminder and remove its one-off schedule first.

On 29 November 2026 the real private Telegram run passed all three stages. The export contained one unsolicited reminder and the shopper’s native reply 83 seconds later. The local store recorded the claim and send. A redacted summary is in `examples/live-telegram.json`.

## Product cards

The live conversation requested pictures of two Rhodia A6 notebooks at Cult Pens. On 29 November 2026, Telegram Desktop displayed a recommendation for the black wirebound pad (£3.60) followed by an orange stapled pad (£1.89). Both had a product photo and a retailer link. A separate send of `examples/product-card.json` showed the black notebook photo, the unknown UK postage and a **View at Cult Pens** button opening the exact dot-grid variant.

To check how the same card renders across channels, use a built OpenClaw checkout. The verifier exercises Telegram and Slack up to their outbound transport, Discord’s renderer and OpenClaw’s plain-text fallback. Slack can display the image and button in separate messages.

```sh
node scripts/verify-product-cards.mjs "$OPENCLAW_SOURCE"
```

For the dated two-Rhodia example, the optional client check also reads a single-chat Telegram Desktop export. Send the question used for the live comparison (“I saw two Rhodia A6 pads at Cult Pens, a wirebound one and a stapled one. Can you show me both with pictures? Which would you get?”). The separate button example requires a send of `examples/product-card.json` in the same private chat. Supply the UTC start of that comparison in `COMPARISON_START`. The checker searches the next 30 minutes, including the start time.

```sh
node scripts/verify-product-cards.mjs "$OPENCLAW_SOURCE" \
  --telegram-export "$FILE" --bot-id "$BOT_ID" --since "$COMPARISON_START"
```

OpenClaw also ships an SDK contract-test harness and a managed Telegram Test Server lane. The latter uses a leased QA group and a separate TDLib client. The private-chat loop above exercises the gateway and bot you actually use. [Plugin SDK testing](https://docs.openclaw.ai/plugins/sdk-testing) · [Telegram QA lane](https://docs.openclaw.ai/concepts/qa-e2e-automation/channel-qa-reference#telegram-qa)


## Tapping the shopping controls

On 30 November 2026, a tap on **Add to cart** in the private Telegram bot
created a Shop cart at ZOZOZON for one ASUS Zenbook S 14 UX5406SA-QJ672W.
A separate `shop cart get` read returned the same variant, quantity one and
a GBP 1,114 subtotal. The bot sent an **Open cart** link. A later “Can you show me the grey Zenbook again?” produced a single native photo message with all four shopping actions and a product-details link. Tapping **Buy at ZOZOZON** opened the merchant checkout in Chromium. No order was placed.
The real **Add to wishlist** and **Add to shopping list** taps also saved the
orange and black Rhodia A6 notebooks in the corresponding local lists.

To repeat, start with an ordinary question about an available Shop variant
in the private bot. Confirm the initial photo has **Buy at the retailer**,
**Add to cart**, **Add to wishlist** and **Add to shopping list**. Tap a list
action and check `wants item list --list "Wishlist"` or `--list "Shopping list"`.
On another card tap **Add to cart**, compare the merchant cart line and
quantity with the selected variant, and stop at the checkout link. Keep
cart IDs, private continuation URLs, and chat exports out of shared receipts.

To check wishlist navigation, save an item from its card and tap **View
wishlist** on the confirmation. Compare the displayed titles with
`wants list titles Wishlist`. Tap **Share** and check that the
new message contains only the active item names and a heading. Stop there
when verifying; the shopper chooses the recipient in the Telegram client.

From a source checkout, run `node scripts/verify-local-todero.mjs http://127.0.0.1:PORT/mcp`
against a disposable local Todero server with its migrations applied. The check
creates an isolated shopping database and account, decodes the same list
buttons that OpenClaw sends to chat, reads the public wishlist signed out, and
opens the private shopping list as its owner. It also checks repeat taps and
the existing local **Share** action. Keep owner links out of shared receipts.

On 30 November 2026, the connector and OpenClaw’s bundled MCP client each
created an account against a local Todero server. In Chromium a signed-out
recipient opened the wishlist, reserved a gift, and released it. The owner
opened the private shopping list, then stopped sharing the wishlist. A fresh
signed-out browser could no longer read it.
