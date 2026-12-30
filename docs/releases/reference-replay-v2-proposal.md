# Reference replay v2: additive protected-review proposal

> This contract ships in Core 0.12.0 as an experimental API. The text below is
> the proposal as it was reviewed, before that release.

**Not a release.** This proposal starts from official stable Core 0.11.0
source 88e554c98ccb07f65fb1aaa72c59fb1592277e4e, published executable build
e06c9d1d787f20637b7096940b4636f819a273d6eba7fdc7d8541f3dbbed5a59.
The historical private v2 prototype was not in that package. This
proposal changes no release version, tag, publication, historical receipt,
Studio pin, production policy or activation. A future protected-reviewed
minor release must choose a new version and independently verify its
published artifact. Local package smoke is not a public 0.11.0 package or
registry provenance claim.

The proposed entrypoint is **@t2kai/core/reference-replay-v2**, also
root-exported, with the shape-only schema
**@t2kai/core/schema/t2k-reference-replay.v2.json**. Existing
evaluateReferenceReplay, v1 source, schemas and lifecycle/receipt readers
retain their exact stable semantics. The later
[logged-chance correction](replay-logged-chance.md) changes v1, and v2 with it.

## Baseline-owned strict contract

All four gates must be explicitly declared, finite, valid, and present in
both specifications and the independently retained reviewed baseline record.

| Field | Strict floor |
|---|---:|
| minimumEpisodes | 20 |
| minimumImprovement | 0 |
| confidenceZ | 1.96 |
| minimumCoverage | 0.2 |

A prior synthetic corpus declares improvement 0.05; it is not the platform
floor. A positive estimate and its paired lower confidence bound must both
strictly exceed the declared threshold. Equality does not pass. Coverage and
sample boundaries alone do not establish support, causal validity or approval.

**Candidate thresholds must exactly equal the reviewed baseline thresholds.**
Reject stronger, weaker or mixed candidate declarations before numerical
evaluation. Do not silently discard a stronger constraint or let the candidate
weaken the baseline. An independently reviewed stricter baseline is valid
when both policies declare it. Equality reconciles Studio's baseline-owned
gate with published Core v1's maximum-of-baseline-and-candidate operator.
The unchanged numerical function computes the exact same values.

## Input and result

Input format t2k.reference-replay.v2 requires explicit mode strict or
legacy_diagnostic, baseline and candidate specifications, ordered episodes,
hashes (baselineSpecificationHash, candidateSpecificationHash,
selectedEvidenceHash), reviewedBaseline and reviewedBaselineHash, and
engineIdentity {packageName,version,buildHash}. Strict requires the reviewed
record; legacy diagnostic may omit it by setting both review fields null.
Hash functions hashReferenceReplayV2Inputs and
hashReferenceReplayV2ReviewedBaseline domain-separate canonical JSON with
semanticHash({format:"t2k.reference-replay.v2",kind,value}) for
baseline-specification, candidate-specification, ordered-selected-evidence,
and reviewed-baseline-contract. The ordered array has exact order. These
canonical finite JavaScript JSON values are not source lexical numerals or
raw file bytes; an already-rounded number cannot prove the original numeral.
The reviewed baseline contains its exact specification hash, four-field
gate and independently retained reviewArtifactHash.

A single bounded descriptor-only snapshot rejects accessors without invoking
getters, nested proxies before descriptor/prototype access, undefined,
sparse arrays, non-finite numbers, symbol/non-enumerable keys, cycles,
non-JSON prototypes and extra envelope keys. Evaluate only the own-data copy.
Strict episode identifiers and actions must be nonblank and already trimmed;
valid legacy diagnostic retains v1 name normalization and math. Package
version is canonical semantic version (no build metadata in this lane).

The result binds mode, ordered evidence, declared/effective gate, reviewed
baseline and hash, engine identity and deterministic contractHash/resultHash.
Its replay is the unmodified v1 numerical result. numericalVerdict is the
actual computed verdict. eligibleForReview is true only for strict valid
contract and a non-weak numerical pass; it means numerical readiness for
independent review only. authorization is always not_authorized. A raw pass
does not create approval or activation. Typed ReferenceReplayV2Error codes
reject invalid inputs before yielding an eligible result; threshold errors
identify the affected fields. Legacy diagnostic always has eligibleForReview
false even if v1 computes a pass. Never relabel or rewrite historical v1
records.

