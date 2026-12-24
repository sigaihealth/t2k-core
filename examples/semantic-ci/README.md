# Semantic CI: review an ontology change before promotion

This offline, read-only **experimental** regression gate recomputes bounded OWL lineage and deterministic graph-function answers on before/after snapshots. It is not a release or authorization mechanism. A reviewed semantic change may gain, lose or change facts/answers intentionally; it passes only when the explicitly reviewed delta and every labeled business case match the runtime. Missing evidence is expected to yield `needs_review`, not a fabricated zero or empty complete answer.

## Run the synthetic example

From the repository with Node 22:

```sh
npm ci
npm run build --workspace @t2kai/core
node examples/semantic-ci/make-manifest.mjs > /tmp/review.json
node scripts/semantic-ci.mjs /tmp/review.json --reviewed-sha256 "$(cat examples/semantic-ci/reviewed.sha256)"
npm run test:semantic-ci
```

The example pins the byte SHA-256 of one deterministic fixture manifest. It uses fictional crews. A revised ontology reclassifies a crew from Contractor to Worker while retaining Crew as an explicitly asserted type. A change to source capacity increases feasible options from one to two. An incomplete-evidence case stays unresolved; a high-demand case stays complete with zero matching rows. The two views are independent synthetic fixtures, not a verified RDF-to-typed-graph mapping.

Expected: 2 asserted additions, 1 removal, 1 gained and 1 lost inferred fact, 1 fact with changed support, all 3 cases pass on each side. Inspect `cases[].answerChanged`, `evidenceChanged`, result hashes and explicit statuses. Report authorization is always `not_authorized`.

## Prepare your own review

1. Collect the same single graph scope for each revision as bounded RDFJS-like JSON quads (no remote fetches), a versioned ontology compilation input, a graph-function definition bound to the corresponding ontology resolution hash, and a separately labeled `t2k.graph-evaluation.v2` suite for each side. Use the synthetic fixture as a manifest structure example.
2. Review the expected asserted additions/removals and inferred gained/lost/changed sets as exact `{s,p,o}` objects using the runtime's term representation. Compare and label the business cases independently; matched case IDs, graph keys, argument values and compatible function signatures are mandatory. Use distinct case inputs and pin all cases to 100% accuracy with minimumCases equal to case count, minimumImprovement zero. Explicit unknown uses status `needs_review` and value null. Use exact supporting/considered evidence modes when the reviewer has complete evidence expectations; subset labels do not establish exhaustive evidence.
3. Store these inputs and labels in a `t2k.semantic-ci.v1` JSON manifest. Assign a review ID; have an independent reviewer inspect the source snapshots, mappings, schema and expected results, then pin the file SHA-256 in a trusted CI setting separate from the candidate branch. A digest is integrity, not signer identity. Execute the gate from trusted reviewed code with a pinned runtime build; a candidate must not control the implementation of its own gate. Do **not** recompute the pin automatically during a candidate build.
4. Run the command above with the reviewer-supplied digest. Exit status: 0 = all reviewed labels and delta matched; 1 = computed unexpected delta or labeled answer failure; 2 = invalid manifest, scope, compilation, runtime or bounded replay failure. CI must block on either nonzero status. Human review/activation remains separate.

## Important limits

- The Core lineage profile is bounded; it does not implement complete OWL reasoning, SHACL validation, arbitrary SPARQL evaluation, or GraphDB/Neo4j parity for general graphs. Anonymous blank labels can change when serializers change; replay and asserted diff require trusted consistent labels. Compare inferred impact under the documented lineage semantics; a lost inferred fact means it is absent from the new closure, not that every possible OWL reasoner disproves it.
- A paired graph-function suite is recomputed twice, independently of RDF lineage. This workflow does not authenticate snapshots, prove the typed graph was mapped correctly from RDF, discover every downstream application/query, guarantee exhaustive dependency coverage, or validate arbitrary LLM answers. Add cross-model mapping review/fixtures, saved-function inventory, and additional suites per impacted workspace before production adoption.
- The output displays case answers and triple terms and may contain sensitive data. Run only within the authorized scope and retain the full manifest and report under the same access controls. No production integrations, publication or deployment occur.
- The 16 MiB manifest limit is a CLI guard, in addition to runtime reasoning limits. A larger workload needs reviewed partitions and resource budgets, not an unbounded override. Resource errors are not evidence of falsity.
