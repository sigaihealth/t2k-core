# Experimental composite answer receipts

The new additive module `@t2kai/core/composite-answer` combines one reviewed
positive OWL/RDF conclusion with a rooted typed graph aggregate. It uses the
existing `t2k.answer.v1` receipts as independently replayable components,
without changing those wire schemas or existing import paths. Its new outer
wire contract is `t2k.composite-answer.v1`, with schema at
`@t2kai/core/schema/t2k-composite-answer.v1.json`.

## Bounded operating model

A host supplies **both** independently authorized graph snapshots, a compiled
reviewed graph function and arguments, the selected RDF fact, and a reviewed
composition plan. The host must load them independently of the receipt being
verified.

```ts
import {
  createCompositeAnswerReceipt, verifyCompositeAnswerReceipt,
} from "@t2kai/core/composite-answer";

const receipt = createCompositeAnswerReceipt({
  owl: independentlyLoadedOwlInput,
  graph: independentlyLoadedGraphInput,
  plan: approvedPlan, // see CompositeAnswerPlan type
});
const ok = verifyCompositeAnswerReceipt(trustedInput, JSON.parse(JSON.stringify(receipt)));
```

Both scopes must match the same question, logical graph key, snapshot time,
reviewed ontology resolution hash and runtime build digest. Their separate RDF
and typed graph snapshot hashes are independently computed and pinned. The RDF
snapshot includes asserted axioms; its ontology hash and logical graph key are
host declarations. This does not prove a semantic equivalence between an RDF
ontology and a T2K ontology manifest. The typed graph resolution is actually
checked against the graph function. The host remains responsible for checking
scope permissions, actual build digests, and the reviewed ontology alignment.

The positive RDF conclusion must be reproduced before the aggregate can be
returned. The plan contains one independently reviewed crosswalk (RDF subject
or object IRI, typed entity ID, argument name, source reference, source locator,
and observed timestamp). A single lookup rooted at that argument is required;
the typed function must return a scalar aggregate. It is not valid to use an
unrelated OWL proof as a badge for an unrelated calculation.

Numeric aggregates must project a single declared typed property. Numeric
filters also affect row membership, including when the final result is a count.
The bounded profile therefore accepts only numeric property-to-property
comparisons, with matching host-reviewed units. Numeric comparison literals,
external arguments and conversions are not supported. The reviewed unit
dictionary must specify exactly the numeric properties used for comparisons or
the output. Every *considered* claim for any such property (including an
excluded row) must have a matching unit record bound to its claim ID/revision and
a source locator present in that claim's evidence. Units must agree exactly.
Units are reviewed host declarations, not inferred from property names or
automatically extracted from source files, and their source authenticity is not
proven. There is no dimensional arithmetic between properties.
A count uses unit `count` and basis `rows`, not a claim of entity uniqueness:
use a reviewed distinct step when counting entities. Duplicate contributors in
a numeric sum also retain the graph program's declared row semantics. Avoid
double counting by an independently reviewed function and regression tests.
Existing numeric semantics are JavaScript finite numbers, not exact decimal
accounting.

## Fail-closed behavior

- Scope, snapshot hash, lookup binding, unit binding, and malformed contract
  failures throw; verification returns false. Do not treat an input exception
  as a factual conclusion.
- The adapter must attest complete graph and RDF views in the host-authorized
  scope. The absence of such coverage yields `needs_review` without a
  calculation. This is an adapter assertion, not OWL completeness or a
  guarantee that facts elsewhere are absent.
- Freshness is evaluated against the host-provided independent evaluation
  timestamp and a pinned snapshot time. The stricter of the function limit
  and plan limit applies. The snapshot, RDF observed time, crosswalk and reviewed unit
  bindings must be current. Every graph claim considered during the aggregate
  and every selected unit record must also be current. Claims whose validity
  ends on or before the evaluation time are rejected conservatively. This is conservative:
  even a considered old excluded claim blocks this composite profile. OWL
  facts have snapshot-level freshness only; per-triple evidence freshness
  requires a separately modeled source adapter.
- Missing entailment or graph uncertainty produces `needs_review`; no
  negative entailment is inferred. Missing, mismatched, or stale unit evidence
  likewise produces `needs_review`. For all review results, `graph` and
  `calculation` are null. An independently reproduced selected OWL proof may
  be included for diagnosis, but is not permission to use a numeric result.
- A complete receipt includes both exact component proofs, selected units,
  selected calculation, crosswalk and unit dictionary locators, independent
  snapshot and build bindings, plan/OWL-request/function/arguments hashes, and
  `authorization: "not_authorized"`.

The verifier reconstructs the entire expected receipt from independent inputs.
It never trusts hashes in the candidate as a signature, never executes arbitrary
model code or generated SPARQL, and cannot authorize an operational action.
It verifies the selected entailment and calculation, not source authenticity,
identity, real-world truth, exhaustiveness of possible OWL derivations,
completeness or quality of LLM evidence selection, natural-language answer
correctness, or decision legality. Treat receipts as sensitive graph data;
scope and export review belong to the host.

## Tests and migration boundary

Synthetic dispatch and unrelated building energy-meter examples combine an
inverse-property inference and rooted typed count or sum (hours/kWh).
Tests reject incorrect scope, selected fact, tampered and rehashed nested
receipts, changed snapshot, stale or missing evidence, mixed/missing/stale unit
annotations, unit records for a different revision or source, and incomplete
coverage. Shape validation is not sufficient; exact replay is mandatory.

The prior `t2k.answer.v1` schema, entry point and output are preserved.
Consumers may render each nested v1 receipt separately but must display the
outer composite status before reporting a numerical answer, and must never
infer authorization from a complete result. Do not silently treat the new
contract as equivalent to the dental-specific `t2k.dental-answer.v1` proof
format. A future reviewed migration must bind all dental-specific exclusions,
calculations and assertions before replaying those cases under any new schema.
This first composite profile does not implement cross-graph joins, automatic
identity matching, arbitrary multi-step DAGs, multi-unit conversion or signatures.