### Receipt verification and trust boundary

verifyReferenceReplayV2Result(input,result,anchor?) recomputes the exact
result and rejects changed bytes/meaning. An optional independently retained
anchor {engineIdentity,contractHash,resultHash} additionally requires exact
version and build and commitments, including identical executable builds
under separate version identities. The caller must independently verify
official registry provenance and installed executable/dependency bytes and
preserve the anchor separately. Declared identity remains explicitly
caller_declared_not_verified. Pure replay integrity is not attestation of
the running binary, trusted external review, graph scope, source truth,
selection independence or authority. A caller that generates all the
hashes/anchors cannot make them their own trust root.

### Bounded synchronous profile

Both v2 modes limit inputs to 1,000 episodes, 128 rules and 256 conditions
per policy, 512 characters per condition path and a deterministic
5,000,000-unit comparison-work budget. JSON snapshot also limits to 64
levels, 200,000 nodes and 16,777,216 text characters. Structured equality
and membership comparisons account for state/operand size. Excessive work
rejects with work_limit_exceeded; no partial numeric receipt is returned.
These are deterministic input/work bounds, not a wall-clock or resource
isolation guarantee. Legacy v1 remains unchanged, and v2 diagnostic is not
a promise to accept oversized historical inputs. A stricter minimum above
the lane's available sample bound is not lowered or declared sufficient.

## Exact synthetic differential

After building the candidate locally and an independently retained exact
Studio contracts artifact, run:

    T2K_REPLAY_STABLE_PACKAGE_DIR=/path/to/verified/installed/core-0.11.0 node scripts/replay-parity-v2.mjs --frozen-studio /path/to/frozen/studio <independently-recorded-inventory-sha256>

The pinned Studio source corpus is 09d114cb593ddeded665db74b7b0b4681c4447fd
(case definition SHA c2977100d2645f8fccaa13123c76893f5c423efeb02bd43a91b95ba5a214e5ed).
The script guards exact corpus/inventory, compares all 17 candidate v1
outcomes (full result or rejection) to separately verified actual stable
package bytes, classifies eight comparable strict cases and nine strict
rejections, and preserves these three known v1 differences:

| Case | Studio v1 / public Core v1 | Strict v2 |
|---|---|---|
| Stronger candidate gate | passed / needs_review | candidate_gate_mismatch |
| Strict below-floor baseline | rejects / needs_review | baseline_below_floor |
| Explicit grandfathered baseline | historical passed / needs_review | baseline_below_floor |

After the [logged-chance correction](replay-logged-chance.md), Core itself holds
back three of the 17 cases, which log no chance: supported 20, adverse candidate
and threshold equality are `needs_review`. Seven more cases only gain the
warning. The script names the three and checks that every other verdict, every
number and every case with logged chances still equal published 0.11.0.

Legacy diagnostic reproduces the actual Core v1 result, never authority.
Additional unit tests include exact threshold boundary, changed support,
duplicate/conflicting IDs, missing/invalid propensity, stale hashes, review
mismatch, same-build different-version anchor, schema and hostile JSON
shape, input/work bounds, and result tampering. Local archive smoke tests
actual root/subpath and schema exports, not an npm publication.

## Actual persisted Studio synthetic corpus

The separate offline scripts/replay-v2-persisted-fixture.mjs accepts explicit
synthetic fixture/provenance files, compiled Studio private receipt helper
and verified stable package path. Generate using Studio's dedicated
loopback-only scratch golden test (46 fictitious episodes and committed
retrospective manifest). Do not read a real graph or export actual state:

    node scripts/replay-v2-persisted-fixture.mjs <synthetic-fixture> <synthetic-provenance> <compiled-studio-receipt-helper> <verified-stable-package-directory>

| Persisted case | Stored Studio | Strict candidate v2 |
|---|---|---|
| Unsupported changed action (20) | needs_review | needs_review; exact common fields |
| Committed strict retrospective holdout (20) | passed | passed; exact common fields; numerical review only |
| Waived observed guardrail violation (20) | failed | failed; exact common fields |
| Waived missing observation | rejected before replay | not invoked |
| Grandfathered four-episode legacy | historical passed | baseline_below_floor; separate legacy diagnostic needs_review |

The table shows evidence as Studio recorded it before the
[logged-chance correction](replay-logged-chance.md). The committed holdout logs
no chances, so Core now gives `needs_review` for it and no eligibility.

