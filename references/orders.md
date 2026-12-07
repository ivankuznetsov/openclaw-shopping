# After-purchase order tracking

The `wants` CLI keeps durable local order records and decides every
status, estimate, polling, notification, and reminder transition. It
never contacts Shop, a carrier, or OpenClaw itself: the agent performs
each live read and records the result. Nothing is ever invented — a
field the provider did not supply stays absent.

## Where records come from

- Confirmed Shop orders: `purchase confirm` materialises one tracking
  record per provider order in the same transaction (retailer = the
  attempt's shop, amount = the confirmed paid total, product link
  from the chosen candidate when already in hand). An unresolved or
  unconfirmed checkout creates no record.
- Manual records: `wants order add --retailer <name>` plus at least
  one of `--order-ref`, `--tracking-number`, `--item` (repeatable) or
  `--items-text`. A tracking number with carrier/retailer is enough.
  Manual records show `manually_tracked: true` in the same list as
  provider orders.
- Re-recording the same provider order reference (or the same
  retailer + tracking number while the earlier order is still open)
  updates the existing record in place and returns `created: false`;
  it never duplicates. Tracking numbers are compared trimmed and
  case-preserved.

## One live check

Read paths, in order of preference:

1. Shopify Shop orders (`provider: shop`): use the Shop skill/CLI
   order surface for the returned order ID (the same surface the
   purchase flow uses for order search/get; see
   `references/purchase.md`). The fields below are copied into the
   check document only when the surface actually returns them.
2. Carrier page: when a stored carrier + tracking number exists and
   the carrier exposes a readable tracking page, read that page.
   Carrier pages vary; record only what the page states.
3. Retailer order page otherwise.

Field mapping into the check document (`references/order-check-format.md`):

| Provider-supplied value | Check field |
|---|---|
| Order identifier | `order.order_ref` (echoed exactly as stored) |
| Fulfilment/delivery state | `order.status` (only the stored enum values) |
| Carrier name | `order.carrier` |
| Tracking number | `order.tracking_number` |
| Tracking page URL | `order.tracking_link` |
| Delivery day, or latest day of a range | `order.delivery_estimate` |
| Verbatim estimate range text | `order.delivery_estimate_text` |
| Stated last return day | `order.return_deadline` |
| Per-line titles and states | `order.items` as `{text, status?}` |
| Order/returns/support pages | `order.links` by kind |

Exact provider field paths are illustrative: the live Shop order-read
surface has not been verified from this repository (see
`wiki/gaps.md`). Copy identifiers and links exactly; never rephrase a
status into the enum unless the provider state clearly is that state.

Outcome mapping:

| What happened | `outcome` |
|---|---|
| Order read succeeded | `ok` |
| Transport error, timeout, provider error, blocked page | `failed` |
| Sign-in/session required before anything can be read | `auth_required` |
| Merchant/carrier exposes no order-status surface | `unsupported` |

After recording, relay `changes` and `availability_notes` verbatim.
The pinned degradation wordings are produced by the CLI:
`Tracking isn't available from <retailer>`, `Couldn't reach
<retailer> just now (last checked <time>); will retry`, `<retailer>
needs you to reconnect`, and `estimate not available`. Lead with the
degradation message whenever `tracking_state` is not `supported`, and
offer the stored retailer/carrier link (`tracking_link_out`).

## Polling and push notifications

Polling is per-order and opt-in only: `wants order start-polling
<order> --destination <current conversation>` (the same destination
price-watch alerts use). Cadence is about 6 hours. Polling stops at
delivered, cancelled, 14 days past the latest estimate, returned,
kept, or user stop (`wants order stop-polling`), and pauses after 30
days without a delivery estimate; an on-demand `record-check` still
works while paused, and `start-polling` restarts the 30-day clock.

The shared automation tick is the existing `openclaw-shopping price
watches` automation (find-or-create-or-re-enable under that exact
name; never a second one). Orders phase per tick:

1. `wants order due` (applies stop rules; returns due orders,
   stopped ids, and `reminders_due`).
2. Per due order: one live check → `wants order record-check
   --scheduled`.
3. `wants order notifications`: deliver each payload's `text` to its
   `destination`, then `wants order confirm-delivery <id>` or
   `wants order fail-delivery <id>`. The default queue includes
   `undelivered` rows for one retry per tick. Push kinds: shipped,
   estimate moved, delivered, cancelled, provider-changed return
   deadline — deduplicated, so an unchanged re-poll is silent.
4. `reminders_due`: deliver only through the reminder claim below.

Disable the shared automation only when no active/paused watch, no
poll-enabled order, both notification queues empty, and no pending
reminder remain. If the host cannot manage automations from a skill,
the manual setup step in `references/smoke.md` applies.

## Return-deadline reminders

Reminders are created only by `wants order reminder-add` on an
explicit user request — no other command ever creates one. Offset
mode fires at 09:00 UTC on `deadline - offset_days` (default 3);
`--at` sets an explicit instant. The reminder stores its own
`destination` from the requesting conversation. Offset reminders
reschedule automatically when the deadline moves and are cancelled
when it is cleared; explicit reminders do not move. Cancellation of
the order, or marking it returned/kept, cancels a pending reminder;
command results report `reminder_cancelled`/`reminder_rescheduled`
so the matching external schedule is updated in the same turn.

Delivery is claimed atomically by whichever runner fires first (the
one-off schedule named by `reminder-add`'s `schedule.name`, or the
shared tick's `reminders_due`):

1. `wants order reminder-claim <id>` — succeeds only when the
   reminder is pending, due, and the order is still eligible. It
   returns the freshly rendered `text`, `destination`, and an
   `idempotency_key` (the reminder id) for hosts that support one.
2. Send the claimed text to the claimed destination.
3. `wants order reminder-sent <id>` acknowledges the send.

No claim means no send: a stale schedule firing after a cancel or
reschedule fails the claim and sends nothing. If a send or its
acknowledgement is ambiguous (crash after send, lost ack), the
reminder stays visibly `claimed` in `wants order reminder-list`:
re-acknowledge with `reminder-sent` when the send is known to have
landed, or `wants order reminder-reclaim <id>` returns a claim older
than one tick cadence (6 hours) to `pending` when no send landed (if the
order is still eligible, recomputing `fire_at` for moved offset
deadlines). Only one active (`pending` or `claimed`) reminder is
permitted per order.
This gives at-most-once-as-acknowledged, at-least-once-after-reclaim
behaviour — never a claimed exactly-once guarantee. If the host has
no one-off schedules, rely on the shared tick and tell the user the
reminder can arrive up to one tick (~6 hours) late.

## Manual-record conversation pattern

"My Amazon order shipped, tracking is TBA123" → `wants order add
--retailer Amazon --tracking-number TBA123`, confirm back that the
record is manually tracked, and offer (once) polling or a return
reminder. Ask only for the missing minimum (retailer plus one of
order reference, tracking number, or a short item description).
