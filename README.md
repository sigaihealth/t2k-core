# T2K Core

T2K is an open semantic contract for governed AI decisions. It separates what
exists, what is true now, what matters, what is allowed, what was recommended,
what a human authorized, what ran, and what happened next.

```text
Decision = Reasoning(Ontology, Facts, Objective, Policies)
Execution = AuthorizedAction(Decision, Capability, Rollback)
Learning = GovernedPromotion(ClosedEpisodes, HeldOutEvaluation)
```

This repository contains the Apache-2.0 standard and portable developer
runtime. The hosted Studio, managed registry, cross-organization knowledge
network, private packs, and customer data are separate products.

## What Is Implemented on `main`

- the versioned ontology-pack specification and exact JSON Schema;
- strict manifest validation through the published schema;
- deterministic pack compilation, dependency resolution, and semantic hashes;
- typed graph, claim, decision, execution, observation, and learning contracts;
- governed source mapping with schema-drift, late-arrival, idempotency, and
  field-level provenance receipts;
- deterministic canonical-record reconciliation with receipt self-consistency
  checks, explicit authority ranking, preserved alternatives, and non-mutating
  proposals;
- persisted reconciliation review with immutable proposals and human
  dispositions, snapshotted execution evidence, append-only canonical
  revisions, lineage, exact rollback, and governed reactivation;
- reversible, evidence-scored entity-resolution proposals that route ambiguous
  candidates to human review;
- deterministic purpose-limited access evaluation with explicit-deny
  precedence, mandatory default deny, and hashed disclosure receipts;
- a server-side REST client for the hosted control plane;
- an executable reference policy and held-out replay evaluator;
- deterministic reward computation and per-policy aggregation;
- experimental ontology-bound graph functions, bounded read-only execution,
  explicit evidence receipts, independent V2 evaluation, and provider-neutral
  candidate generation with development-case repair;
- a Postgres reference lifecycle with frozen contexts, authorization, execution
  receipts, observations, promotion, exact rollback, and a hash-chained ledger;
- conformance fixtures and an independently runnable synthetic example;
- a tested `create-t2k` scaffolder for local governed-decision and
  integration-hub projects;
- a safe local stdio MCP adapter with read-only defaults, a fixed agent identity
  for opt-in lifecycle writes, four non-mutating integration tools, and no
  agent-accessible human-governance transitions.

## Patch candidate preparation

This checkout stages Core 0.12.1-rc.1, MCP 0.7.1-rc.1, and create-t2k 0.8.1-rc.1 with governed-evidence integrity fixes. The candidate is not published or accepted by Studio. See [candidate notes](docs/releases/0.12.1-rc.1.md). The commands below retain the current stable registry versions.

## Current release: 0.12

| Package | Version |
| --- | --- |
| `@t2kai/core` | 0.12.0 |
| `@t2kai/mcp` | 0.7.0 |
| `create-t2k` | 0.8.0 |

MCP and both generated project types pin Core 0.12.0 exactly. New since 0.11:

- **Replay needs logged chances.** Where two policies choose different actions,
  the logged action needs the chance with which it was drawn, below 1. Without
  it the result is `needs_review`. Before, a worse action could pass only
  because of how often each action had been used.
- **A graph function can require a link.** A missing link then gives
  `needs_review`. Before, the entity dropped out of an answer that looked
  complete.
- **Strict replay receipts** (experimental). `@t2kai/core/reference-replay-v2`
  binds a result to its evidence, the reviewed baseline and the stated build.
- The compiler names a version range that it cannot read, and OWL lineage
  follows up to 66 transitive links instead of 21.

Read the [upgrade notes](docs/releases/0.12.0.md) before you replay stored
evaluations or run accepted graph functions on this version.

### Earlier releases

Core 0.11.0 adds `@t2kai/core/answer`, `@t2kai/core/composite-answer` and
`@t2kai/core/shadow-review`: answers with receipts that can be replayed, and an
offline review of a candidate policy. See the
[upgrade notes](docs/releases/0.11.0.md).

Core 0.10.0 adds `@t2kai/core/owl-lineage`. Follow an inferred fact
through intermediate conclusions to its supporting assertions and
schema, replay a report, and compare the effects of a graph edit.
See the [worked example](docs/releases/0.10.0.md).

Core 0.9.0 adds `@t2kai/core/owl-proofs`. Generate SPARQL proof queries
from OWL property chains and validate the returned paths against an
independent copy of the asserted graph. See the
[upgrade notes](docs/releases/0.9.0.md) for the supported scope.

