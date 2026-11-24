# Purchase review fix pass 1

Fixed production-clock purchase export by capturing one timestamp per CLI
invocation. Recording, views and import now share the approval TTL and event
transition map. Current-schema purchase and order-reference collections are
required; older-schema migrations alone supply missing empty collections.

PAN screening checks valid network/Luhn prefixes before trailing expiry/CVV
digits, and credential keywords respect word boundaries. Purchase item
references use foundation matching with safe missing-reference errors. Manual
purchase locations preserve optional blank-to-null clearing.

Added deterministic illegal-transition/unchanged-history coverage, unresolved
confirmation evidence negatives, exact re-approval boundary coverage, independent
import tampering refusals with full target-store atomicity checks, and real CLI
KWD/JPY precision scenarios. Added a production-clock purchase round-trip.
Corrected CLI tables, installed-root digest recipes and exact safe projection
field names; recipes are exercised outside the repo through an installation
path containing spaces and a symlink. Fixed helper entry-point detection for
that installed symlink path. Repaired the gaps table formatting.

Existing live-provider/platform/privacy limitations remain in wiki/gaps.md;
no live checkout, account action or real purchase was performed.

Validation: `npm test` passed all 189 tests; `git diff --check` passed.
