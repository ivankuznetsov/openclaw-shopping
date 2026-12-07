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
`item.quantity_unit`, when present, must match the UCP `2026-08-25` shape
(`unit`, `display_text`, optional integer `scale` 0–15 with `C62` requiring `0`,
and optional positive integer `increment`). The supported group option fields
are id, title, description, totals, min_delivery_date, max_delivery_date,
delivery_date. Unrecognized terms-bearing root/line/item/fulfillment/group/option
fields fail closed. Destinations retain all keys (bounded valid JSON only) to
detect a changed street address behind the same saved ID. Checkout status
participates, so an approval digest requires ready_for_complete too.
Instruments, buyer/email, signals, attribution and next are excluded. Do not
store this projection or the full checkout in wants or chat.

Recursively sort object keys, preserve array order, exact strings and integer
amounts, then JSON.stringify without whitespace or newline and SHA-256 UTF-8
to lowercase hex. No trimming, Unicode or money normalization. The executable
helper reads only a regular, non-symlink, owner-only (`0600`) valid UTF-8 file
up to 4 MiB, accepts `--` before a path starting with `-`, prints only the
digest, and never prints input values on error.

Private file recipe (agent shell, no live request in this example). Set
`WANTS_SKILL_DIR` to the absolute directory containing the installed shopping
skill’s `SKILL.md`, using the path from which the skill was loaded. Both recipes
resolve helpers from that directory and work from any current directory:

```sh
: "${WANTS_SKILL_DIR:?Set WANTS_SKILL_DIR to the absolute installed shopping skill directory}"
umask 077
terms_dir=$(mktemp -d)
chmod 700 "$terms_dir"
trap 'rm -rf -- "$terms_dir"' EXIT HUP INT TERM
# Save only the current returned checkout object privately to "$terms_dir/checkout.json".
# Use Shop-supported private file/stdin handling, never put a payload on argv.
node "$WANTS_SKILL_DIR/references/private-terms-digest.mjs" "$terms_dir/checkout.json"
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
projection privately. The JSON keys must be exactly `attempt`, `lines` and
`instrument`. Project these exact field names:

| Object | Fields |
| --- | --- |
| `attempt` | `checkout_id`, `shop`, `price_minor`, `delivery_minor`, `total_minor`, `currency`, `address_country`, `address_id`, `delivery_option_id`, `delivery_date`, `private_terms_digest` |
| Each entry in `lines` | `id`, `item_id`, `candidate_id`, `product_id`, `variant_id`, `shop_line_id`, `selected_options` (array of `{name,label}`), `condition`, `quantity`, `price_minor`, `currency`, `checkout_unit_minor`, `checkout_line_minor`, `attributable_total_minor` |
| `instrument` | `instrument_brand`, `instrument_last_digits`, `instrument_description`, `acknowledge_currency_mismatch` |

Use null for unknown fields and an explicit boolean for the acknowledgement.
These are persisted column names; project fresh values into them before hashing.

```sh
node --input-type=module -e 'import fs from "node:fs"; import {pathToFileURL} from "node:url"; const {purchaseTermsDigest}=await import(pathToFileURL(process.argv[1])); const {attempt,lines,instrument}=JSON.parse(fs.readFileSync(process.argv[2],"utf8")); process.stdout.write(purchaseTermsDigest(attempt,lines,instrument)+"\n")' "$WANTS_SKILL_DIR/src/purchase-records.mjs" "$terms_dir/safe.json"
```

The CLI verifies recorded terms, not the fact that the agent fetched them or
obtained consent. Only explicit purchase confirmation counts; re-ask after
“ok” or “looks good”. The exact offered instrument remains transient for the
single Shop completion call. If lost, request new terms and approval.

## Agent procedure

Read the installed [Shop skill](https://shop.com/SKILL.md), its
[CLI reference](https://shop.com/references/cli.md) and
[transaction rules](https://shop.com/references/transactions.md) before a live
purchase. Use `shop tools`, then each listed command's --schema/--help. These
references govern the external interface; wants never invokes Shop or a browser.
There is no local credential, eligibility or payment implementation.

### 1. Preflight and explicit context

Purchase assistance starts only on an explicit prepare/buy request. Saving,
shortlisting, research and anonymous refresh never require sign-in. Missing or
old Shop tools mean purchase assistance is unavailable: record unsupported
preflight with a reason and actual canonical checked-at, give the merchant link,
and offer a later explicit manual record. A fresh explicit preflight can replace
an unsupported outcome; do not re-promise a previously unsupported flow.
No Shop variant ID, merchant coverage, requires_escalation, or no supported
ready_for_complete path means manual handoff, never browser-automation purchase.

On auth_required, offer `shop account login --wait 0 --device-name "Shopping"`,
give the returned link/code privately, and pause purchase work. After the user
signs in, follow Shop's --wait flow, then resume. Never inspect environment,
token or credential values. Declining login leaves save/shortlist/research usable.

Currency: item budget → stored user preference → compatible Shop account
currency context → ask once. Country is separate: explicit destination → stored
preference → selected/preferred saved account address → ask once. A preferred
address supplies country, never an invented currency. No country is inferred
from currency. Supply both known values explicitly; UK/sterling means
`context:{address_country:"GB",currency:"GBP"}`, never US shorthand defaults.
GB context alone does not prove delivery: inspect catalog messages/context and
finally checkout messages before saying UK delivery is available.

### 2. Refresh immediately before reserving checkout

Resume the item and inspect any open/latest attempt first. If attempted or
unresolved, give its warning and stop the new-buy path. On “buy this one” for an
unaccepted candidate, record the user's explicit offer accepted decision first;
that chooses/shortlists but does not purchase. Never silently accept in prepare.

Call catalog get with exact captured product/variant IDs, selected name/label
pairs and explicit context. Use catalog lookup for a known ID/URL when needed,
or fresh search only when identity is missing. Re-verify exact variant,
condition, selected-option stock, seller/domain, price/currency and delivery
eligibility. Missing variant, out of stock or changed seller blocks preparation.
Product identity changes require research and explicit acceptance again.

Write through candidate add's re-record path with agent checked-at. Copy the
accepted candidate's seller, link, variant and condition verbatim, and supply
the entire refreshed price/delivery/availability observation: omitted volatile
fields reset to unknown. Candidate edit is a correction, not a refresh history.
A changed link records another unaccepted candidate; its snapshot cannot be
used with the old chosen candidate. Preserve observation identity and checked-at
from the returned candidate view when calling prepare.

Show the delta from the previous observation, including price, delivery, total
or currency changes. Obtain explicit changed-terms confirmation before creating
checkout. Final purchase approval is a separate later step. Unknown delivery
stays null, never zero. Research stores at most 2dp decimal text: a catalog
amount such as KWD 1.001 cannot be rounded. Record an unsupported precision
reason and give manual-buy guidance instead. Exact purchase comparisons use the
checked-in [SIX ISO 4217 exponents](https://www.six-group.com/en/products-services/financial-information/market-reference-data/data-standards.html).
Unknown exponents or unrepresentable firm-max text fail closed.

Never do FX or derive Shop totals. A same-currency firm maximum blocks outright,
without override. Checkout versus firm-max currency mismatch must be shown in
the final approval and acknowledged on that approval. Multi-item groups need
Shop-returned item-attributable totals for every firm maximum; if unavailable,
offer individually reviewable checkouts. Never allocate shipping/discounts.

### 3. Reserve locally, then create directly

One merchant checkout has one attempt, one approval and one completion, including
multiple items or quantity greater than one. Separate merchants have separate
attempts/approvals. Reserve with purchase prepare before the external write:
accepted candidates, exact product/variant/options, quantity, current observation
identity/time/catalog minor price/currency, country, and optionally extra --line
records. Member candidates must have the same recorded seller label; the agent must
separately verify their exact common seller.domain (labels need not equal
that domain). Every member gets an open lock; a second prepare names the existing
attempt. Membership is immutable once attached; line-update cannot change it.

Read the persisted create_idempotency_key, then call checkout create directly
(no cart) with exact IDs/quantities and `meta:{"idempotency-key":uuid}` where
supported. Keep the exact original arguments transiently for that operation.
Record only allowlisted returned checkout ID, complete continue_url, status,
money and minimal safe terms with purchase update. Never send a raw response to
wants. A lost create response is not purchase evidence: retain the reservation,
inspect state and stop if the original keyed operation cannot be recovered.
Never issue an unkeyed replacement. The attached checkout ID is immutable.

Show every returned warning, informational message and disclosure, including
referenced images/links. If chat cannot display a disclosure, use the returned
review UI. Always give the complete continue_url, including its query string,
even if agent completion is possible. Treat it as private. Preparing, opening
that link and reaching readiness are not purchase confirmations.

### 4. Only requested quantity/address corrections

Get current checkout first. Invalidate local approval and persist a distinct
update_idempotency_key through purchase update **before** the external update.
Copy only the returned checkout object, excluding response-root next and fetched
signals/attribution. Full-document updates replace arrays and objects: preserve
line IDs, unrelated fields, unknown extensions and empty objects/arrays; never
recalculate totals. Only change the requested quantity or saved address.
If using --patch, precede each positional line edit with the documented test on
`/line_items/N/id` using its returned line ID, not variant item.id.

For address fixes, read Shop account addresses. Prefer preferred_address_id
unless the user names another; copy that addresses[] entry unchanged into the
method's destinations[] and set selected_destination_id. Never invent/edit
address fields, copy buyer.email, or put full addresses in wants/chat. Record
only saved ID and a minimal label. Record returned terms afterwards; even a
value-identical local update voids approval. Over-budget or unavailable terms
can still be recorded so the old approval is voided, but cannot be approved.

Never auto-retry a write, regardless of transport retryable. A user-requested
replay of a keyed non-completion operation needs the unchanged original
arguments/key and current-state inspection. Lost original arguments mean stop
and report unknown; never reconstruct them. A retryable read may be retried
once, with no retry for non-retryable errors or throttled order search.

### 5. Explicit purchase approval

Fresh checkout get immediately precedes approval. Only ready_for_complete in
agent mode can be approved. Show all items/options/conditions, quantities,
merchant, returned unit/line price, delivery, taxes/discounts/total and currency,
selected delivery option/date when returned, saved-destination label, and safe
instrument labels. Show private address detail through Shop's review UI where
needed; never dump full addresses or instrument objects into chat or wants.

The user chooses one exact offered instrument and explicitly authorises these
current purchase terms. Re-ask after “ok” or “looks good”. Never select a preferred
card by default or interpret an account budget as consent. Compute the private
and safe digests as documented above; record purchase approve with the user's
utterance and display fields only. Retain the full chosen object transiently
for the imminent Shop call. Brand plus 2–4 returned last digits or a description
is permitted locally; credentials, full instruments and addresses are refused.

Any update/change to quantities, total, currency, delivery selection/date,
destination details (even behind the same ID), instrument selection or private
digest voids approval and requires fresh review/explicit confirmation. Approval
expires after 15 minutes: 14:59 is within the window, 15:00 is not. Future-dated
approval fails closed. A valid approval cannot be silently replaced or renewed;
void/update it first. After expiry, re-read, show terms and ask explicitly again.

### 6. One completion call

If terms may have changed, re-read first. Independently compute the fresh safe
digest from that read and the exact confirmed instrument display. Identical
terms need no update; changed terms require update and another approval.
Run purchase begin-completion with exact checkout ID, ready_for_complete and
the fresh digest. It generates/persists a distinct completion_idempotency_key
(or validates a supplied --idempotency-key) before any send. Copy that UUID to
Shop complete --idempotency-key; never reuse a create/update key for completion. Send the external completion only if this command succeeded
**in this invocation**. Its persistent attempted state never authorises a send or a replay, even with
that stored completion UUID.

Pass the entire exact offered instrument, preserving every field and extension;
Shop adds only root selected:true. Use Shop-supported stdin/@FILE for secrets,
a 0700 temporary directory and 0600 files with cleanup traps. Never print/log the
object or pass it inline on argv. Never reconstruct an instrument by ID, handler
or display. If the object is lost, stop and obtain fresh approval rather than
rebuilding it. Never send complete twice, even with the same UUID.

If local success output was lost, or a process restarted after attempted state,
mark unresolved and disclose uncertainty. This also applies to a crash before
any send: the conservative uncertainty prevents a duplicate if the crash had
actually happened after sending. No replacement checkout/purchase is recovery.

### 7. Handoff and outcomes

For requires_escalation/no ready path, record unsupported preflight and handoff
mode, give the exact continue_url and ask the user to finish there. Record no
approval-to-complete and do not mark purchased when a link is opened. Offer a
manual record only after the user explicitly says “I bought it”.
Before abandoning a handoff whose link was shown, get its exact checkout once.
If completed, tell the user and offer their explicit manual record instead of
abandonment. A failed/ambiguous read requires a duplicate-charge warning and
explicit user decision before local closure. Local abandonment never calls Shop
cancel and never proves a remote checkout cannot still be completed.

For agent completion, only status completed **and** an order confirms purchase.
Copy the exact returned order ID, attached checkout ID, shop, returned paid
minor total/currency and confirmation time. Copy permalink_url only if returned;
never build IDs/links or fall back to estimated money. A shared checkout's paid
total is a checkout total, not each item's paid amount. Purchase confirm writes
references for all members and atomically removes them from outstanding views,
stops active/paused watches and supersedes pending alert/failing notices.

A typed synchronous refusal from the complete call itself can close failed
(complete_declined or complete_validation_refused) or expired (complete_expired),
with its provider-error-code. Instrument gone, stock gone, changed total or
merchant expiry before sending can close prepared/approved; user decline or
abandon can close locally. Every terminal attempt refuses all state exits.
Timeout, transport failure, crash/lost response, completed without order,
non-completed after send or a failed recheck is unresolved instead. Say exactly:
“not confirmed, outcome unknown; do not buy again until checked”. Never turn a
later expired/failed read into synchronous refusal evidence. No spend request,
credential-in-browser purchase or browser fallback follows a failure/escalation.

### 8. User-requested reconciliation only

No polling or dedicated reconcile command. When the user asks, checkout get uses
the same merchant/exact attached ID. At most one retryable read retry. Append
purchase note with checked-at, safe status/error category and user-requested.
Only completed plus order confirms via source get and user-requested evidence.
Order search can corroborate, never confirm by itself; absence means out of view,
not non-existence. Failed/non-completed/no-order reads leave unresolved intact.
Never re-complete, recreate or substitute another purchase.

Alternatively, explain duplicate-charge risk and record the user's explicit
warned closure with purchase close-unresolved, reason, utterance and
accept-duplicate-risk. It closes abandoned, preserves was_unresolved/events,
and permits a later fresh request. Ordinary fail/expire/abandon cannot close
unresolved. Status/link/history/notes remain available throughout.

Manual item purchase (including --order-ref) requires the explicit user statement.
It refuses attempted/unresolved or any provider-confirmed order, even after
archive; provider-confirmed reopen is deferred. Prepared/approved groups close
abandoned atomically on a manual statement, but only the named item is marked
purchased. Archive, move and notes never release open locks. Item removal refuses
open history; terminal history can cascade on explicit permanent removal.

## Privacy, transfer and recovery limits

Store/export only typed references and safe terms, never raw Shop responses,
credentials, full instruments, full addresses, buyer/email or environment values.
Free-text checks supplement this minimisation; they cannot recognize every
secret/address or prove remote truth. Numeric and 3-7-7 manual order references
are exact typed references, not card-number prose. Private complete checkout and
order URLs may contain opaque access tokens and are deliberately preserved.

File **and stdout exports contain sensitive complete checkout/order links**.
Keep links out of chat except when giving the user the continue_url. File exports
are exclusively created 0600; store/sidecars/backups are owner-only. Permissions
on redirected stdout are the caller's responsibility. All purchase tables,
approvals/events and references round-trip with IDs and original expiry intact.
Import validates history/ownership/proof and reconstructs open locks. A newer
binary/store/export is refused by older binaries as newer_schema.

Schema v4 migrates forward with an automatic private pre-v4 backup. Restoring
that backup or downgrading discards subsequent attempts, approval and unknown-
outcome guards. Inspect open, completion_attempted and unresolved attempts and
warn about duplicate-charge risk first. There is no lossless downgrade.
Explicit global delete-all deletes this recovery history, database, sidecars and
backups; it does not cancel orders. Exports elsewhere remain. Never suggest
restore/delete as a way around an open attempt.

Watch alerts for open attempts must show their current state and unknown-outcome
warning where relevant. Resume before suggesting another purchase. Watches remain
agent-run checks; no unattended buying, target-price checkout, tracking, returns,
refund reversal or Todero sync is added.

## Executable local recording example

<!-- fixture: purchase-docs -->

This example is local recording only: **no Shop call or real order occurs**.
The examples harness seeds `purchase-docs`: Demo coat is saved with a refreshed
candidate at the deterministic ID below; Demo uncertain/confirmed/declined are
synthetic previously approved completion attempts; Demo expired/abandoned are
prepared checkouts. It fixes the clock to 2026-11-14T12:00:00.000Z and known seeds.
In a real session copy IDs, current observations and independently computed fresh
digests from actual results; never substitute these fixture references.
The fixed digest below corresponds only to this fixture's exact safe terms.

```sh
wants item resume "Demo coat"
wants purchase preflight "Demo coat" --candidate 01M7CYVGG052QQG6ZZ2GWZXRC7 --status supported --checked-at 2026-11-14T12:00:00.000Z
wants decision add "Demo coat" --candidate 01M7CYVGG052QQG6ZZ2GWZXRC7 --decision accepted
wants purchase prepare "Demo coat" --candidate 01M7CYVGG052QQG6ZZ2GWZXRC7 --shop fixture.example --product-id product-1 --variant-id variant-1 --checked-at 2026-11-14T12:00:00.000Z --price-minor 2000 --currency GBP --country GB
wants purchase update "Demo coat" --checkout-id demo-checkout --continue-url "https://fixture.example/checkout?token=synthetic&x=1" --provider-status ready_for_complete --total-minor 2000 --delivery-minor 0 --address-id home-id --address-label Home --private-terms-digest aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa --line-update '{"id":"01M7CYVGG0EBMSR8XHFEDCMH4B","shop_line_id":"demo-line","checkout_unit_minor":2000,"checkout_line_minor":2000}'
wants purchase approve "Demo coat" --utterance "Buy this coat for GBP 20 with my selected Visa ending 1234" --instrument-brand Visa --instrument-last-digits 1234
wants purchase void-approval "Demo coat" --reason "User asked to review again"
wants purchase approve "Demo coat" --utterance "Buy this coat for GBP 20 with my selected Visa ending 1234" --instrument-brand Visa --instrument-last-digits 1234
wants purchase begin-completion "Demo coat" --checkout-id demo-checkout --provider-status ready_for_complete --terms-digest 4f1b2434e27701751e75ba02ae1fd612dd1286adb3e8893ee2e2572539074178
wants purchase mark-unresolved "Demo coat" --reason "Synthetic lost response; no real completion sent"
wants purchase note "Demo coat" --note "User requested a read; fixture reports completed plus order" --checked-at 2026-11-14T12:00:00.000Z --provider-status completed --user-requested
wants purchase confirm "Demo coat" --checkout-id demo-checkout --provider-status completed --order-id fixture-order-1 --source get --user-requested --paid-total-minor 2000 --currency GBP --permalink-url "https://fixture.example/order?token=synthetic&x=1"
wants purchase show 01M7CYVGG0EBMSR8XHFEDCMH4A
wants purchase list "Demo coat" --state confirmed
wants item purchase "Demo coat" # exits: 5
wants purchase close-unresolved "Demo uncertain" --reason "User closes after warning" --utterance "I understand the duplicate-charge risk and want to close this attempt" --accept-duplicate-risk
wants purchase confirm "Demo confirmed" --checkout-id "checkout-Demo confirmed" --provider-status completed --order-id fixture-order-2 --source complete
wants purchase fail "Demo declined" --reason "Synchronous fixture complete refusal" --evidence-category complete_declined --provider-error-code instrument_declined
wants purchase expire "Demo expired" --reason "Merchant checkout expired before sending"
wants purchase abandon "Demo abandoned" --reason "User stopped before sending"
wants item add "Demo market purchase"
wants item purchase "Demo market purchase" --order-ref 123-1234567-1234567 --where "Local market"
wants info
wants export --out purchase-private-export.json
```

Tests exercise these local invocations verbatim and check intended Shop action
arguments against the captured input schema without executing Shop. They
validate the recording layer and a workflow model, not every future LLM action,
live payment acceptance, UK delivery, or any real order.
