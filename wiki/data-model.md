# Data model

Evidence: `src/schema.mjs`, `src/store.mjs`, `src/ids.mjs`, and item views in
`src/commands.mjs` at `6c0e4b0b521a3308a77f9fb4909352aa82f6b706`.

SQLite `PRAGMA user_version` is 1. Application-generated entity IDs are 26-character
ULIDs with time plus 80-bit randomness, monotonic within each generator. Imported
list/item IDs are only validated as nonempty strings, not necessarily ULIDs.

| Table | Content and constraints |
|---|---|
| `lists` | ID, display name, unique trimmed/lowercase `name_ci`, default flag, creation/update timestamps. Partial unique index permits at most one default. |
| `items` | List FK (`ON DELETE RESTRICT`), title, kind `specific\|need`, status `active\|purchased\|archived`, link/model/variant/condition/category/recipient, quantity, notes, priority, shortlist flag, budget and purchase fields, timestamps. Indexes on list, status, shortlist. |
| `item_requirements` | Item FK with cascade delete; `must\|prefer\|avoid`, text, position, creation time; unique `(item_id,kind,position)`. |
| `candidate_offers` | Reserved item-linked product/seller/link, price/currency/delivery, source/check time/notes and timestamps. |
| `decisions` | Reserved item/candidate references, `accepted\|rejected`, reason, creation time. Candidate deletion sets its reference to null. |
| `watches` | Reserved item, target price/currency, shipping/condition/sources/frequency/expiry/destination, status `active\|paused\|stopped\|expired`, timestamps. |
| `order_references` | Reserved item, provider/order reference/status/placed time/notes, timestamps. |
| `todero_mappings` | Reserved local entity type `list\|item`, local ID, Todero ID, creation time; unique `(local_entity_type,local_id)`. No local-entity foreign key. |

The four reserved tables with item references cascade on item deletion; Todero
mappings do not. Schema presence does not provide research, watch, order or sync
commands.

Store initialization ensures a default list: it promotes an existing `Wants`
name match if necessary, otherwise creates `Wants`. The unique index alone
ensures at most one default, while store setup ensures one exists.

Money is stored as text. Budget amount/currency must be jointly null or nonnull;
kind is `firm_max|target`. Active items must have all purchase columns null.
The public item view nests `budget`, `requirements` (three arrays) and `purchase`,
adds `list_name`, and converts shortlist to boolean. Active items expose null
purchase; purchased items expose a purchase object even when fields are null;
archived items retain a purchase object when details exist. Export omits
`list_name` and regenerates requirement-row IDs on import.
