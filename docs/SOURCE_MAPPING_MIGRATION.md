# Governed Source-Mapping Migration

## Compatibility classification

This change is proposed as a minor, opt-in extension to the v1 ontology-pack
vocabulary. Existing descriptive `sourceMappings` remain schema-valid. The
parser omits absent execution fields, so their normalized manifest content and
semantic hash shape do not acquire new defaults.

The new executor intentionally does not infer executable behavior from legacy
`fields`, `properties`, or `transform` strings. Passing a descriptive mapping
to `executeSourceMapping` returns a rejected, human-review-required receipt; it
does not throw, execute manifest text, or emit an identity.

The compiler also closes latent integrity gaps for executable mappings and
dangling event object references. A manifest that depended on an unresolved
event target, duplicate source target, alias-mismatched identity reference, or
missing replay key must be corrected before it can compile under the updated
reference implementation.

## Migrate a descriptive mapping

Keep the existing mapping ID and add:

1. `mappingVersion` and `sourceSchemaVersion`;
2. one or more fully specified `fieldMappings` using safe `$.path` selectors;
3. `targetIdentity`, with every identity property mapped exactly once from a
   required source field using the same property reference and declared as
   identity by the target object or an inherited object type;
4. `driftPolicy`, `lateArrivalPolicy`, and `humanCheckpoint`;
5. an explicit `replayable` flag and, when true, `idempotencyPath`;
6. optional event and observation time paths whose values always include `Z`
   or a numeric UTC offset. Control paths must select a field below `$`; the
   payload root is not a valid idempotency or time selector.
7. for new integrations, `sourceSystem`, `sourceLocatorMatch`, and
   `acceptedAuthorityRefs`, then pass the registry-selected mapping hash as
   `expectedMappingHash` at execution. These selectors are optional for legacy
   compatibility but prevent a schema-compatible envelope from another source
   or authority from being routed through the mapping. Prefix locators are
   lexical scope identifiers; dot segments, whitespace, backslashes and
   encoded path-separator/dot/escape forms are rejected to avoid ambiguous
   normalization. The runtime does not fetch or canonicalize source URLs.

Idempotency values must be nonblank, finite, and contain evidence at every
composite level. Empty arrays and objects are invalid. Unsafe integer
JSON numbers are not stable identities; encode exact source IDs as strings. Persist the accepted
idempotency key together with its source-payload and canonical-output hashes;
a key alone cannot prove that a later record is an exact replay.

The event and observed times selected by a mapping are immutable source
evidence, not the time of a transport retry. Preserve the original source
payload and effective source timestamps for redelivery; record later delivery
attempts in the caller's separate operational audit log. If time paths are
declared, the payload values govern; otherwise the envelope timestamps govern.
A changed source event or observation time under the same accepted key changes
the payload or canonical-output hash and is rejected as conflicting key reuse.
A genuinely new observation needs an independent source-event idempotency
value (and its own source-record identity where appropriate), while the
canonical object identity may remain the same. Do not alter source identities
merely to bypass a conflict.

Every field mapping must declare requiredness, fixed normalizations, a
primitive `valueMap`, authority domain, and conflict policy. Required source
fields must be present and non-null; a required field whose value map produces
null also fails closed. The rejected receipt retains source and mapping hashes
and identifies the path, but no null required target value is emitted. Optional
fields may retain explicit null where their declared transformations allow it;
absent optional fields are omitted. False and zero are not missing values.
Existing callers that depended on mapping required nulls must correct or
quarantine those inputs; historical receipts are not rewritten.
A `valueMap` is a partial translation, not a closed enum: unmapped input
passes through. The standalone executor is a mapping contract interpreter, not
a target ontology datatype validator. Enforce reviewed source code sets and
compiled target property schemas in the caller before accepting a result. Safe
path selectors allow explicit dotted segments, not arbitrary punctuation; a
field mapping targeting an entire parent object covers its bracket-escaped
descendants.
Do not translate a
legacy free-form `transform` into executable code. Express only allowlisted
normalizations and keep novel transformations outside the pack behind a
reviewed, versioned connector boundary.

## Release and rollback

Compile the migrated pack, run it against synthetic and held-out source
fixtures, verify duplicate/replay, nested drift, late-arrival, missing identity,
and ambiguous entity cases, and capture the resulting hashes. Keep the prior
descriptive pack version available for documentation rollback, but never route
it to the executor. Deployment, source credentials, IAM enforcement, receipt
persistence, and authority acceptance remain responsibilities of the calling
system.
