# First answer in under 15 minutes

A short local walkthrough for the **staged** answer receipt API. It reuses the
reviewed synthetic Harborlight ontology, graph and typed dispatch query. There is
no database or Docker setup, no AI account, no API key, and no external data.

## Run

Prerequisites: Node 20.10+ and npm; a checkout of the branch containing this
example and experimental answer API. Dependencies must already be cached for
the install to be offline. Otherwise the initial lockfile install requires
registry access; execution and verification themselves are offline.

From the repository root:

```sh
npm ci
npm run example:first-answer
```

The example builds Core from this checkout and verifies the answer before printing
it. This is a local development example, not a promise that the new answer API
is available in any currently published npm version.

Expected output includes one feasible crew, its source evidence, failed
alternatives, the snapshot hash and these acceptance checks:

```text
Answer: crew-a via route-a, 4 available hours.
Exact portable replay: PASS
Tampered answer (even after recalculating hashes): REJECTED
Wrong snapshot: REJECTED
Missing availability: needs_review (no answer)
Action authorization: not_authorized
```

A failed assertion exits nonzero. Inspect the JSON, including the complete
positive answer and missing-evidence receipt, after that first build:

```sh
node examples/harborlight-reasoning/first-answer.mjs --json > first-answer.json
```

The file includes synthetic graph-local identifiers, source references,
claim revisions, trace, exclusions, scope, hashing metadata and result.
Real receipts may contain sensitive material; do not copy them across
authorization boundaries.

## What to learn

1. The host loads a trusted graph and reviewed ontology, then compiles a typed
   graph function. The graph pins the ontology resolution and authorized view.
2. A frozen snapshot and fixed arguments determine the query result.
3. The receipt contains supporting evidence and a replay binding. Verification
   independently reconstructs the computation from trusted inputs and compares
   the entire candidate receipt.
4. Changing a number or moving the receipt to a different snapshot fails
   verification even if someone recalculates its unkeyed hashes. A missing
   required claim produces a review state rather than an invented answer.
5. No answer receipt approves dispatch or establishes source truth. Completeness of
   an LLM's evidence selection, correctness of natural-language text, and live
   freshness at verification time are not proven by replay. The example's
   local build digest is a fingerprint, not a signed artifact attestation.

Read the fixture and [answer receipt contract](../../docs/ANSWER_RECEIPTS.md)
to adapt the pattern to an independently authorized graph and reviewed query.
For evaluation and baseline comparison, use the existing
`npm run example:harborlight:reasoning` walkthrough.