The harness verifies existing Studio numeric hashes and recomputed private
diagnostic sidecar binding. The sidecar remains hash_binding_only,
eligibleForReview:false even on a strict numerical pass. An altered
assessment ID with unchanged numeric projection does not change numeric
Core hashes: persisted row/provenance binding must reject it separately.
The independently checked synthetic source-row digest is not an actual
external review or custody attestation.

The public @t2kai/core/shadow-review v1 API is separate: it requires complete
state/outcome coverage, independently logged full behavior distribution,
group-level disjointness and frozen training/holdout evidence. Existing
persisted Studio selected probabilities do not justify inventing missing
full distributions, group identities, completeness or prospective custody.
This numeric envelope is not a replacement for that source-level contract.

## Remaining migration and release gates

- Protected independent code review and successful CI, a new chosen package
  version and trusted publication; verify actual package provenance/installed
  inventory before adopting. No tag or publication is part of this proposal.
- A hosted adapter must authenticate scoped actors and independently reviewed
  baseline/candidate versions, exact source/reward contracts and rows,
  immutable committed holdout/freeze with episode order and selection, logged
  propensity, categorical guardrail and waived/missing evidence, and exact
  runtime. Numeric hashes do not substitute for any of those checks.
- Preserve historical v1 receipt bytes, old runtime readers, active policy and
  guarded rollback. An old legacy pass does not gain new eligibility. A new
  strict baseline and reviewed independent 20+ cohort are needed for new
  review. Test persisted adapter, role and migration/rollback separately.
- Decisions remain actor/approval-controlled. Do not enable a new production
  evaluator or claim external blinded custody/causal validity from this
  purely numeric, synthetic-tested proposal.

## Local verification evidence

Recorded before the logged-chance correction, which changes reference-policy.ts
and reference-postgres.ts.

- Existing reference-policy.ts source SHA-256 is unchanged from 88e554c:
  ecef62b87e4ef876dc99efa1b74a52544f2cf1920e5299e9e7a6dc69b5c26d16.
  Candidate compiled reference-policy.js is byte-identical to the actual
  official stable package:
  c79275d7a6ec4928a198429e6d206354422b6f29d18d162773d92f9d09f1a2e0.
  reference-postgres.js, reference-reward.js and reference-json-input.js also
  compare byte-identical; no existing v1 schema or receipt source changes.
- Node20.19.6 full workspace check passed: Core 480 tests (17 DB skips),
  MCP 17 (3 DB skips), conformance/examples, audit (0 vulnerabilities),
  installed package root/subpath/schema and repeatable local archive build,
  MCP stdio and create-t2k smoke. Local candidate build:
  f703984df2ec3a3ee8630762a54218dd4dbf7c15ab0a0ac269a319dfac2748c5.
  This is a local unpublished build, not the official stable package.
- Node22.24.0 actual PG17.12 full check: Core 497/497, MCP 20/20, including
  restorative legacy regression against actual verified published Core0.10
  build 47d57331001f0bd8419f0d4da5b162513f7faf2bf46d3c5880db9d20385f403a,
  lifecycle and generated scaffold smoke. Dedicated separate scratch DBs.
- Exact 17-case differential and persisted corpus reports are byte-identical
  across Node20.19.6/22.24.0. Differential SHA-256
  718edbe226fe67ac194fc516ae9a47e643cf3a829adb32eba5ff441dfaf3d0c2;
  all 17 exact stable v1 outcomes, eight comparable strict cases, nine
  typed strict rejections, three known v1 differences, no unexplained delta.
- Actual separate Studio synthetic PG17 fixture (generator
  a248e87a2d56dfad19728a22031d0e5b8f9eaa60) golden/provenance 4/4 passed.
  Fixture SHA-256 404df5cacf8a1880e76bcb3448a7dd9f632abc0bfe7672114aaf1b2fb43562ab,
  provenance SHA-256 aa0d738fce99d302d116d29176a82a7d1ed0149beab9b79d5bffe96ac484cbca,
  aggregate proposed v2 parity report SHA-256
  f3f8802ba1206d873f410f1b2fb932d08b2cc2cd56aa8f849deb35bc6709f08d.
  Strict three exact common-field matches, incomplete not invoked, legacy
  below floor, both actual sidecar bindings remain non-authorizing.

These results establish local numerical and package compatibility within
the synthetic corpus, not public release, real external custody, operational
authorization or production adoption.
