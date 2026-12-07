# Check document format (`watch record-check`)

One versioned JSON document records one agent-conducted check for one
watch. Supply it with exactly one of `--input <path>` (a file, or `-`
for stdin) or `--input-json <json>` (inline). The format is strict:
unknown fields anywhere are `invalid_input` and nothing is written.

```json
{"format":"openclaw-shopping-check","format_version":1,
 "sources":[{"source":"shop","outcome":"ok","offers":[
   {"seller":"Example Shop","link":"https://example.invalid/item",
    "model":"WH-1000XM5","variant":"black","condition":"new",
    "availability":"in_stock","price_amount":"115.00",
    "price_currency":"GBP","delivery_amount":"5.00",
    "total_amount":null}]},
  {"source":"example-retailer","outcome":"failed","offers":[]}]}
```

Fields:

- `format` must be `openclaw-shopping-check`; `format_version` must
  be `1`.
- `checked_at` (optional): omit it in the live workflow; the CLI
  stamps the current time. Whether supplied or stamped, the check
  time must be a valid 4-digit-year UTC instant, must not be after
  now, and must not be before the watch's last recorded check.
- `sources`: a non-empty array, source names unique (compared
  trimmed and lowercased, single-line text without control
  characters). Copy each `source` name verbatim from the watch's
  `sources.include` strings (see Copy rules below). Each source has
  an `outcome` of `ok`, `no_matching_offer`, or `failed`; `offers`
  must be empty unless the outcome is `ok`.
- Per offer: `seller` and `link` are required non-empty single-line
  strings without control characters and are stored verbatim — copy
  the seller name and link exactly. `price_amount` is a non-negative
  decimal string (at most 2 decimal places); `price_currency` is a
  3-letter string code. `delivery_amount` and `total_amount` are
  non-negative decimal strings or `null` (unknown / not stated,
  never coerced to zero).
- `model`, `variant`, `condition` are single-line strings without
  control characters, or `null`; `availability` is a single-line
  string or `null` (anything other than `in_stock`, `out_of_stock`,
  `preorder`, `backorder`, `unknown` is recorded as `unknown`).

Copy rules:

- Copy each `source` name verbatim from the watch's
  `sources.include` strings, exactly as shown in the
  `wants watch due` / `wants watch show` output. This is the same
  copy-exactly rule as model/variant below. Source eligibility and
  failing-streak coverage compare source names trimmed and
  lowercased, so a paraphrased channel or retailer name (for
  example writing `shop` when `include` holds a different string)
  makes every offer from that source `excluded` and the source
  never counts as covered. When `sources.include` is empty, any
  consistent source name is eligible.
- When a listing is the watch's exact product, copy the watch's
  `model` and `variant` strings from the `wants watch due` output
  into the offer exactly. When it is a different model or variant,
  record the listing's actual model and variant so the CLI records
  `model_mismatch` or `variant_mismatch`.
- `delivery_amount` and `total_amount` are amounts in
  `price_currency` only. When a source states delivery or a total in
  another currency, record that field as `null`; never convert.

The CLI records one check run plus one observation per offer from
non-failed sources, decides each offer's match verdict (exact model
and variant, condition in the watch's set, same currency, in stock,
source eligible, compared total at or below the target), advances
the schedule by one frequency interval, and returns any pending
notification it queued. A failed source contributes no observations.
