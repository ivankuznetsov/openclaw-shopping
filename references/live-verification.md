# Verify shopping through OpenClaw and Telegram

Run these checks from a checkout on the gateway host. They create named test records. The examples use a manual order, so they require no merchant account or purchase.

## Save and recall through a live gateway

Install the skill or bundle, then check that the target agent lists `openclaw-shopping` as eligible. Run the live gateway test with a new fixture in the agent workspace. It opens two independent sessions. The first saves a want with a budget and a note. The second receives the title and reads back the note. The runner checks the SQLite record as well as the reply.

```sh
node scripts/verify-local-gateway.mjs --agent main --workspace "$AGENT_WORKSPACE"
```

Set `AGENT_WORKSPACE` to the workspace used by the target agent. The runner accepts `--openclaw` and `--node` for installations where the gateway runs a different build from the shell command. The fixture is removed at the end of the run.

Pass `--examples` to repeat the public notebook comparison and the manual-order example below in two more sessions. The runner independently checks the saved variant and price against the retailer’s live UK storefront and verifies the fictional receipt, linked item, return deadline and absence of reminders in the store. A changed or withdrawn listing can make the example fail. The runner reads the public storefront without signing in. A four-session run on 29 November 2026 returned both independently verified prices and a linked manual order with polling off and no reminder. [Recorded gateway result](../examples/live-gateway.json)

On November 29, 2026, OpenClaw 2026.11.6 saved “Pocket field notebook” with a GBP 12.00 target and the note “navy cover, dotted pages.” A second session received only the item title and the demo store location. It returned “Target budget: £12.00. Navy cover, dotted pages.” The example in the README shortens the instructions used to select the test database.

A third live session recorded a manual order for the notebook using the fictional retailer Paper Corner and receipt DEMO-NB-1042. OpenClaw replied, “Your return deadline is **12 December 2026**.” A separate CLI read confirmed the order’s link to the notebook, the return date and that polling and reminders were off.

The gateway also compared two real Cult Pens offers against the same note. On 29 November 2026 it saved two candidate records, both with source URLs and observation times. The £3.60 black wirebound variant had dotted paper. The £1.89 black head-stapled variant had lined or squared paper. Independent reads of the retailer’s variant data confirmed those prices and options. The store kept both postage and delivered total unknown. [Wirebound variants](https://cultpens.com/products/rhodia-classic-wirebound-notepad-a6-105-x-148.js) · [Head-stapled variants](https://cultpens.com/products/rhodia-head-stapled-notepad-no-13-a6-105-x-148-black.js)

## Verify delivery in your private Telegram chat

Use Telegram Desktop and your own OpenClaw bot. Replace `MyShoppingBot` below with its username. The planner prints a fresh `run` ID, three draft links and a `windowMarker`. Opening a link puts the prompt in the composer. You choose when to send it.

```sh
node scripts/verify-local-telegram.mjs plan --bot-username MyShoppingBot
```

1. Send the save prompt and wait for the bot to confirm the tagged title.
2. Send the recall prompt and wait for the note you saved.
3. Send the manual-order prompt. Wait for the scheduling confirmation, then for a separate return reminder about five minutes later. Leave the conversation idle during the observation.
4. Wait at least 60 seconds after the reminder appears. Use Telegram’s **Reply** on that specific reminder and send the exact `windowMarker`. This gives the checker a timestamped end to the duplicate check.
5. From the bot chat menu, choose **Export chat history**, select JSON and include the dates of this run. Keep the export on your machine. Set `RUN_ID` from the plan and `BOT_ID` to the expected numeric bot account ID. For bots using BotFather tokens, the ID is the numeric part before the colon. The checker takes the ID alone.

```sh
node scripts/verify-local-telegram.mjs check --run "$RUN_ID" \
  --telegram-export "/path/to/single-chat/result.json" --bot-id "$BOT_ID"
```

The checker compares the exported bot conversation with the tagged local order and reminder. A passing export shows the expected replies, exactly one unsolicited reminder after it was due, and the observation window. The output reports `telegram-desktop-export` and omits message bodies and chat identifiers. Use `--db` for a custom shopping database. Share the checker's result if you need a receipt. The export contains your private chat history.

If you observed the run yourself and have no export, record the count actually seen using `--observed-save --observed-recall --observed-reminders <count>`. This is labeled `operator-attestation`. Running `check` with only the run ID reports local progress. Missing evidence returns exit code 3.

OpenClaw's `automations show <id> --json` and `automations runs <id> --json` can help diagnose scheduling and delivery. Inspect just the matching job locally. Raw output may contain private destinations. When done, remove the tagged test order and item. For an interrupted run, cancel its outstanding reminder and remove its one-off schedule first.

OpenClaw also ships an SDK contract-test harness and a managed Telegram Test Server lane. The latter uses a leased QA group and a separate TDLib client. The private-chat loop above exercises the gateway and bot you actually use. [Plugin SDK testing](https://docs.openclaw.ai/plugins/sdk-testing) · [Telegram QA lane](https://docs.openclaw.ai/concepts/qa-e2e-automation/channel-qa-reference#telegram-qa)
