# `@t2kai/core`

Portable contracts and deterministic components for ontology-centered,
governed decision agents.

The package includes:

- typed graph, claim, decision, policy, execution, observation, and learning contracts;
- exact ontology-pack validation against the published JSON Schema;
- deterministic pack compilation, dependency resolution, and semantic hashes;
- governed source mapping with drift, lateness, idempotency, and field-level
  provenance receipts;
- deterministic, non-mutating canonical-record reconciliation with explicit
  authority priorities and preserved candidate evidence;
- reversible, evidence-scored entity-resolution proposals;
- deterministic purpose-limited access evaluation and disclosure receipts;
- an executable reference rule policy and held-out replay evaluator;
- deterministic reward assessment and per-policy aggregation;
- experimental typed graph functions with bounded read-only execution, V2
  labeled evaluation, evidence receipts, and provider-neutral candidate repair;
- a Postgres reference lifecycle for contexts, episodes, receipts, evaluation,
  promotion, rollback, immutable reconciliation proposals, canonical revision
  lineage, governed reactivation, and an append-only event chain;
- `T2kClient` for trusted server-side calls to a T2K control plane.

The package uses Ajv for exact schema execution and `pg` for the optional local
lifecycle. Node.js 20.10 or newer is required. The compiler and Postgres
subpaths are server-side modules.