Core 0.8.2 counts a repeated source event once across processing watermarks.
It preserves required reviews and rejects conflicting evidence for the same
key. See the [migration notes](docs/releases/0.8.2.md) for older receipts.

Core 0.8.1 fixes graph compilation when an ontology includes a multi-field
source mapping. See the [patch notes](docs/releases/0.8.1.md) for upgrades.

Core 0.8.0 checks the reward rules and observations behind a policy before
promotion and rollback. Equivalent source property names now lead to one
conflict review. Graph receipts distinguish inspected facts from evidence
that supports a specific decision. MCP 0.5.0 and create-t2k 0.6.0 pin
Core 0.8.0. Read the [upgrade notes](docs/releases/0.8.0.md) before
replaying stored assessments or reusing accepted graph functions.

## Quick Start

Requirements: Node.js 20.10 or newer and npm.

```bash
npx create-t2k@0.8.0 my-decision-loop
cd my-decision-loop
npm start
```

`npm start` validates and compiles an editable ontology, compares a baseline and
challenger on disjoint held-out evidence, and produces a recommendation that
still requires human authorization.

The generated decision-loop project also includes an optional persisted local
lifecycle:

```bash
npm run db:up
npm run lifecycle
```

Use `npm run db:down` to stop the local containers while preserving the database
volume. Use the explicitly destructive `npm run db:reset` only when you intend
to delete the disposable lifecycle data.

Generate a governed integration-hub project instead:

```bash
npx create-t2k@0.8.0 my-integration-hub --profile integration-hub
cd my-integration-hub
npm start
```

This profile maps two independent synthetic sources onto one canonical party,
preserves conflicting evidence, applies an explicit authority policy, proves
order-independent reconciliation, and emits a pending human-review packet. See
the [integration-hub tutorial](docs/INTEGRATION_HUB_TUTORIAL.md) for the full
ontology, agent, persistence, lineage, rollback, and reactivation path.

## Explore the Repository Examples

For an offline, governed candidate review on synthetic logged outcomes, run
`npm run example:shadow-review`. The staged
[shadow review profile](docs/SHADOW_REVIEW.md) freezes training evidence, checks
disjoint held-out episodes and guardrails, produces an independently replayable
report and pins a prior rollback version without activation or causal claims.

**First answer (staged development checkout):** run `npm run example:first-answer`
to compile a reviewed graph query, see its source evidence, replay a portable
receipt, reject a tampered answer, and observe a missing-evidence review state.
No database, API key, or model is required. See the
[First Answer walkthrough](examples/harborlight-reasoning/FIRST_ANSWER.md).
This example exercises the answer API from this checkout, not a published npm
release.

From a contributor checkout prepared as described below, run the synthetic
Harborlight decision and replay example:

```bash
npm run example:harborlight
```

It validates and compiles a fictional field-service ontology, then evaluates a
challenger against a disjoint 20-episode holdout. Both policies have logged
action support; the evaluator computes the result rather than accepting caller
supplied metrics.

For the experimental typed graph-function runtime, run:

```bash
npm run example:harborlight:reasoning
```

This composes dispatch feasibility checks over a frozen synthetic graph, returns
claim evidence and exclusions, and compares a repaired function with a deliberately
faulty baseline on 15 labeled cases. See [Graph functions](docs/GRAPH_FUNCTIONS.md)
for the API, interpretation, and limits. The example runs from this checkout;
the experimental runtime itself ships in the stable 0.5 package.

Run the synthetic public-benefits integration example:

```bash
npm run example:public-benefits-profile
```

This compiles a shared ontology across mainframe, secondary-registry, batch,
authenticated API, and document-derived inputs; emits source and mapping
receipts; reconciles competing canonical values under an explicit authority
policy; detects drift, replay, and late arrival; proposes reversible entity
links; and evaluates purpose-limited access. It contains no claimant data and
does not emulate an agency deployment.

Run Harborlight through the persisted closed loop:

```bash
docker compose -f examples/harborlight/compose.yml up -d --wait
npm run example:harborlight:lifecycle
docker compose -f examples/harborlight/compose.yml down -v
```

This records 24 authorized episodes with reconciled execution receipts and
observed outcomes, computes held-out replay, promotes the candidate through an
independent human role, and proves exact rollback.

### Run the integration-hub demo app

The repository also includes a browser tutorial built directly on the public
core APIs. From a contributor checkout:

```bash
npm ci
npm run build --workspace @t2kai/core
npm test --prefix examples/integration-hub-demo
npm run smoke --prefix examples/integration-hub-demo
npm start --prefix examples/integration-hub-demo
```

