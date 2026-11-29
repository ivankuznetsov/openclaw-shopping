# Order tracking review fix pass 1

The default `order notifications` queue now applies the same eligibility
as `confirm-delivery` (current destination, polling on or terminal
exemption, no disposition), and newer truth supersedes `undelivered`
retries as well as `pending` rows. Paid totals are exact exponent-aware
text across confirm materialisation, the v5 migration, pre-v5 import
backfill, order writes/checks, and import validation, so a 1001 minor
KWD total stays `1.001`. Import screens order estimate/check sources,
notification destinations, and reminder destinations with the write-path
credential guard, and import item text allows the write-path 5000
characters. Record-check and add-merge validate the effective
retailer/tracking (and provider/reference) pair before writing;
add-merge keeps an explicitly supplied provider, reschedules/cancels
reminders on deadline/cancel changes, applies poll stop rules, and
reports `reminder_rescheduled`/`reminder_cancelled`.
`--clear-delivery-estimate` also clears the estimate text and
checked-at timestamp.
