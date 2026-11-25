# Order tracking review fix pass 2

Order updates now validate retailer/tracking dedupe against the
effective post-update row (including its derived history state) at the
shared `updateOrder` point in `src/orders.mjs`, plus on `order add`
creation. A `record-check`, add-merge, `order edit`, or disposition
change that would reopen a history order while an open order holds
the recycled tracking number is refused as `invalid_input` naming the
conflicting order, and writes nothing. Updates that keep the order in
history remain allowed. This prevents two open orders sharing one
retailer/tracking-number key, which previously made whole-store
export fail as not importably restorable.
