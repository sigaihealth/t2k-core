# Experimental portable answer receipts (t2k.answer.v1)

The `@t2kai/core/answer` entry point replays selected evidence from two deterministic engines:
a reviewed graph function, or one positive RDF fact in the bounded OWL profile.
Both return a JSON-portable receipt pinned to a host-selected question, graph,
snapshot timestamp, ontology hash and build hash. Neither can authorize an action.
The host must independently load the original input, authorize graph access,
compile the reviewed function, and verify runtime/build metadata. Never construct
the trusted verification inputs solely from a candidate receipt.

```ts
import { createAnswerReceipt, verifyAnswerReceipt } from "@t2kai/core/answer";
const receipt = createAnswerReceipt({
  method: "graph_function",
  scope: { questionRef, graphKey, asOf, expectedSnapshotHash, ontologyHash, runtimeBuildHash },
  compiled, graph, arguments: reviewedArguments,
});
const accepted = verifyAnswerReceipt(trustedInput, JSON.parse(JSON.stringify(receipt)));
```

- A graph-function receipt contains the native result, exact considered and
  supporting claims, source locators, exclusions, trace, replay bindings,
  issues, and the graph's adapter-asserted completeness and function freshness
  limit. Numeric aggregates are supported only when the reviewed graph-function
  runtime supports them; counts have unit `count`. Other numeric units are
  intentionally unspecified until trusted dimensional mapping is implemented.
- An OWL fact receipt contains the selected fact, recursively reachable evidence
  with asserted/inferred flags and ordered premises, plus the exact referenced
  asserted statements and axioms in the pinned graph. Its source locator is the
  trusted source reference together with the exact RDF triple. Compute the
  snapshot digest with `computeOwlAnswerSnapshotHash(quads)`. OWL graph/ontology
  labels, time and runtime artifact digest are host-supplied; the combined
  asserted graph digest (including axioms) is recomputed, not a separate
  external ontology artifact. Coverage is unknown and missing entailment
  returns needs_review, not a negative fact. The bounded profile deliberately
  does not claim unrestricted OWL entailment or exhaustively enumerate all proofs.
- The verifier reconstructs the expected receipt, compares its entire JSON shape,
  and rejects surplus, omitted, or altered evidence even if an attacker
  recomputes receiptHash. The hash is **not** a signature or an authenticity check.
  A positive receipt verifies replay of the selected computation, not truth of an
  asserted claim, validity of a source's content, completeness of an LLM's
  evidence selection, authorization, or correctness of natural-language text.
  Freshness in graph mode is relative to the pinned snapshot clock; callers
  deciding **now** must select a fresh authorized snapshot.
- All receipts may contain sensitive data. Use the original graph's access
  policy; keep proofs local unless export is independently authorized. No
  network, provider or graph-write operation is part of replay.
- The exported schema `@t2kai/core/schema/t2k-answer.v1.json` describes
  the wire shape. Shape validation is not replay. Exact replay with independently
  trusted inputs is required. Oversized or failed executions do not produce a
  receipt; use an explicit error channel rather than a fabricated answer.

The first fixtures cover field-service dispatch with a deterministic count,
missing/stale/conflicting facts and a separate synthetic dental inverse relation
with omitted proof and changed snapshot tests. This is an additive local
prototype originally based on Core 0.10.0, introduced in the separately
versioned 0.11.0-rc.2 candidate and carried forward in the 0.11.0 stable
release draft. Hosted acceptance is not established by this draft. Remaining work: domain-independent
multi-step answer plan (including composable graph/OWL and dimension-checked
business calculations), robust trusted source assertions and provider-specific
retrieval selection/coverage, durable snapshots and signatures, public
MCP/Studio integration, and a separately reviewed migration from the dental-only
format.

## Related additive composite profile

The staged [composite answer receipt](COMPOSITE_ANSWER_RECEIPTS.md) nests
these v1 components under a separately versioned inference-gated aggregate
contract. The original v1 wire shape and entry point remain unchanged.
