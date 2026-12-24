# Semantic review → release preflight (offline experimental adapter)

The semantic CI regression report supplies deterministic evidence; it is not itself authority to publish, accept or activate. This fixture-backed release-check CLI connects that report to the exact before/after revision and a trusted, current human governance disposition without adding any server write path. A successful response says `eligible_for_authorized_transaction` **and** `authorization: not_authorized`. No database, network, external call, promotion, release or rollback is performed.

## Run the synthetic example

```sh
npm run build --workspace @t2kai/core
node examples/semantic-release/make-fixture.mjs /tmp/semantic-release-demo-unique
D=/tmp/semantic-release-demo-unique
node scripts/semantic-release.mjs "$D/manifest.json" "$D/report.json" "$D/artifacts.json" "$D/trusted-state.json" --trusted-state-sha256 "$(cat "$D/trusted-state.sha256")"
npm run test:semantic-release
```

The generator creates a fresh directory only, with fictional crew data, fictional human actors/roles, an invented external verifier and synthetic query/SHACL receipts. Its generated pin demonstrates integrity checks only; it is not an authenticated approval, a real SPARQL/SHACL validation or a production release. In production a separate authenticated verifier must execute the applicable check against the exact revision before issuing the stored receipt.

Run again into another fresh directory with `--unknown` after the directory argument. That fixture's semantic CI report passes a reviewed expected abstention, but release is blocked because the strict release policy requires known, complete, passing results on both revisions for every required case. CLI exit 0 indicates only offline preflight eligibility; exit 1 means blocked, including invalid files, stale baseline, mismatched approvals or incomplete evidence.

## Immutable inputs and required trust

The adapter accepts the original `t2k.semantic-ci.v1` manifest bytes, its `t2k.semantic-ci-report.v1` report bytes, and a `t2k.semantic-release-artifacts.v1` JSON bundle containing before/after query and SHACL text. It reruns the original bounded semantic CI gate from the manifest and requires exact semantic equality with the provided report. The reviewed proposal also binds byte-level hashes of all three files; differently serialized report bytes require a new approval even if semantically identical.

The resulting proposal binding includes:
- exact tenant/workspace, typed graph and single RDF graph scope;
- canonical asserted RDF digest and each typed case graph snapshot digest on both sides; exact ontology compiler input and resolved pack hash, function definition and compiled function hash, evaluation suite hash;
- query and SHACL text digests on both sides, Core build manifest hash, package version, Node version, dependency lock hash, semantic CI and release-gate executable hashes;
- each required case identity, expected/actual status and pass flags (no unknowns);
- a candidate and distinct prior immutable revision, with exact prior revision ID and binding digest as the rollback reference.

The separately pinned `t2k.semantic-release-state.v1` input models trusted, **current server-side governance state**, not user form fields:
- active revision identity/scope/digest, pending persisted proposal with bound policy revision and exact semantic report binding;
- independent required-case inventory, scoped approver and release roles, and trusted external verifier identity and build;
- a current approved disposition of the exact proposal hash; authenticated human reviewer and separate authenticated human release actor, both scoped to workspace and graph. Proposer, reviewer and release actor must all differ;
- four trusted external query/SHACL receipts, one per side and check type, each status passed and bound to the revision digest, artifact digest, trusted verifier/build, and immutable evidence digest. The proposal binds the entire receipt set.

The adapter checks consistency and byte/hash identity, not signature authenticity. The pin must arrive from the trusted host, **not** from the caller supplying proposal/report bytes. Core does not run SPARQL or SHACL; receipt payloads must be issued by the host's trusted verifier. The example receipts are intentionally fictional. A production verifier must preserve and authenticate the evidence body, source mapping, artifact and executable supply chain (the Core build hash and lockfile are not full process attestation). Both revisions are replayed with one runtime; heterogeneous runtime upgrades need a dedicated independently validated migration contract. The Core typed graph and asserted RDF representations are independently bound, not a proof of their mapping correctness.

## Migration boundary: no broad writes

Use the existing reference reconciliation/promotion patterns, in particular the separate `reviewReconciliationProposal`, `acceptReconciliationProposal`, and `rollbackReconciliationRevision` lifecycle boundaries (human actors, reviewer-role validation, separate approver/acceptor, immutable proposal self-hash, active revision locks, compare-and-set and idempotency). Do not replace them or accept caller-authored identity/role fields. The proposal and disposition in this fixture intentionally model those concepts but are not database rows, a signed release manifest, or existing lifecycle IDs.

Before production use a separate migration/adapter must:
1. Materialize immutable reviewed artifact references and verified external-check receipts in existing workspace-scoped persistence. Link the semantic proposal binding and policy revision to the existing persisted proposal content hash; use the existing independently authenticated review disposition and role check.
2. Resolve roles, tenant and graph permissions and obtain the active revision **inside the existing authorized write transaction**. Re-read/lock proposal, disposition, policy, artifacts and active graph revision; reject stale, revoked or consumed approval, altered evidence and concurrent updates. An old fixture or offline successful result cannot bypass transaction-time checks. Recheck exact revision and evidence hashes before using any approval. Idempotency/replay must bind immutable receipt IDs to the one authorized transaction.
3. Keep the prior immutable revision available. Verify its artifact/scope/digest and use existing, separately authorized rollback flow with its exact target and current active-revision condition. No automatic rollback or deployment follows preflight.
4. Add database-backed adversarial concurrency, revocation, role, cross-tenant, external verifier signature and idempotency tests; certify source mapping, dependency coverage and deployment-specific governance. The Studio local change review is a preview, not this approval receipt.

Reports may contain sensitive values; keep the fixture synthetic and real artifacts in authorized storage. This adapter does not claim complete OWL semantics, complete dependency inventory, generalized business verification or regulatory approval.
