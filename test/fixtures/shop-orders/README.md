# Synthetic order-provider fixtures

Fictional provider results for offline tests only. IDs and links are
invented (`example.invalid`); nothing here is a live Shop or carrier
response. The driver in `test/order-workflow.test.mjs` projects each
fixture through the mapping documented in `references/orders.md` into an
`openclaw-shopping-order-check` document and feeds it to the real CLI.
These fixtures validate the recording contract and the workflow model,
not live Shop, carrier, or OpenClaw behaviour.
