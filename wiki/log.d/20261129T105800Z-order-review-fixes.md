# Order identity, history and notifications

Confirmed orders retain their provider and existing order reference through
manual edits and tracking-number matches. Manual records can still gain a
provider and reference.

A scheduled check that reports delivery and a changed return deadline can
deliver both alerts after polling stops. Correcting a terminal status
invalidates its queued notice, including a failed delivery awaiting retry.

Imported delivered orders with an unknown delivery time retain their
existing history boundary during updates. A recycled tracking number can
therefore be polled on the newer order and the store can be exported and
restored. An edit that would actually reopen the old order still checks the
tracking number for a collision.
