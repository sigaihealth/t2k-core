# Compatibility Profiles

## Current T2K v1

The current conformance path is the v1 JSON Schema plus
`validateOntologyPackManifest`. Validation is exact and occurs before
normalization. Invalid enums, unknown fields, and malformed records are
rejected.

## Legacy Migration Input

`parseOntologyPackManifest` also recognizes a narrow pre-v1 TransferOS manifest
shape when `manifestType` is absent. This is a migration adapter, not a second
standard:

- legacy input does not conform to the T2K v1 schema;
- a consumer MUST NOT advertise legacy acceptance as v1 conformance;
- the adapter contains no private ontology pack, customer vocabulary, or fact data;
- new producers SHOULD emit only `t2k.ontology-pack` manifests;
- consumers SHOULD persist the normalized current manifest and provenance of
  the migration rather than round-tripping the legacy dialect.

The compatibility path is explicit so existing projects can migrate without
making the public schema lenient. Its future removal would require a major
package release and migration notice.

## Core 0.12.1

The ontology-pack format stays at v1. The reference runtime checks the opening
context and observation receipts before replay. Earlier events that left the
external-effect setting unbound surface in `legacyUnboundEpisodeEffectIds`.
See the [upgrade guide](docs/releases/0.12.1.md) for the explicit review needed
on an open legacy episode. Retain exact earlier runtimes for historical proofs.

## Core 0.12.0

The ontology-pack v1 specification, the import paths, the v1 result shapes and
the reference database schema (version 3) are unchanged. Two results change:

- Replay returns `needs_review` where a changed action has no logged chance
  below 1. It could pass or fail before. See the
  [migration notes](docs/releases/replay-logged-chance.md).
- A version range that the compiler cannot read is reported as
  `unsupported_version_range`, no longer as `missing_dependency` or
  `missing_optional_dependency`.

`required: true` on a graph traversal is optional. Functions without it keep
their hashes and results; older Core versions reject the field. The strict
replay format `t2k.reference-replay.v2` is a separate, experimental contract.

## Core 0.11.0

The ontology-pack v1 specification and existing import paths are preserved.
The new answer, composite and shadow-review wire formats are separately
versioned, opt-in experimental contracts, not replacements for prior
application-specific proofs. Keep historical receipts and exact executable
identities; a candidate cannot authorize, promote, or roll back anything by
replaying a receipt. The [migration plan](docs/releases/0.11.0.md) defines the
exact stable pins and host gates; the [historical RC notes](docs/releases/0.11.0-rc.2.md) remain unchanged.
