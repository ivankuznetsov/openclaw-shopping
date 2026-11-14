# Purchase assistance

The visible stages are save → shortlist → prepare checkout → approve purchase →
confirmed order. `wants` records local procedure; the agent makes every live call
through the external Shop CLI. Shop is authoritative for eligibility, totals,
instruments and orders. Nothing in a local record proves a remote purchase.

## Deterministic private terms digest (version 1)

Use `references/private-terms-digest.mjs` on the saved **checkout object**, never
an envelope or LLM-written summary. Installed `shop checkout create/update
--schema` (UCP 2026-08-25) establishes input paths `line_items[].item.id`,
`quantity`, `fulfillment.methods[].destinations`, `selected_destination_id`,
`groups[].selected_option_id` and metadata idempotency UUIDs. Those input
schemas do not establish every returned price/delivery path. The following
response profile is illustrative and strictly checked by the helper. Verify
actual returned shape before enabling agent completion; unfamiliar fields or
missing required terms stop the digest and require merchant-link guidance.
Fixtures are not evidence of live merchant or GB coverage.

The projected object is `{version:1, checkout_id, status, currency, destinations,
selected_destination_id, lines, totals, delivery}`. Exact mapping:

| Projection | Checkout object paths |
| --- | --- |
| checkout_id / status / currency | id / status / currency (required) |
| destinations | fulfillment.methods[].destinations, full returned objects including every address field; missing optional array is null |
| selected_destination_id | fulfillment.methods[].selected_destination_id; missing optional value is null |
| lines | line_items[]: id; item.product_id (optional null); item.id as variant_id; item.selected_options (optional null); quantity; item.price as unit_price; totals[]; parent_id and item.quantity_unit (optional null) |
| totals | totals[] verbatim; each type/amount and optional display_text; required total entry; all returned subtotals, taxes, discounts and delivery entries retained |
| delivery | fulfillment.methods[]: id (optional null), type, line_item_ids, groups (optional null). Groups retain returned IDs, selected_option_id, options and dates verbatim. |

Line totals are required arrays. Selected option name/label pairs stay exact.
The supported group option fields are id, title, description, totals,
min_delivery_date, max_delivery_date, delivery_date. Unrecognized terms-bearing
root/line/item/fulfillment/group/option fields fail closed. Destinations retain
all keys to detect a changed street address behind the same saved ID. Checkout
status participates, so an approval digest requires ready_for_complete too.
Instruments, buyer/email, signals, attribution and next are excluded. Do not
store this projection or the full checkout in wants or chat.

Recursively sort object keys, preserve array order, exact strings and integer
amounts, then JSON.stringify without whitespace or newline and SHA-256 UTF-8
to lowercase hex. No trimming, Unicode or money normalization. The executable
helper prints only the digest and errors never print input values.

Private file recipe (agent shell, no live request in this example):

```sh
umask 077
terms_dir=$(mktemp -d)
chmod 700 "$terms_dir"
trap 'rm -rf -- "$terms_dir"' EXIT HUP INT TERM
# Save only the current returned checkout object privately to "$terms_dir/checkout.json".
# Use Shop-supported private file/stdin handling, never put a payload on argv.
node references/private-terms-digest.mjs "$terms_dir/checkout.json"
```

The separate safe-terms digest is `purchaseTermsDigest` in
`src/purchase-records.mjs`. Its canonical ordered tuple contains attached
checkout/shop; lines sorted by local line ID with local item/candidate IDs,
exact product/variant/Shop line IDs, options sorted by exact name then label,
condition, quantity, catalog price/currency and returned unit/line/attributable
totals; checkout price/delivery/total/currency/country; destination ID; selected
delivery option/date; current private digest; selected instrument brand/last
digits/description; currency mismatch acknowledgement. Unknowns are null.
SHA-256 of JSON.stringify(tuple), UTF-8, lowercase hex. This uses exact ISO
minor units, never the research 2dp conversion helpers.

Before begin-completion, construct `{attempt,lines,instrument}` by projecting a
**fresh checkout get** through the same allowlisted mapping, using local IDs
only for identity. Compute a new private digest from that read, use the exact
selected display and current acknowledgement, then compute the safe digest.
Do not substitute the stored approval digest. An identical read needs no local
update; any difference is recorded by update, which voids approval, followed by
review and new explicit consent. This Node-stdlib recipe can read that safe
projection privately:

```sh
node --input-type=module -e 'import fs from "node:fs"; import {purchaseTermsDigest} from "./src/purchase-records.mjs"; const {attempt,lines,instrument}=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); process.stdout.write(purchaseTermsDigest(attempt,lines,instrument)+"\n")' "$terms_dir/safe.json"
```

The CLI verifies recorded terms, not the fact that the agent fetched them or
obtained consent. Only explicit purchase confirmation counts; re-ask after
“ok” or “looks good”. The exact offered instrument remains transient for the
single Shop completion call. If lost, request new terms and approval.
