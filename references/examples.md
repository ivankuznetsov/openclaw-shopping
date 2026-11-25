# Worked examples

Every command below runs verbatim, in order, against one store. Lines
annotated with an exit code intentionally fail with that code.

## 1. Specific product capture

```sh
wants item add "Sony WH-1000XM5 headphones" --kind specific --model WH-1000XM5 --variant black
wants item show "Sony WH-1000XM5 headphones"
```

## 2. Gift with recipient and firm-max budget

```sh
wants list create Gifts
wants item add "birthday present for Alex" --list Gifts --recipient Alex --budget-amount 70 --budget-currency GBP --budget-kind firm_max
```

## 3. Open-ended need with requirements

```sh
wants item add "compact espresso machine" --category kitchen --must "fits under the cupboard" --prefer "stainless steel" --avoid pods
```

## 4. Review outstanding wants and shortlist

```sh
wants item edit "Sony WH-1000XM5 headphones" --shortlist
wants item list
wants item list --shortlisted
```

## 5. Record a purchase made elsewhere

```sh
wants item purchase "Sony WH-1000XM5 headphones" --price 249 --currency GBP --where "local market"
wants item show "Sony WH-1000XM5 headphones"
```

## 6. Ambiguity, then recovery by exact title

```sh
wants item add "blue travel mug"
wants item add "red travel mug"
wants item archive "travel mug" # exits: 4
wants item archive "blue travel mug"
```

## 7. Research an item and compare offers

```sh
wants item add "wireless earbuds" --budget-amount 80 --budget-currency GBP --budget-kind firm_max --must "wireless charging"
wants item resume "wireless earbuds"
wants candidate add "wireless earbuds" --seller "Sound Shop" --link "https://example.invalid/earbuds-a" --checked-at "2026-11-05T10:00:00Z" --evidence "Sound Shop listing|https://example.invalid/earbuds-a" --model "Buds Pro" --variant black --condition new --price-amount 65 --price-currency GBP --delivery-amount 3 --delivery-currency GBP --availability in_stock --pro "wireless charging case"
wants candidate add "wireless earbuds" --seller "Euro Audio" --link "https://example.invalid/earbuds-b" --checked-at "2026-11-05T10:05:00Z" --evidence "Euro Audio listing|https://example.invalid/earbuds-b" --model "Buds Pro" --variant black --condition new --price-amount 59 --price-currency EUR
wants candidate compare "wireless earbuds"
wants candidate list "wireless earbuds"
```

## 8. Decisions: product scope, a refusal, then a reversal

Offer-scope decisions take a candidate ID (from `candidate list`,
`candidate compare`, or `item resume` output) via `--candidate`, so
they cannot be written here as fixed lines; product-scope decisions
work by model name. A rejection without a reason is refused.

```sh
wants decision add "wireless earbuds" --decision rejected --scope product --model "Buds Lite" --reason "case has no wireless charging"
wants decision add "wireless earbuds" --decision rejected --scope product --model "Buds Lite" # exits: 2
wants decision add "wireless earbuds" --decision accepted --scope product --model "Buds Lite"
wants decision list "wireless earbuds"
wants item resume "wireless earbuds"
```

## 9. Price watch: create, record a check, see the alert, pause

The candidate's evidence label (`shop`) is snapshotted into the
watch's `sources.include`, and the check document copies that exact
string as its `source` name — source names are copied verbatim from
`sources.include`, never paraphrased.

```sh
wants item add "Sony earbuds" --kind specific --model WF-1000XM5 --variant black --budget-amount 150 --budget-currency GBP
wants candidate add "Sony earbuds" --seller "Sound Shop" --link "https://example.invalid/earbuds-x" --checked-at "2026-11-05T10:00:00Z" --evidence "shop|https://example.invalid/earbuds-x" --model "WF-1000XM5" --variant black --condition new --price-amount 130 --price-currency GBP --availability in_stock
wants watch add "Sony earbuds" --target-amount 120 --include-shipping
wants watch record-check "Sony earbuds" --input-json '{"format":"openclaw-shopping-check","format_version":1,"sources":[{"source":"shop","outcome":"ok","offers":[{"seller":"Sound Shop","link":"https://example.invalid/earbuds-x","model":"WF-1000XM5","variant":"black","condition":"new","availability":"in_stock","price_amount":"115.00","price_currency":"GBP","delivery_amount":"5.00","total_amount":null}]}]}'
wants watch notifications
wants watch pause "Sony earbuds"
```

## 10. Export, then import into a fresh store

```sh
wants export --out shopping-export.json
wants --db fresh-store.sqlite3 import shopping-export.json
wants --db fresh-store.sqlite3 item list
```

## 11. Manual order record with tracking number and a return reminder

```sh
wants order add --retailer Amazon --tracking-number TBA123456789 --carrier Amazon --item "Sony WH-1000XM5 headphones" --return-deadline 2026-02-01
wants order show TBA123456789
wants order reminder-add TBA123456789 --destination "this conversation"
wants order reminder-list
```

## 12. Order status question with an on-demand refresh

The check document echoes the stored order reference exactly; the
agent relays the returned `changes` and `availability_notes`.

```sh
wants order add --retailer "Sound Shop" --provider shop --order-ref "SS-1001" --item "Sony earbuds"
wants order record-check "SS-1001" --input-json '{"format":"openclaw-shopping-order-check","format_version":1,"outcome":"ok","source":"shop","order":{"order_ref":"SS-1001","status":"shipped","delivery_estimate":"2026-01-10"}}'
wants order show "SS-1001"
wants order list
```

## Purchase assistance

The complete synthetic local purchase recording example, including explicit
approval, one attempted completion, unknown-outcome recovery and manual order
references, is in [purchase.md](purchase.md#executable-local-recording-example).
It runs under the examples harness with its named deterministic fixture; it
makes no real checkout. Live preparation and user approval remain separate from
these recording commands. File and stdout exports include private checkout links.