Open <http://127.0.0.1:4173>. The demo maps three synthetic agency schemas,
preserves receipt-bound conflicts, proves proposal stability across all six
input permutations, routes an ambiguous reversible entity link to review,
compares allow and default-deny access receipts, and records only an in-memory
human disposition. It does not activate a canonical revision, merge an entity,
or enforce access. Follow the
[integration-hub tutorial](docs/INTEGRATION_HUB_TUTORIAL.md) for the complete
walkthrough and safe experiment rules.

## Connect an MCP Host

Connect an MCP host without a database or credentials:

```json
{
  "mcpServers": {
    "t2k": {
      "command": "npx",
      "args": ["-y", "@t2kai/mcp@0.7.0"]
    }
  }
}
```

This safe default exposes ontology validation and compilation; reference
policy, replay, and reward computation; and read-only source mapping,
reconciliation, entity-link, and purpose-access evaluation. These four
integration tools are independent computations: mapped results can feed
reconciliation, while entity-link and purpose-access evaluation do not form
later stages of one automatic pipeline. Setting `T2K_DATABASE_URL` adds the
separate lifecycle tool set; it does not persist or activate any integration
tool output. See [docs/MCP.md](docs/MCP.md) before enabling lifecycle
persistence or agent writes.

## Install the Packages

The canonical npm package is `@t2kai/core`. The namespace mirrors `t2k.ai`;
the shorter `@t2k` namespace belongs to an unrelated npm user.

```bash
npm install @t2kai/core@0.12.0
npm install @t2kai/mcp@0.7.0
```

```ts
import {
  T2kClient,
  evaluatePurposeLimitedAccess,
  evaluateReferencePolicy,
  evaluateReferenceReplay,
  executeSourceMapping,
  reconcileCanonicalRecords,
  resolveEntityCandidates,
  validateOntologyPackManifest,
} from "@t2kai/core";
import { compileOntologyPackSet } from "@t2kai/core/compiler";
import { PostgresReferenceLifecycle } from "@t2kai/core/postgres";
```

`@t2kai/core@0.12.0` includes the governed source-mapping,
canonical-reconciliation, entity-resolution, and purpose-access exports plus
the persisted reconciliation review and lineage path documented in the core
guide.

See [packages/core/README.md](packages/core/README.md) for API examples and
[packages/mcp/README.md](packages/mcp/README.md) for MCP modes and security, and
[spec/v1.0/README.md](spec/v1.0/README.md) for the normative contract. The
non-normative pre-v1 migration path is documented separately in
[COMPATIBILITY.md](COMPATIBILITY.md).

## Project Boundaries

| Open here | Separate hosted product |
| --- | --- |
| Specification and schema | Managed semantic registry |
| Compiler and typed contracts | Multi-tenant Studio operations |
| Reference policy, reward, replay, local Postgres lifecycle, and human-reviewed canonical revision history | Fleet shadow/canary orchestration |
| Governed source mapping, non-mutating canonical reconciliation, reversible entity resolution, and purpose-access receipts | Managed connector transport, enterprise IAM enforcement, and compliance operations |
| Scaffolder, local MCP adapter, conformance kit, and synthetic examples | Private packs and verified fact corpus |
| API client | Enterprise identity, managed service operations, and SLAs |

The source-integration, reconciliation, and purpose-access utilities are
deterministic reference functions. They do not fetch or mutate source systems,
authenticate principals, enforce an IAM decision, persist receipts, merge
entities, or promote source data or proposals to accepted authority; the
calling application owns those controls.

Public access, mapping, reconciliation, and entity-resolution inputs are
snapshotted once as JSON-compatible own data before evaluation. Inherited
properties and getters are never decision evidence; own accessors, cycles,
sparse arrays, and non-JSON values fail closed. Callers should pass parsed JSON
or ordinary data records, not behavior-bearing domain objects.

## Contributing

Contributions use the [Developer Certificate of Origin](DCO.md), not a CLA.
Every commit must include a `Signed-off-by` line. Start with
[CONTRIBUTING.md](CONTRIBUTING.md), [GOVERNANCE.md](GOVERNANCE.md), and
[SECURITY.md](SECURITY.md).

Prepare a contributor checkout and run the complete verification suite:

```bash
git clone https://github.com/sigaihealth/t2k-core.git
cd t2k-core
npm ci
npm run check
```

`npm run check` is the maintainer-grade suite: type checking, unit tests,
conformance, examples, package smoke tests, and the production dependency
audit. Use `npm run example:scaffold` to exercise a freshly generated project
against a clean local `@t2kai/core` tarball.

Apache-2.0 covers the code and specification. T2K names and marks remain subject
to [TRADEMARKS.md](TRADEMARKS.md).