Core 0.12.1 checks the original episode context, execution mode and
observation receipts during replay. Read the
[patch upgrade guide](https://github.com/sigaihealth/t2k-core/blob/main/docs/releases/0.12.1.md)
before closing legacy episodes or moving a hosted function.

New in 0.12.0:

- Replay needs the logged chance of a changed action. Without it the result is
  `needs_review`.
- A graph function can require a link.
- `@t2kai/core/reference-replay-v2` binds a replay result to its evidence.

Read the [upgrade notes](../../docs/releases/0.12.0.md) before you replay stored
evaluations or run accepted graph functions on this version.

`@t2kai/core/answer`, `@t2kai/core/composite-answer` and
`@t2kai/core/shadow-review` provide bounded, read-only receipt replay and
offline candidate review. They neither authenticate source claims nor authorize
a decision or activate a policy.

Dependency resolution chooses one version per ontology namespace and deterministically backtracks across compatible required ranges, up to 20,000 search states and depth 256; an exhausted search fails closed.

## OWL lineage and replay

Use `@t2kai/core/owl-lineage` for conclusions that depend on earlier
inferences. Supply the explicit statements and schema from a single
RDF/JS graph. Each fact records its depth, whether the source asserted
it, and its supporting premises and schema. A fact can have more than
one derivation.

```ts
import {
  compareOwlLineage, deriveOwlLineage, verifyOwlLineage,
} from "@t2kai/core/owl-lineage";

const source = Array.from(assertedQuads);
const before = deriveOwlLineage(source);
if (!verifyOwlLineage(source, before)) throw new Error("Replay failed");
const after = deriveOwlLineage(editedQuads);
const { lost, gained, changed } = compareOwlLineage(before, after);
```

The [worked example](https://github.com/sigaihealth/t2k-core/blob/core-v0.10.0/docs/releases/0.10.0.md)
traces a three-step conclusion to an order line and shows the effect of
removing one assertion. Store reports with the source snapshot and the
same access restrictions. Replay depends on the original blank node
labels. The bounded profile supports named hierarchies, domain and
range, inverse, symmetric and transitive properties, and chains of two
through eight properties. A chain longer than eight fails closed by design.
Every way to combine consecutive links of a transitive property is kept as a
derivation, so a run of about 50 links (at most 66, with short identifiers)
reaches the limits, and a longer one fails closed.
Unsupported OWL predicates/declarations and anonymous schema expressions appear
in optional replay-bound `profileWarnings`; their asserted triples are retained,
but these constructs do not produce inferences. A verified report is not a full
OWL reasoner, and absence of a derived fact is not a negation. Reports from the
previous format with unsupported schema constructs must be regenerated against
the original asserted graph before replay verification.

## OWL proof queries

Core 0.9.0 introduced an optional, dependency-free `@t2kai/core/owl-proofs` entry
point. Pass RDF/JS quads for one asserted graph, including blank nodes in
OWL lists. The compiler generates a bounded SPARQL query for proof rows.
The verifier independently checks the returned proofs against the asserted
quads. It does not establish completeness of the returned set.

```ts
import { compileOwlProofs, verifyOwlProofs } from "@t2kai/core/owl-proofs";

// The caller supplies a parser, an execution engine and a result decoder.
const asserted = Array.from(assertedQuads);
const { query } = compileOwlProofs(asserted, snapshotIri);
const proofs = await runAndDecodeProofQuery(query);
if (proofs.length > 2000 || !verifyOwlProofs(independentQuads, proofs)) {
  throw new Error("Incomplete or unsupported proof result");
}
```

Query the same snapshot with implicit facts excluded. The verifier takes
an independently read copy of the same graph. Preserve OWL declarations and
RDF lists in both copies. Each property chain proof identifies the
conclusion (`s`, `p`, `o`), intermediate resource (`via`), asserted
predicates (`a` and `b`) and traversal direction in `rule`. For example,
`propertyChainRF` follows the first assertion in reverse, then follows the
second forward.

Recompile after editing the ontology. This bounded profile accepts chains
of exactly two properties. Use a full OWL reasoner for conclusions beyond
the supported proof patterns. Requests and responses stay in the caller’s
control. This module does no I/O.

## Experimental graph reasoning

```ts
import {
  compileGraphFunction,
  executeGraphFunction,
  preflightGraphEvaluationSuite,
  evaluateGraphFunction,
  generateGraphFunction,
} from "@t2kai/core/reasoning";
```

Compile a typed JSON program against an accepted ontology, execute against one
host-authorized snapshot, and retain its result and claim-revision evidence.
The interpreter supports lookup, relation traversal, conjunctive filters,
projection, and count/sum/min/max/mean aggregation. It does not execute arbitrary
code, fetch sources, call models, or authorize actions. Missing property values
and stale or conflicting evidence return `needs_review`, unless a later step
drops the row; even completed results carry `authorization: "not_authorized"`.
An entity without a link drops out of the answer, unless the `traverse` step
says `required: true`. A missing link then returns `needs_review` too. See
[required links](../../docs/GRAPH_FUNCTIONS.md#required-links-core-0120).

Core 0.6.0 adds an experimental `distinct` operator for
counting or summing each exact entity id once across multiple paths. It retains
only the selected entity binding, unions all path evidence, and preserves
unresolved alternate paths as `needs_review`. Core 0.5.0 does not include
this extension; hosts must inspect `GRAPH_SYNTHESIS_CAPABILITIES` and validate the
installed executable build before using it. Distinct generation requires an
explicit compatible capability and multiplicity declaration.

`generateGraphFunction` accepts a host-supplied provider and repairs programs
against development cases within a bounded attempt budget. A separate trusted
harness preflights and freezes final V2 evaluation suites. It must keep final
labels outside model prompts and candidate repair. There is no built-in model
credential, durable activation service, or proof of real-world correctness.

The artifact remains `t2k.graph-function.v1`. Private-preview V1 evaluation
suites require a reviewed migration to `t2k.graph-evaluation.v2`: assign explicit
supporting, considered, exclusion and per-row evidence roles, freeze a new hash,
and rerun evaluation. Legacy evidence assertions are rejected, never inferred.

Core 0.7.0 adds the `expected.evidence.claimSetMatching` extension, which opts
`supporting` and/or `considered` into `"exact"` claim-id set matching. Omitted roles remain
required subsets; considered means all inspected claims, including supporting
claims. Hosts can detect supported roles with
`GRAPH_EVALUATION_CLAIM_SET_MATCHING`. See the [evaluation contract](../../docs/GRAPH_FUNCTIONS.md#exact-evidence-claim-sets-additive-extension)
for contradictory-label preflight, bounded repair diagnostics and compatibility.

The package includes `package.json.t2kReasoningBuild` with format
`t2k.reasoning-build.v1`, an executable build hash and a file-digest manifest.
Hosts can bind acceptance evidence to those exact executable bytes. This is
build identity, not a signature or a trust verdict; validate registry provenance
and independently authorize activation. A package migration can change the build
identity even when a program's JSON is unchanged.

See the complete [graph-function API, examples and bounds](https://github.com/sigaihealth/t2k-core/blob/main/docs/GRAPH_FUNCTIONS.md).
The graph reasoning subpath remains experimental through the stable 0.7 release;
the normative ontology schema and existing lifecycle interfaces are unchanged.

## Compile Packs Locally

```ts
import { compileOntologyPackSet } from "@t2kai/core/compiler";

const result = compileOntologyPackSet({
  manifests: [corePack, fieldServicePack],
  roots: [{ ontologyId: "demo.harborlight-field-service", version: "^1.0.0" }],
  mode: "deployment",
  contextValues: {},
});

if (result.status === "invalid") {
  throw new Error(JSON.stringify(result.diagnostics, null, 2));
}

console.log(result.resolutionHash);
```

The compiler never fetches dependencies implicitly. `authoring` is the
backward-compatible default and may resolve draft packs. `deployment` resolves
only packs whose lifecycle status is `accepted`; a compatible draft cannot
silently shadow an accepted version or enter a deployment resolution.
Equivalent semantic input in the same mode produces identical resolution and
definition hashes.

Dependency and root versions take an exact version (`1.2.0`), `^1.2.0`,
`~1.2.0`, comparators separated by spaces (`>=1.2.0 <2.0.0`) or `*` (also `latest`). A version
without a patch number, such as `1.2`, means `1.2.0`. The compiler reports any
other form, such as `^1`, `1.x` or `>= 1.2.0`, as `unsupported_version_range`:
an error for a required pack and a warning for an optional one.

## Validate the Standard

```ts
import { validateOntologyPackManifest } from "@t2kai/core";

const validation = validateOntologyPackManifest(manifest);
if (!validation.valid) {
  console.error(validation.errors);
}
```

The canonical package schema is exported as
`@t2kai/core/schema/t2k-ontology-pack.v1.json`.

## Map Governed Source Records

`executeSourceMapping` applies a parsed, compiler-valid executable mapping to
one immutable source envelope. It checks the declared source schema version
and, when supplied, content hash; detects late or duplicate records; applies
only the fixed normalization operators in the standard; and returns a canonical
record plus a deterministic receipt.

```ts
import {
  canonicalSourceMappingHash,
  executeSourceMapping,
  parseOntologyPackManifest,
  type OntologyPackSourceMapping,
} from "@t2kai/core";
import { compileOntologyPackSet } from "@t2kai/core/compiler";

const parsedPack = parseOntologyPackManifest(rawPack);
const compilation = parsedPack
  ? compileOntologyPackSet({
      manifests: [rawPack],
      roots: [{
        ontologyId: parsedPack.ontologyId,
        version: parsedPack.ontologyVersion,
      }],
      mode: "deployment",
    })
  : null;
if (!parsedPack || compilation?.status !== "valid") {
  throw new Error("The ontology pack is not executable");
}
const mapping = compilation.definitions.find((item) =>
  item.definitionKind === "source_mapping" &&
  item.ontologyId === parsedPack.ontologyId &&
  item.localId === registrySelection.mappingId
)?.body as unknown as OntologyPackSourceMapping | undefined;
if (!mapping?.fieldMappings?.length) {
  throw new Error("The source mapping is descriptive, not executable");
}
if (canonicalSourceMappingHash(mapping) !== registrySelection.mappingHash) {
  throw new Error("The registry-selected mapping revision changed");
}
const result = executeSourceMapping({
  mapping,
  expectedMappingHash: registrySelection.mappingHash,
  envelope: {
    sourceSystem: "agency.case-api",
    sourceLocator: "case-api/cases/483",
    sourceRecordKey: "483",
    sourceSchemaVersion: "2026-08",
    payload: sourceRecord,
    eventTime: "2026-08-29T16:00:00.000Z",
    observedTime: "2026-08-29T16:00:05.000Z",
    authenticationState: "authenticated",
    authorityRef: "agency.case-system",
    dataClassification: "restricted",
    purposeTags: ["benefit-determination"],
    retentionPolicy: { schedule: "agency-records-policy" },
  },
  latestAcceptedEventTime: currentWatermark,
  acceptedIdempotencyRecords: acceptedReceipts.map((receipt) => ({
    idempotencyKey: receipt.idempotencyKey,
    sourcePayloadHash: receipt.sourcePayloadHash,
    canonicalOutputHash: receipt.canonicalOutputHash,
  })),
});

if (
  result.receipt.status !== "mapped" ||
  result.receipt.humanReviewRequired
) {
  queueForReview(result.receipt);
}
```

The receipt records the mapping and payload hashes, event and observation
times, source authentication assertion, authority reference, classification,
purpose and retention metadata, lateness, duplicate state, issues, and a hash
of the receipt. Each mapped field retains its source path, source-value hash,
mapping identity, authority domain, and the same source-control metadata.

Executable mappings can opt into source binding with `sourceSystem`,
`sourceLocatorMatch` (`exact` or path-segment-safe `prefix`), and
`acceptedAuthorityRefs`. Legacy mappings that omit these selectors retain
their prior behavior. New integrations should declare them and pin the
independently resolved revision with `expectedMappingHash`; every selector is
itself covered by the computed mapping hash. Use
`canonicalSourceMappingHash` to compute and persist that digest outside the
executor. Authority references are trimmed, ordered canonically for hashing,
and rejected when two entries become equal after trimming.

Treat an envelope as immutable once it has been mapped. A later observation is
a new envelope: keep the prior file or event, use a new locator, source-record
key, payload record ID or other idempotency value, and event and observation
times. Use a distinct `sourceSystem` when the experiment represents a distinct
synthetic source; do not relabel a real source merely to bypass replay checks.
Changing an executable field mapping requires a new `mappingVersion` and a new
containing `ontologyVersion`. Changing `humanCheckpoint` or any other ontology
contract also requires a new `ontologyVersion`. Changing authority priorities
requires a new `policyVersion`.

The two field hashes answer different questions. Provenance
`sourceValueHash` binds the raw JSON value extracted from the source before
normalization or value mapping. A reconciliation candidate's `valueHash` binds
the mapped canonical value after those transformations. They can legitimately
differ; keep both to prove what arrived and what was compared.

Legacy descriptive mappings that omit `fieldMappings` remain valid manifest
documentation but are not executable. The function returns a rejected,
human-review-required receipt for them. It likewise fails closed on incomplete
execution fields, duplicate targets, undeclared or missing identity values,
invalid or timezone-less timestamps, supplied content-hash mismatches, and
source drift required by the selected policy. Compile the containing pack
before execution: a mapping may use only identity properties declared by its
target object or an inherited object type.

Pin the hash of the reviewed compiled mapping. The compiler can supply
`resolvedTargetProperty` to distinguish inherited references and dotted local
IDs. This metadata belongs to the compiled output only. Validate manifests
before compilation and keep mapping selection under host control. For
timestamps, only fractions exactly representable in milliseconds are accepted.
For example, `.123000Z` is valid and `.123001Z` is rejected.

An idempotency key alone is not proof of replay. `duplicate` status requires a
prior accepted record with the same key, source payload hash, and canonical
output hash. A changed payload or output under a reused key is rejected; a
key-only lookup is quarantined because equivalence cannot be verified.

### Reconcile canonical records without losing evidence

`reconcileCanonicalRecords` turns independently mapped records for the same
canonical object and exact identity into a deterministic, non-mutating
proposal. It checks each receipt's internal hash consistency, canonical-output
binding, field-to-receipt provenance binding, and identity-to-field agreement
before considering a value. Rejected, quarantined, duplicate, structurally
invalid, or internally contradictory inputs cannot win.

Reconciliation groups equivalent property references on the mapped object.
It preserves a unanimous source spelling when unambiguous and uses the local
ID for mixed spellings. Evidence retains the original references. Conflicting
concurrent uses of one idempotency key, ambiguous uncompiled references and
inconsistent namespaces require review and prevent selection.

```ts
import { reconcileCanonicalRecords } from "@t2kai/core";

const proposal = reconcileCanonicalRecords({
  results: [masterRecord, secondaryRecord],
  authorityPolicy: {
    policyId: "agency.party-authority",
    policyVersion: "1.0.0",
    prioritiesByDomain: {
      identity: ["agency-master", "claimant-assertion"],
    },
  },
});

if (proposal.status === "rejected") {
  throw new Error("Canonical evidence failed integrity or identity checks");
}
if (proposal.humanReviewRequired) {
  queueForReview(proposal);
}
```

Equal values from independent sources retain their separate field provenance.
Two workers can map one event before either records it as accepted. When the
idempotency key, payload hash and canonical output hash match, the event
contributes evidence once per field. The proposal keeps all receipt hashes in
`inputReceiptHashes`. The first mapped receipt in hash order represents the
event in `includedReceiptHashes`. A duplicate cannot win, but its hashes
still participate in conflict detection. This includes a confirmed exact
replay that was quarantined or rejected for lateness. A duplicate flag
alone does not confirm either hash. Reusing a confirmed key with a different
payload or canonical output rejects the proposal and clears selections.

A later watermark can still trigger review on a confirmed duplicate. An
`always` checkpoint or a mapping awaiting acceptance adds a
`duplicate_source_checkpoint_required` warning to the receipt so review
survives even when the original is absent. The ordinary duplicate warning
alone does not trigger proposal review. For older receipts that lack the
checkpoint reason, include the original mapped result or regenerate the
duplicate from the reviewed mapping before relying on this distinction.

Conflicting `preserve_all` values remain as candidates with
no invented winner. `require_review` conflicts remain unresolved.
`prefer_authority` selects a value only when one candidate is backed by the
unique highest-ranked `authorityRef` in the declared authority domain, including
a single candidate; missing or tied rankings route to review. Explicit null
is unknown rather than a selected known value; a highest-ranked null retains
all evidence and requires review, not selection of a lower-ranked value. Mixed conflict policies, object or identity
mismatches, and integrity failures reject the proposal.

The authority policy and result are hash-addressed for deterministic
self-consistency, not cryptographic authenticity. `authorityRef` is still a
caller assertion, and an untrusted caller can recompute an unkeyed hash. A
production application must authenticate sources, use registry-, signature-,
or equivalent trust evidence where required, govern the policy, persist the
evidence, and record any human disposition. The proposal does not mutate source
records, merge entities, or promote a value to accepted truth; all alternatives
remain present for downstream disposition.

These public object APIs snapshot JSON-compatible own data once before they
validate, decide, or hash. Inherited properties are ignored, and own accessors,
cycles, sparse arrays, or non-JSON values fail closed. Input snapshots are
bounded to 64 nested levels, 200,000 JSON nodes and 16,777,216 aggregate
text characters (keys plus values). Pass parsed JSON or
ordinary data records rather than behavior-bearing objects.

`resolveEntityCandidates` separately produces a reversible entity-link
proposal. Weighted identifier rules, required identifiers, automatic and
review thresholds, and an ambiguity margin determine whether the result is
`matched`, `new_entity`, or `needs_review`.

```ts
import { resolveEntityCandidates } from "@t2kai/core";

const resolution = resolveEntityCandidates({
  sourceEntityKey: "agency.case-api:party:483",
  identifiers: { agencyPartyId: "P-483", email: "person@example.test" },
  candidates,
  rules: [
    {
      identifier: "agencyPartyId",
      weight: 0.8,
      requiredForAutomaticMatch: true,
    },
    { identifier: "email", weight: 0.2, caseInsensitive: true },
  ],
  automaticMatchThreshold: 0.9,
  reviewThreshold: 0.5,
  ambiguityMargin: 0.1,
});

if (resolution.humanReviewRequired) {
  queueForReview(resolution);
}
```

The resolver never mutates or merges entities. The caller decides how to store,
review, approve, apply, or reverse a proposed link. The mapper likewise does
not connect to source systems, persist records or receipts, or promote asserted
source authority. Each proposal binds the canonicalized candidate evidence,
complete rule set (including invalid rules), effective thresholds, and invalid
rule count to `inputHash`, `rulesHash`, and `decisionHash` so reordered but
semantically identical evidence produces the same proposal. Any invalid rule or
blank entity key prohibits automatic matching.

The resolver validates the effective pair after applying defaults of 0.9
for automatic matching and 0.5 for review. A higher review threshold than
the automatic threshold prevents automatic matching. The lead over a runner-up
must be positive and at least the ambiguity margin; gates compare exact
ratios using the canonical decimal spelling of the supplied JSON weights and
thresholds. Scores displayed as Numbers are approximate. Numeric identities
that are unsafe integers are rejected; use strings for exact identifiers.

## Evaluate Purpose-Limited Access

`evaluatePurposeLimitedAccess` evaluates a detailed request against a
default-deny policy and returns a deterministic disclosure receipt. An active
explicit deny takes precedence over any allow. An allow rule must cover every
requested data category; a deny rule matches when any requested category is in
scope. Request and policy timestamps must include `Z` or a numeric UTC offset;
invalid, blank, timezone-less, or nonpositive policy windows fail closed. Any
invalid effective bound in the policy denies the request before an allow rule
can be considered. Attribute conditions require the request attribute to be
present; absence never equals a literal value. Omitted selectors are
unconstrained, while present empty or malformed selectors invalidate the policy
rule and fail closed.

```ts
import { evaluatePurposeLimitedAccess } from "@t2kai/core";

const accessReceipt = evaluatePurposeLimitedAccess(
  {
    policyId: "agency.case-read",
    policyVersion: "1.0.0",
    defaultEffect: "deny",
    rules: [{
      ruleId: "assigned-reviewer",
      effect: "allow",
      roles: ["case-reviewer"],
      purposes: ["benefit-determination"],
      subjectRelationships: ["assigned"],
      dataCategories: ["identity", "case-status"],
      jurisdictions: ["US-WA"],
      effectiveFrom: "2026-01-01T00:00:00.000Z",
      effectiveTo: "2027-01-01T00:00:00.000Z",
      reason: "Assigned reviewers may inspect the minimum case record.",
    }],
  },
  {
    requestKey: "request-2026-08-29-483",
    principalId: "workforce:user-27",
    principalRoles: ["case-reviewer"],
    purpose: "benefit-determination",
    subjectRef: "party:P-483",
    subjectRelationship: "assigned",
    dataCategories: ["identity", "case-status"],
    jurisdiction: "US-WA",
    requestedAt: "2026-08-29T16:05:00.000Z",
    sourceRecordRefs: ["agency.case-api:483"],
  }
);

if (accessReceipt.decision !== "allow") {
  throw new Error(accessReceipt.reason);
}
```

The evaluator is not an authentication token, authorization server, or data
enforcement point. A production caller must authenticate the principal, supply
trusted roles and attributes, enforce the result at the owning system, minimize
the disclosed data, and persist or externally anchor receipts as required.

## Execute and Evaluate a Reference Policy

```ts
import {
  evaluateReferencePolicy,
  evaluateReferenceReplay,
} from "@t2kai/core";

const policy = {
  referencePolicy: {
    rules: [{
      all: [{ path: "metrics.queuePressure", operator: "gte", value: 0.6 }],
      action: "rebalance_route",
    }],
    defaultAction: "hold",
    evaluation: {
      minimumEpisodes: 20,
      minimumImprovement: 0.05,
      confidenceZ: 1.96,
      minimumCoverage: 0.2,
    },
  },
};

const action = evaluateReferencePolicy(policy, currentState);
const replay = evaluateReferenceReplay({
  candidateSpecification: policy,
  baselineSpecification,
  episodes: heldOutEpisodes,
});
```

Replay reports action coverage, paired confidence bounds, low-sample warnings,
and guardrail violations. It rejects blank episode IDs and both duplicate and
conflicting reuse of an episode ID, so repeated evidence cannot inflate sample
size or confidence. It does not invent outcomes for actions missing from the
log.

Each episode in which candidate and baseline choose different actions needs
`behaviorProbability`: the chance with which a random draw chose the logged
action, below 1. Without it the result is `needs_review`, because the estimate
would mix how good an action was with how often it was used.
`contextual_bandit` and `sequential_rl` episodes without any chance are
rejected. A share counted afterwards is not such a chance. To collect this
evidence, run a pilot policy that follows a random draw recorded in the state,
and keep the draw out of the two policies you compare. See the
[migration notes](../../docs/releases/replay-logged-chance.md).

For standalone and MCP replay, each evaluation gate is at least as
strict as both baseline and challenger, with a warning naming effective gates
when the candidate attempted to weaken them. Persisted review additionally
requires independently authenticated and held-out evidence.

`evaluateReferenceReward` rejects conflicting observations tied for the latest
timestamp and mixed-type `sum`, `average`, `minimum`, or `maximum`
aggregations. Set `evidenceMode: "strict"` for new workflows to require the
method-specific source, human-review, comparison, experiment, previous-state,
or control reference declared by the reward contract. The default remains
`legacy` so existing stored observations can be assessed during migration.

### Strict reference replay v2 (experimental)

`@t2kai/core/reference-replay-v2` computes the same replay and returns a receipt
that can be checked again. The [contract](../../docs/releases/reference-replay-v2-proposal.md)
binds the exact ordered evidence, thresholds that baseline and candidate share,
the reviewed baseline, and the package identity that the caller states. The
receipt says whether the result may go to review. It never authorizes a policy,
and a legacy diagnostic is never eligible.

## Persist the Governed Lifecycle

The `@t2kai/core/postgres` subpath owns the `t2k_reference` schema in a database
you provide. `migrate()` is additive and does not delete prior runs. Direct
application `snapshot()` remains complete and unbounded by default; callers can
supply `{ maxRows, maxBytes }` to fail closed on oversized evidence. This is
not pagination or tenant filtering. MCP always uses a bounded whole snapshot,
and oversized requests return an error rather than a misleading partial state.

For larger local reference databases, `snapshotPage({ policyKey, collection,
limit, cursor })` reads exactly one policy's record collection, with up to 100
rows and a 2,000,000-byte limit. Collections are `policyVersions`, `contexts`,
`episodes`, `candidates`, `evaluations`, and `promotions`. Always supply the
explicit policy key and authorize that scope in the calling application.

The first page pins a high-water event sequence; pass the complete returned
`nextCursor` back unchanged with the same policy and collection until it is
null. Later creations are excluded, even when their business timestamps are
earlier than other records. Missing or ambiguous creation events fail closed
instead of silently omitting legacy records. Oversized pages return an error;
retry with a smaller row limit. The cursor is a continuation position, not an
authorization token or signature. The opted-in page limits may be tightened
by a trusted host.

Membership is bounded by immutable creation events, not a multi-request
historic snapshot of mutable fields. A version's current review or deployment
status may change between pages. Each page reports both its original membership
cutoff and current read event sequence as decimal strings. Reward aggregates
and whole-chain verification are separate operations, not silently presented
as per-page results. The local reference API assumes a trusted, dedicated
database/host; global event sequence positions may reveal activity across
policies, so do not expose these cursors as-is in a multi-tenant service.
The additive migration creates lookup indexes for this read path; plan
migration locks on a large database before enabling it.

```ts
import { PostgresReferenceLifecycle } from "@t2kai/core/postgres";

const lifecycle = new PostgresReferenceLifecycle({
  connectionString: process.env.T2K_DATABASE_URL,
});

try {
  await lifecycle.migrate();
  const policy = await lifecycle.createPolicy(
    {
      policyKey: "dispatch",
      label: "Dispatch policy",
      decisionType: "operations.dispatch_overflow",
    },
    { actorType: "agent", actorId: "agent:policy-builder" }
  );
  console.log(policy.id);
} finally {
  await lifecycle.close();
}
```

The reference path freezes the deployed policy hash into each Decision Context,
computes recommendations and rewards rather than accepting caller verdicts,
requires reconciled receipts before closing external-effect episodes, and keeps
training evidence disjoint from held-out evaluation. Policy acceptance,
authorization, evaluation, promotion, and rollback enforce explicit human actors
and separation of duties.

Guardrail failures remain terminal evidence: the business `scalarReward` stays
`null` so objectives cannot trade off a violated guardrail, while the separate
`evaluationReward` receives a fixed `-1` penalty and replay fails any candidate
that reproduces the violating action.

### Replay migration

Log `behaviorProbability` for every `contextual_bandit` and `sequential_rl`
recommendation. Explicitly supply 1 for a known deterministic action.
Historical recommendations with a stored 1 and no record of explicit logging
are ineligible for those modes. Keep the original observations and scores.

In every learning mode, episodes in which the candidate changes the action
support a pass only with a logged chance below 1. The Postgres lifecycle also
compares that chance with its audit record. Stored passes without one no longer
allow a promotion, a staged deployment or a reactivation. Rollback to the exact
version deployed before stays possible.

Training and held-out episodes must have compatible units, the same reward
specification and learning mode, and a current assessment bound to their
observations. Versions may differ within the same policy family. Promotion
requires a passing evaluation bound to that evidence. Earlier failed
evaluations still block promotion. Re-evaluate pending candidates that only
have legacy passes. For an already staged candidate lacking that binding,
create a new candidate and version, evaluate it and repeat human approval.
Deployment and rollback to promoted versions recheck the evidence.

### Persist reconciliation review and lineage

Deterministic `reconcileCanonicalRecords` output remains non-mutating.
Continuing from the `proposal` above, a trusted application may separately
persist a reviewable canonical proposal with the Postgres lifecycle:

```ts
import {
  PostgresReferenceLifecycle,
  computeReferenceReconciliationProposalHash,
} from "@t2kai/core/postgres";

const lifecycle = new PostgresReferenceLifecycle({
  connectionString: process.env.T2K_DATABASE_URL,
});

try {
  await lifecycle.migrate();
  const proposalBody = {
    proposalKey: "party:P-483:revision-1",
    objectType: "party",
    objectKey: "P-483",
    baseRevisionId: null,
    proposedContent: { partyId: "P-483", status: "active" },
    evidence: {
      reconciliationProposalHash: proposal.proposalHash,
      sourceReceiptHashes: proposal.inputReceiptHashes,
    },
    executionReceiptIds: [],
    requiredReviewerRole: "records_steward",
    rationale: "Propose the reviewed source evidence as canonical revision 1.",
  };
  const proposalHash = computeReferenceReconciliationProposalHash(proposalBody);
  const persisted = await lifecycle.createReconciliationProposal(
    {
      ...proposalBody,
      proposalHash,
      idempotencyKey: "party:P-483:proposal-1",
    },
    { actorType: "agent", actorId: "agent:integration-router" },
  );

  const disposition = await lifecycle.reviewReconciliationProposal(
    persisted.id,
    {
      objectType: "party",
      objectKey: "P-483",
      expectedProposalHash: persisted.proposalHash,
      expectedDispositionVersion: 0,
      decision: "approved",
      reviewerRole: "records_steward",
      rationale: "The evidence and authority policy support this revision.",
      idempotencyKey: "party:P-483:review-1",
    },
    { actorType: "human", actorId: "human:records-steward-27" },
  );

  const accepted = await lifecycle.acceptReconciliationProposal(
    persisted.id,
    {
      objectType: "party",
      objectKey: "P-483",
      expectedProposalHash: persisted.proposalHash,
      dispositionId: disposition.id,
      expectedActiveRevisionId: null,
      acceptedByRole: "records_activation_owner",
      rationale: "Activate the independently approved canonical revision.",
      idempotencyKey: "party:P-483:activation-1",
    },
    { actorType: "human", actorId: "human:activation-owner-11" },
  );

  const lineage = await lifecycle.getReconciliationLineage("party", "P-483");
  console.log(lineage?.activeRevision?.id === accepted.revision.id);
} finally {
  await lifecycle.close();
}
```

`executionReceiptIds` refers only to persisted lifecycle execution receipts.
At proposal creation, each linked receipt is copied into immutable
`executionReceipts` evidence with its own digest; the ordered evidence bundle is
bound by `executionEvidenceHash`. Source-mapping receipts and the deterministic
reconciliation proposal can be retained as complete bodies or hashes inside
immutable caller `evidence`.

Proposal creation verifies a caller-supplied self-hash and the current base
revision. Review requires a human with the proposal's declared role. Acceptance
requires a separate human, the approved disposition, the same proposal hash,
and an unchanged active revision. Accepted revisions and activation rows are
append-only. `rollbackReconciliationRevision` activates an exact prior ancestor
without deleting later history. `reactivateReconciliationRevision` provides a
separately governed roll-forward to an exact existing revision; it appends a
new activation rather than copying or rewriting content.
`getReconciliationLineage` returns the object, active revision, proposals,
dispositions, revisions, and all acceptance, rollback, and reactivation events.
Changed idempotent retries, stale calls, cross-object references, duplicate
canonical content, and self-review fail closed.

Call these persistence methods only from trusted application code after the
calling service has authenticated and authorized the actor. The MCP integration
tools do not persist their outputs, and setting `T2K_DATABASE_URL` on the MCP
server does not turn a mapping, reconciliation, entity-link, or access result
into an accepted or active record. Human review and activation remain separate
application gates outside MCP.

### Trust boundary

This package is an application runtime, not an identity provider. Actor types
and IDs are asserted by the calling server. A production integration must
authenticate the caller, map organization roles to actor IDs, authorize each API
operation, and protect the database credential before invoking the lifecycle.
`requiredAuthority` is preserved as decision evidence; the reference package
does not resolve it against an external IAM system.

The same boundary applies to source envelopes and purpose-access requests:
authentication state, authority references, principal roles, purposes,
relationships, and attributes are caller assertions. The deterministic
utilities preserve or evaluate those assertions but do not verify them against
an external identity provider, source system, policy decision point, or records
authority.

Policy/context creation takes a local JSON snapshot before waiting for
persistence. Frozen version and context hashes bind that normalized content;
the reference lifecycle recomputes those bindings before policy acceptance,
deployment and relevant decision execution transitions. `verifyFrozenArtifacts()`
reports the IDs of versions and contexts whose persisted hashes or bindings no
longer agree, from a consistent read-only snapshot. An older context created
with surrounding question whitespace may have hashed the untrimmed value while
persisting the trimmed value. Quarantine mismatched records for review; create a
new reviewed context rather than rewriting its historical hash.

The database triggers prevent ordinary updates, deletes and truncation to
lifecycle events. `verifyEventChain()` recomputes the hash chain from genesis;
it verifies retained event contents and linkage, not completeness against an
external history or all database records. Save a previously verified
`{ eventCount, headHash }` in independent trusted storage and pass that value to
`verifyEventChain(anchor)` to require its exact prefix, allowing valid newer
appends. A missing/mismatched anchor fails verification. An unanchored chain
cannot establish whether a valid suffix was lost. These are integrity checks
under the trusted application/database boundary, not digital signatures or
proof of actor authentication. A database owner or arbitrary writer able to
rewrite content and hashes or alter the schema is outside that boundary;
independent non-repudiation requires external anchoring and access controls.

See the complete runnable flow in
[`examples/harborlight/lifecycle.mjs`](../../examples/harborlight/lifecycle.mjs).

## Call a Hosted Control Plane

Use the client only from trusted server, worker, CLI, or agent-host code. Never
embed a control-plane API key in browser-delivered JavaScript.

```ts
import { T2kClient } from "@t2kai/core";

const t2k = new T2kClient({
  baseUrl: "https://studio.t2k.ai",
  apiKey: process.env.T2K_API_KEY,
});

const graphs = await t2k.listKnowledgeGraphs();
```

The client has a default 30-second end-to-end request deadline (configure
`timeoutMs` up to five minutes) and never follows redirects; configure the
intended API endpoint directly. A timed-out mutation may have completed on
the server, so its outcome must be checked rather than blindly retried.

The hosted service is not a runtime dependency for local validation,
compilation, policy execution, replay, reward computation, or lifecycle
persistence.

## License

Apache-2.0. Contributions require DCO sign-off in the public repository.
