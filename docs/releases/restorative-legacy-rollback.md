# Restore an exact historically deployed policy without weakening new promotion

The current replay floor and changed-action support rules remain mandatory for
new promotions, staged deployment and ordinary candidate reactivation. The
only compatibility exception is a human restorative rollback from the active
promotion to its **exact previously deployed and reviewed parent version**.
It is neither new approval nor a fresh evaluation.

The reference PostgreSQL runtime verifies the current and restored frozen
policy hashes/parent binding, exact historical promotion-and-deployment
events, actor identity separation, original bound evaluation events and lifecycle event-chain integrity. All bound promotion passes verify the original evaluator and replay evidence hash against the immutable audit event, not only a current recomputation.
A prior promoted target must retain the exact bound replay receipt and
unchanged source/holdout/training evidence; a direct prior policy must retain
its proposal, acceptance and deployment. Rewriting a rollback pointer to
another previous version does not suffice. An accepted-but-never-deployed
version, mismatched candidate, missing bound receipt, historical failed
assessment, edited evidence or invalid event chain remains blocked.

The narrow old-runtime case is a genuine pre-floor passing receipt with
fewer than 20 held-out episodes and `statisticallyWeak:true`, without the
new changed-action support field. Its original evaluation event must predate
the historical promotion. The current evaluator must preserve the exact
numeric outcomes and changed-action support on both sides, with no newly
failing safety result; only the under-20 floor may prevent its current pass.
The same exception covers a receipt with 20 or more episodes that passed before
replay asked for the [logged chance of a changed action](replay-logged-chance.md).
Apart from the under-20 floor, a missing chance is then the only thing that may
prevent the current pass.
The restoration ledger explicitly records `legacy_weak_restoration_only`.
Historical receipt bytes and result stay unchanged. No new promotion can
use this exception. Historical evidence is directional, not certification;
a trusted independent audit anchor is still necessary to detect an owner
who can rewrite every database row and unkeyed event hash.

## Cross-version PostgreSQL regression

Build the exact public v0.10.0 source (commit
`b9def57`) separately and install the published 0.11.0 package into an empty
folder. With two fresh disposable databases strictly distinct
from the ordinary integration-test database, run:

```sh
T2K_LEGACY_CORE_ENTRYPOINT=/absolute/path/to/v0.10.0/packages/core/dist/reference-postgres.js \
T2K_LEGACY_TEST_DATABASE_URL=postgres://<scratch-user>@127.0.0.1:<port>/<empty-scratch-db> \
T2K_PRIOR_CORE_ENTRYPOINT=/absolute/path/to/node_modules/@t2kai/core/dist/reference-postgres.js \
T2K_PRIOR_TEST_DATABASE_URL=postgres://<scratch-user>@127.0.0.1:<port>/<second-empty-scratch-db> \
npm run test --workspace @t2kai/core -- --run src/__tests__/reference-legacy-rollback.integration.test.ts
```

The regression creates a real historic pass through each old runtime (a weak
one in 0.10.0, one with 24 episodes and no logged chances in 0.11.0),
uses the current runtime to reject a new candidate on the same evidence and deploy a
supported challenger, tests adversarial pointer and receipt edits, then
restores the exact historic prior version. It refuses a nonempty reference
schema, does not fabricate historical audit events, and verifies that the
legacy receipt remains unchanged. Each case skips unless both of its explicit
cross-version test inputs are configured. The ordinary PostgreSQL suite separately covers
current promoted rollback.
