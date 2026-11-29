# After-purchase order tracking (schema v5)

Added durable order tracking on the stacked v4 purchase base. Confirmed
Shop orders materialise an `orders` row inside the `purchase confirm`
transaction; manual purchases are recorded with `order add` (retailer
plus order reference, tracking number, or item text). Delivery checks
are agent-conducted and recorded through the strict
`openclaw-shopping-order-check` document with identifier binding and
per-field degradation (failed/auth_required/unsupported checks never
overwrite the last known estimate). Polling is opt-in per order at
~6h with delivered/cancelled/estimate+14d/no-estimate-30d stop rules;
scheduled checks queue deduplicated change notifications through the
two-phase delivery handoff. Return-deadline reminders are created
only by `order reminder-add`, store their own destination, reschedule
on deadline moves, auto-cancel on cancellation/returned/kept, and
deliver through an atomic claim with re-acknowledge/reclaim for
ambiguous outcomes. Orders, items, links, notifications, and
reminders round-trip through export/import; pre-v5 documents
materialize orders from confirmed references. Order details stay out
of every Todero sync shape. The CLI remains network-free; live Shop
order-read and OpenClaw reminder-schedule verification stays a manual
smoke (`references/smoke.md`, `wiki/gaps.md`).
