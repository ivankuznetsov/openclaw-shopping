# Product Brief: OpenClaw Shopping Assistant + Todero
**Agreed direction · 4 November 2026**

## 1. Overview

Develop **two independent products with an optional integration**:

1. **OpenClaw Shopping Assistant:** a local-first shopping skill that researches products, remembers wants, compares offers, watches prices and assists with purchases.
2. **Todero:** a standalone lists application with native apps, sync, and specialised behaviour for to-do lists, shopping lists and wishlists.

The shopping assistant must work fully without Todero. Todero must work fully without OpenClaw.

**Connecting them is a choice—not a prerequisite, upgrade requirement or mandatory migration.**

---

# A. OpenClaw Shopping Assistant

## 2. Product promise

> Remember what I want, help me choose, find suitable offers, and help me follow through—inside the assistant I already use.

Users can keep their lists local permanently. They connect Todero only if they want its interface, cross-device access or shared wishlists.

“Local-first” refers to the assistant’s stored shopping records. Online research, model processing and commerce providers still involve external services.

## 3. Core experience

### Capture

Accept a product link, text, image or voice message through OpenClaw’s available capabilities.

Examples:

- “Save these headphones.”
- “I want a compact espresso machine eventually.”
- “Find a birthday present for Alex, around £70.”

Capture immediately with available information. Ask questions only when necessary for the next action.

Distinguish:

- **Specific product:** a particular model or variant.
- **Open-ended need:** a problem, category or gift request.

Saving an item does not automatically start price monitoring.

### Research and comparison

Research suitable products using the user’s requirements, preferences and budget.

Results should include:

- Exact model, variant and condition.
- Seller and product link.
- Price, currency and known delivery costs.
- Relevant advantages and disadvantages.
- Evidence sources and time checked.
- Material unknowns.

Remember rejected alternatives and their reasons. Don’t restart the same comparison in every conversation.

Say “best offer found among the sources checked”, not “cheapest anywhere” without sufficient evidence.

### Local wishlists

Support multiple named lists, priorities, notes, budgets and shortlists.

Users can:

- Add, edit, move, remove and archive items.
- Review outstanding wants.
- Recover previous research and decisions.
- Record purchases made elsewhere.
- Export and delete their data.

No Todero account is required.

### Price watching

Users explicitly choose what to watch:

> “Watch this exact model and tell me when it’s below £120 delivered.”

A watch records:

- Product and variant.
- Acceptable condition.
- Target price and currency.
- Whether shipping must be included.
- Sources, check frequency and optional expiry.
- Notification destination.

Checks use OpenClaw automations. Alerts must be deduplicated, pausable and easy to stop.

Unknown shipping costs must not be treated as zero. Failed checks must not become invented price observations.

### Purchase assistance

On request, refresh the selected product’s price and availability and prepare checkout through supported integrations.

Separate these actions clearly:

**Save → shortlist → prepare checkout → approve purchase → confirmed order.**

Only a confirmed provider order or an explicit manual purchase record marks something purchased. An uncertain checkout remains unresolved until reconciled; it must not trigger a duplicate order.

### After purchase

Where provider support exists:

- Track orders and delivery estimates.
- Retain order references.
- Record known return deadlines.
- Create requested reminders.
- Preserve useful product and warranty links.

Receipt-email import and return/refund execution are later capabilities, not initial dependencies.

## 4. Storage and architecture

Use existing OpenClaw capabilities rather than building another assistant platform.

| Component | Responsibility |
|---|---|
| OpenClaw | Conversation, supported input, tools and scheduling |
| Shopping companion skill | Workflow, research continuity and list management |
| Local structured store | Wants, candidates, decisions, watches and order references |
| Shopify Shop integration | Supported catalogue, cart, checkout and order operations |
| Web tools | Broader research and coverage gaps |
| Optional Todero connector | Selected-list sharing and synchronisation |

**Recommended implementation:** a small SQLite store with deterministic CLI operations and portable exports. This is a technical proposal, not a fixed product requirement.

General assistant memory can hold preferences. It should not be the only source of truth for transaction status.

Minimum stored entities:

- Lists and items with stable IDs.
- Requirements, preferences and budgets.
- Candidate offers with timestamps and sources.
- Accepted/rejected options and reasons.
- Watches and notification history.
- Provider order references and confirmed status.
- Optional mappings to Todero lists/items.

Do not store payment credentials in wishlist records.

## 5. Existing components to reuse

The earlier ClawHub review found:

- **[Shopify Shop](https://clawhub.ai/shopify/skills/shop):** official commerce integration; skill and CLI already present locally.
- **[Wishlist](https://clawhub.ai/ivangdavila/skills/wishlist):** useful local-list workflow reference, not a complete monitoring engine.
- **[Wishfinity](https://clawhub.ai/leebellon/skills/wishfinity):** alternative hosted wishlist integration, but not required for this product.

Reuse Shop rather than copying its payment logic. Validate account connection, UK coverage and supported purchase flows before promising them.

## 6. Initial scope

**Include:**

- Capture, local lists and persistent research.
- Product comparison.
- User-requested price watches.
- Purchase assistance through existing supported providers.
- Export, deletion and optional Todero integration.

**Exclude initially:**

- Unattended buying.
- Universal retailer coverage.
- A proprietary catalogue or payment system.
- A separate shopping app.
- Mandatory hosted storage.
- Automatic email ingestion.
- Dependence on Hive or Todero.

---

# B. Todero

## 7. Product promise

> A fast, native place for things to do, things to buy and things to wish for—with sync and sharing that fit each kind of list.

Todero is a human-facing product first. Agents are additional clients, not a requirement.

## 8. Platforms and access

The direction is:

- **Native Omarchy desktop app first.**
- **Native mobile apps** as part of the broader product.
- **Cross-device sync.**
- **Web access for shared lists**, so recipients need neither Omarchy nor OpenClaw.

Preserve existing data and useful hosted sharing while introducing native clients. Do not make a desktop rewrite require abandoning the current service.

Offline use is desirable; the sync model and implementation need a separate technical design.

## 9. List types

List types must change behaviour, not merely labels.

| Type | Main purpose | Proposed specialised functions |
|---|---|---|
| **To-do** | Finish actions | Completion, due dates, reminders, recurrence |
| **Shopping** | Buy practical items | Quantities, units, fast check-off, household collaboration |
| **Wishlist** | Save wants and coordinate gifts | Product links, variants, preferences, priorities, sharing and reservations |

Common capabilities include titles, notes, links, attachments, ordering and search.

Keep specialised controls out of unrelated list types. A wishlist item should not become an overdue task simply because it has remained unpurchased.

### Native interaction

Priorities:

- Fast launch and quick capture.
- Keyboard-first navigation on Omarchy.
- Native styling and clear focus states.
- Efficient touch interaction on mobile.
- Voice capture where supported.
- Clear offline, syncing and error states.

Becoming a bundled Omarchy app is a distribution ambition, not a requirement for usefulness.

## 10. Shared wishlists and gifting

A shared wishlist should allow another person to:

1. Open a web link.
2. Understand the requested product, variant and preferences.
3. Reserve a wish.
4. See which wishes are unavailable to other gift-givers.
5. Release a reservation or mark their gift purchased.

Support quantities where multiple gifts are appropriate.

**Reservation and purchase are different states.** Claiming a wish prevents duplicate gifting; it does not prove someone bought it.

Optional surprise mode should hide reservation information from the recipient. That protection must apply to APIs and agent access too—not just the screen.

The server must resolve simultaneous claims atomically. Offline clients cannot promise a successful reservation until the server confirms it.

These are target requirements; current reservation support has not yet been verified.

## 11. Agent access

Expose a supported interface for OpenClaw and other agents to use the same operations as the apps.

Potential capabilities:

- Read and manage authorised lists.
- Add items from conversation.
- Attach research or product links.
- Update quantities and completion.
- Share selected lists.
- Respect gifting visibility and reservation permissions.

A CLI/API can come first; MCP can be added where it improves compatibility. Agents should not bypass business rules by editing the database directly.

---

# C. Optional Connection

## 12. Integration principles

### Local-only is complete

The shopping assistant must never require a Todero connection for its core local functions.

Do not repeatedly prompt users to connect.

### Share selectively

Connecting an account does not upload everything.

The user chooses a particular list or item to share. Only agreed fields are transferred.

Private research, rejected products, payment information and personal order details stay private unless explicitly included.

### Define ownership clearly

- Local records remain authoritative for private shopping research and watches.
- Todero is authoritative for shared-list permissions and gift reservations.
- Linked items retain stable mappings so updates do not create duplicates.
- Synced fields and conflict handling must be explicit.

Do not maintain two independent reservation states.

### Handle disconnection

Disconnecting stops further synchronisation but preserves local records.

It must not silently delete a published wishlist or imply that an existing share link has been revoked. **Disconnect, unshare and delete are distinct actions.**

### Preserve independence

A Todero outage must not prevent local shopping research or list management. The connector reports pending or failed sync without pretending that sharing succeeded.

---

# D. Delivery and Validation

## 13. Workstreams

| Workstream | First useful result |
|---|---|
| Shopping assistant | Save wants locally, research them and recover decisions across sessions |
| Shopping monitoring | Reliable watches with useful, non-repetitive alerts |
| Todero native | A polished Omarchy client with typed lists and a defined sync approach |
| Todero sharing | Web-accessible wishlists with reliable gift reservations |
| Optional connector | Explicitly share a selected local wishlist without publishing private data |

These workstreams can progress independently. Neither product needs to wait for the other’s full roadmap.

## 14. Acceptance criteria

**Shopping assistant**

- Works without any Todero account or connection.
- Retains lists and decisions across sessions.
- Respects exact variants, condition and budget.
- Records source and timestamp for prices.
- Stops watches when requested.
- Does not duplicate purchases after uncertain responses.
- Supports export and deletion.

**Todero**

- List types have meaningfully different interactions.
- Native clients and sync preserve existing user data.
- Shared links work without installing an app.
- Concurrent claims cannot reserve the same available quantity twice.
- Surprise-mode data does not leak through APIs or agents.
- Offline edits and sync conflicts never silently discard changes.

**Integration**

- Only selected lists and approved fields are shared.
- Repeated sync does not duplicate items.
- Shared reservations remain authoritative in Todero.
- Disconnection leaves the local assistant usable.
- Private lists remain local throughout.

## 15. Final positioning

**Shopping assistant:**

> A local-first shopping companion for OpenClaw. Research, remember, compare and buy—with optional wishlist sharing.

**Todero:**

> Native, synced lists for doing, shopping and wishing—with functions designed for each.

**Together:** useful independently, better connected when the user chooses.
