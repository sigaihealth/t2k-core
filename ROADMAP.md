# Public Roadmap

This roadmap distinguishes implemented behavior from intended architecture.
Dates are deliberately omitted until maintainers can defend them.

## Experimental graph functions

The bounded foundation below shipped in Core 0.5.0 and remains experimental.

- Separate, typed executable artifacts compiled against ontology definitions
- Bounded read-only graph operators with evidence and explicit unknown results
- A runtime-computed evaluator and a 15-case synthetic Harborlight experiment
- Bounded automatic function authoring with compiler and development-test feedback
- Typed program schemas, ontology dependency context, and explicit capability preflight
- Structured answer/evidence diagnostics and awaited completed-attempt checkpoints
- Shipped in Core 0.6.0: explicit entity `distinct` for
  multi-path capacity queries, with merged evidence, conservative unknown
  propagation, deterministic resource accounting and reviewed generation support.
  Core 0.5.0 does not support this operator.
- Core 0.7.0 adds opt-in exact supporting and considered evidence claim sets,
  contradictory-label preflight, and bounded missing/extra development diagnostics.
  Existing cases retain required-subset behavior and their hashes.
- Core 0.8.0 narrows answer and exclusion evidence, preserves inspected edges,
  and stabilizes projection diagnostics. Review affected exact evidence sets.
- Core 0.12.0 adds opt-in required links: an entity without the link leads to
  `needs_review` instead of dropping out of a complete answer.
- Still future work: schema/mapping-change evaluation, public MCP exposure,
  maintained views, cross-project reuse, and optional logical reasoning

Hosted registry review, activation, and Studio UI are separate application
capabilities outside this public Core package. Core returns computation and
evaluation receipts with `authorization: "not_authorized"`.

## Shipped in 0.1

- Exact JSON Schema validation for current T2K ontology packs
- Deterministic pack compilation and dependency resolution
- Typed contracts and hosted-control-plane client
- Reference rule policy execution
- Held-out inverse-propensity replay with coverage and guardrail gates
- Per-policy reward aggregation
- Conformance fixtures and synthetic Harborlight replay
- Provenance-backed `@t2kai/core@0.1.0` and `create-t2k@0.1.0` npm releases
- Tested `create-t2k` local project scaffold and public `npx` quickstart

## Shipped in 0.2

- Deterministic reward-vector assessment with guardrail-blocked scalarization
- Local Postgres reference schema and transactional lifecycle API
- Frozen Decision Context policy bindings and computed recommendations
- Human authorization and segregation of duties across review transitions
- Reconciled execution receipts with mandatory rollback contracts
- Provenance-bearing observations, computed rewards, and closed episodes
- Disjoint held-out replay, candidate promotion, exact rollback, and active policy lookup
- Non-weakenable evaluation gates and atomic or staged promotion deployment
- Hash-chained, append-only lifecycle event ledger with verification
- Persisted Harborlight and `create-t2k` golden paths tested on PostgreSQL 16

## Shipped in 0.3

- Opt-in executable source mappings with schema-drift, late-arrival,
  idempotency, replay, identity, and human-checkpoint controls
- Deterministic mapping receipts with field-level provenance and explicit
  authentication, authority, classification, purpose, and retention assertions
- Non-mutating canonical reconciliation with preserved alternatives, explicit
  authority priorities, integrity checks, and fail-closed human-review routing
- Reversible evidence-scored entity-link proposals and purpose-limited access
  receipts with explicit-deny precedence and default deny
- Fully synthetic public-benefits integration profile covering independent
  source systems, reconciliation, entity linking, and access evaluation
- Safer generated-project database lifecycle commands: `db:down` preserves the
  volume and the explicitly destructive `db:reset` removes it

## Shipped in 0.4

- A distinct `create-t2k --profile integration-hub` quickstart with two
  independent synthetic sources, shared canonical identity, preserved
  conflicts, explicit authority ranking, deterministic reconciliation, and a
  pending human-review evidence packet
- Immutable reconciliation-proposal persistence with explicit human
  dispositions, required-role and proposer/reviewer separation checks, and
  approval-gated accepted canonical revisions
- Append-only canonical revision and activation history, repeatable-read
  lineage, stale-base rejection, exact ancestor rollback, and governed
  reactivation of an existing revision
- Snapshotted and digested linked execution evidence, composite lineage
  constraints, serialized idempotent transitions, and fail-closed migrations
- A technical integration-hub tutorial covering the ontology layer,
  human-plus-AI roles, safe agent workflow, persistence gates, and production
  boundaries

## Shipped in `@t2kai/mcp` 0.1

- Local stdio adapter over the same public compiler, policy, replay, reward, and lifecycle contracts
- Database-free semantic mode and optional lifecycle read-only mode
- Explicit agent-mutation mode bound to one server-configured agent identity
- Deliberate exclusion of human approval, authorization, closure, evaluation, promotion, deployment, and rollback tools
- Protocol-level boundary tests, PostgreSQL integration coverage, and clean-tarball stdio smoke test

## Shipped in `@t2kai/mcp` 0.2

- Runtime dependency aligned with `@t2kai/core@^0.3.0` so MCP installations use
  the same released validation and reference runtime as direct core consumers

## Shipped in `@t2kai/mcp` 0.3

- Safe-default read-only tools for governed source mapping, non-mutating
  canonical reconciliation, reversible entity-link proposals, and
  purpose-limited access evaluation
- Strict closed-world input schemas that reject persistence, credentials,
  merge requests, caller-supplied approval state, and unsafe object keys
- Protocol and packed-stdio coverage for determinism, receipt integrity,
  default deny, malformed expansive inputs, and the existing human-governance
  boundary

## Next

- More negative conformance fixtures and cross-language test vectors
- Signed pack artifacts and registry interoperability profile

## Hosted, Not Planned for This Repository

- Multi-tenant Studio UI and managed registry operations
- Cross-organization graph exchange and attestation network
- Private industry packs and customer knowledge
- Managed connectors, enterprise identity, compliance exports, and SLAs
- Fleet-level shadow, canary, monitoring, and cohort rollout

Roadmap items are proposals, not commitments. A feature is shipped only when it
is present on `main`, documented, and covered by executable tests.
