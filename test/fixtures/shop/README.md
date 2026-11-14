# Synthetic Shop fixtures

These are illustrative responses, never captured account or merchant payloads.
Input contracts were checked with installed `shop tools` and create/get/update,
catalog and order-search schemas on 2026-11-14. Installed Shop CLI/transaction
references establish envelopes, exact references, readiness and instrument
handling. The input schemas do not fully specify returned price/delivery/order
shapes; this fixture response profile must be verified before live agent
completion. No live coverage or UK shipping claim follows from these tests.

All shops, product/variant/checkout/order IDs, addresses, instruments and access
links are fictional. Address and credential sentinels let the tests prove that
only safe projections reach wants. Complete opaque checkout/order links are
intentionally private exportable records. Error category/refusal fixtures model
explicit synchronous complete-call evidence; a later read cannot supply it.
The test-only workflow driver simulates sends; no production Shop runner exists.
