# Order check document format

`wants order record-check <order-ref> (--input <path|-> | --input-json <json>) [--scheduled]`
records one agent-conducted delivery check. The CLI never contacts a
provider; the agent performs the live read and records only what the
provider actually supplied. Unknown fields anywhere refuse the whole
document and nothing is written.

```json
{
  "format": "openclaw-shopping-order-check",
  "format_version": 1,
  "checked_at": "2026-11-15T12:00:00.000Z",
  "outcome": "ok",
  "source": "shop",
  "order": {
    "order_ref": "123-1234567-1234567",
    "status": "shipped",
    "carrier": "FixturePost",
    "tracking_number": "FX123456789",
    "tracking_link": "https://example.invalid/track/FX123456789",
    "delivery_estimate": "2026-11-20",
    "delivery_estimate_text": "18-20 Nov",
    "return_deadline": "2026-12-20",
    "items": [{ "text": "Coat", "status": "shipped" }],
    "links": [{ "kind": "retailer_order", "url": "https://example.invalid/orders/1" }]
  }
}
```

Rules:

- `checked_at` is optional; when omitted the CLI stamps the current
  time. When supplied it must not be after now and not before the
  order's last recorded check.
- `outcome` is one of `ok`, `failed`, `auth_required`, `unsupported`.
  `order` is required for `ok` and must be absent or empty otherwise.
  A non-`ok` outcome preserves the stored status, estimate, deadline,
  estimate source, and estimate timestamp; only the last-checked
  summary (and the next poll time, when polling) advances.
- `source` names who was checked (for example `shop`, a carrier
  label). It is stored with the latest check and becomes
  `estimate_source` when the check supplies an estimate.
- Every `order` key is optional; absent means the provider did not
  supply it, never "cleared". Allowed keys: `order_ref`, `status`
  (`placed`, `shipped`, `partially_shipped`, `partially_delivered`,
  `delivered`, `cancelled`), `carrier`, `tracking_number`,
  `tracking_link`, `delivery_estimate` (`YYYY-MM-DD`; for a provider
  range record its latest day here and the verbatim range in
  `delivery_estimate_text`), `delivery_estimate_text`,
  `return_deadline` (`YYYY-MM-DD`), `amount_amount` +
  `amount_currency` (both strings, together), `retailer`, `items` (array of
  `{text, status?}`; replaces stored item lines wholesale), `links`
  (array of `{kind, url}` with kind in `product`, `retailer_order`,
  `returns`, `manufacturer`, `warranty_registration`).
- Identifier binding: an `ok` document must echo a stored identifier
  exactly — `order_ref` when one is stored, else `tracking_number`
  for tracking-only records. A mismatch, or a missing echo when a
  stored identifier exists, refuses the check and writes nothing.
  Copy identifiers and links exactly as the source returned them.
- URLs must be absolute `http`/`https` with no embedded credentials,
  control characters, or surrounding whitespace.
- Free text (item text, estimate text, retailer/carrier) passes the
  shared payment-card/credential guard; typed references, tracking
  numbers, and validated URLs are exempt. There are no address,
  payment, or raw-response fields to accept.
- A check never moves a `delivered` or `cancelled` order out of that
  status. When `status` is absent but `items` is present, the CLI
  derives it: all delivered → `delivered`, all shipped → `shipped`,
  some delivered → `partially_delivered`, some shipped →
  `partially_shipped`; empty or all-unknown items leave it unchanged.
- `--scheduled` marks an automation-tick check. Change notifications
  are queued only for scheduled checks on polling opt-in orders;
  on-demand checks return `changes` for the present user instead.
