# Reference lifecycle governance hardening (candidate, not a release)

This additive schema change introduces reference lifecycle schema v3. Existing
receipt bytes, reconciliation proposal snapshots, policy versions and event
hashes are not rewritten. Run `await lifecycle.migrate()` with a backed-up
isolated PostgreSQL instance before staging the new runtime. Do not downgrade to
a runtime that rejects schema v3. Deploy all writers on one compatible runtime;
old clients do not acquire the early lifecycle ledger lock or account for receipt
settlements. The schema is additive but the internal action and redeployment
guards are intentionally stricter. Existing historic internal episodes are not
retroactively attested; review their authorization and connector evidence before
reusing them as learning evidence.

## Execution receipt settlement

Original connector receipts remain immutable and their idempotency keys continue
to deduplicate exact original delivery. A human distinct from the original
recorder can append a terminal settlement for an unresolved receipt in an open
episode:

```ts
const settled = await lifecycle.settleExecutionReceipt(receipt.id, {
  outcome: "succeeded", // or "failed", only when independently evidenced
  evidence: { source: "fixture://reviewed-terminal-provider-receipt" },
  rationale: "Reviewed the provider's terminal outcome."
}, independentHuman);
const readBack = await lifecycle.getExecutionReceiptSettlement(receipt.id);
```

An exact repeat returns the same settlement; a contradictory repeat conflicts.
The settlement itself and its audit event are append-only. Closure checks the
effective terminal statuses, while retry and old reconciliation proposal
digests continue to reference the immutable original delivery. An all-failed
external-effect episode still cannot be represented as a successful execution:
the existing external closure gate requires at least one successful reconciled
receipt. This does not establish the authenticity of the supplied independent
evidence or invoke any external connector. An integrator must independently
authenticate the actor and verify actual provider evidence.

## Authorization and rollback

- Direct deployment may deploy a newly accepted policy version, not directly
  reactivate a previously deployed version. Use the explicit independently
  governed promotion rollback or a newly accepted version.
- A rolled-back frozen context cannot generate a new recommendation,
  authorization or episode. Already-open episodes can still reconcile their
  execution evidence and close. A normal non-rollback supersession does not
  invalidate historical frozen contexts.
- Opening an internal-only episode with `externalEffect:false` requires an
  explicit condition in its human authorization, e.g.
  `{ rationale: "...", conditions: [{ executionEffect: "internal" }] }`.
  The reference runtime cannot know whether a real connector has been called:
  integrations must classify actions honestly and enforce authenticated human
  authority; every recorded connector receipt requires a rollback contract and
  known reconciliation before closure even for an internal-only episode.
- Separation checks treat NFC/case variants of one actor ID as the same actor;
  stored actor IDs are unchanged. This is a conservative separation safeguard,
  not identity federation, authentication or confusable-character detection.

## Concurrency and deterministic evidence

All reference lifecycle writes acquire the existing per-schema event advisory
lock before any lifecycle row locks (explicit READ COMMITTED transaction). This
is a conservative serialization choice for a reference runtime, preventing
writer-lock order inversion and stale ledger snapshots when pool sessions default
to repeatable-read. It does not synchronize arbitrary external SQL writers, or
make the audit chain a signed independent log. Benchmark throughput before
high-volume adoption. Snapshot reads retain their existing consistent
repeatable-read transaction.

New receipt evidence snapshots are rendered in UTC inside the transaction;
existing stored snapshot hashes retain the original representation. Public
row timestamps use ISO UTC even with ordinary pg string timestamp parsers.
Event verification explicitly projects UTC milliseconds from SQL, and invalid
UTF-16/NUL text is rejected before storage. Non-ASCII valid text is preserved,
not transliterated. Public UUID inputs are validated as domain errors.

## Acceptance

Native synthetic PostgreSQL tests exercise pending settlement and closure, immutable
retry and conflicting settlement, self-review case variants, internal flag
rejection, direct redeployment rejection, rolled-back context rejection, malformed
UUID, UTC digest equality across session zones, string timestamp parser output,
parallel writes under a repeatable-read pool default, and Unicode chain
verification against an independently captured prefix. Earlier trim/hash tests
remain green. No network connector or customer records are required.
