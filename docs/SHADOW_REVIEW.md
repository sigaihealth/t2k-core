# Experimental evidence-bound shadow review

This additive offline module, `@t2kai/core/shadow-review`, evaluates a frozen
candidate on an independently pinned held-out log. It builds on Core's
existing strict reward evaluator and inverse-propensity replay. It does not
train a model, perform a live shadow deployment, authorize a decision, promote
a policy, or execute a rollback.

The reference PostgreSQL lifecycle already computes held-out candidate
evaluations and enforces human role checks; this local report is an additional
portable review artifact. It is not a substitute for the existing recorded
approval, promotion, execution receipt and rollback workflow.

## Run the synthetic example

In a checkout containing this candidate:

```sh
npm ci
npm run example:shadow-review
```

The example freezes a hand-authored dispatch candidate after four training
episodes and then evaluates twenty held-out episodes. It uses a synthetic
logged action distribution, completion objective and working-hours guardrail.
A positive review is eligible for a separate reviewer, not authorized for
action. Two negative controls fail a proposed prohibited action and return
needs-review for missing outcome evidence. The example uses no model, database,
connector, external data or credential; dependency installation requires
registry access unless cached.

## Workflow and trust boundary

1. Record independently authorized training episodes, a reviewed objective
   revision and reward dimensions, allowed action universe and predeclared
   minimum review thresholds. Declare baseline and candidate policy version IDs
   and exact reference policy specifications. Retain an independently verified
   ontology and runtime build digest. Each episode includes its graph key,
   independence group, pre-decision state observation/time/source, logged
   behavior-version ID, full action probability distribution with source
   locator, reviewed allowed actions, outcome observations (explicit unit,
   observation window, timestamp, source and locator), and coverage assertions.
2. Freeze the candidate after all training outcomes close. Keep the returned
   freeze digest in independent storage. It binds candidate and baseline
   specifications, the objective/criteria, training dataset, training review,
   graph/ontology/runtime and exact prior rollback version/hash. Candidate
   generation is outside this profile; preserve independently the provenance
   of how it was chosen/learned. The example candidate is hand-authored.
3. Select the untouched holdout after freeze, with distinct episode IDs,
   independence groups and evidence locators. This bounded profile accepts
   one episode per independence group, and requires separate record/field
   locators for observations. Holdout state observation must follow freeze;
   outcome must follow the decision and close before evaluation. Independently
   pin the held-out set hash via `computeShadowEpisodeSetHash`.
4. Run `createShadowReview` from the independently stored training input,
   expected freeze hash, held-out input/hash and evaluation timestamp. Recompute
   each reward vector from its observations using strict evidence mode. The
   bounded profile supports mandatory, direct, latest observations only,
   with explicit units and explicit/none baseline methods according to
   objective type. An observation's named window is a reviewed semantic
   label; this module does not infer interval duration or validate real-world
   collection effort from the label.
5. Check state coverage and required policy paths, observed action distribution
   (including positive support for both policy decisions), independent
   allowed-actions constraint and outcome coverage. No review case is silently
   dropped: any abstention, unavailable state/outcome, action-support gap or
   safety issue suppresses the overall IPS estimate. Known prohibited proposals
   or matched outcome guardrail violations block the review (including a
   known guardrail violation even when another outcome is missing). Baseline
   safety is checked too, so a prior binding is not automatically a safe
   rollback recommendation.
6. Recompute the matched-action replay using the existing bounded IPS
   implementation on the **entire** eligible held-out set. Both policies must
   share the independently frozen evaluation thresholds. Minimum sample is at
   least 20, matching coverage at least 20%, confidence Z at least 1.96,
   positive improvement target and propensity floor at least 0.01.
   Training diagnostics are not a held-out score; training must be free of
   safety failures and unusable evidence to reach eligible review. A small
   training set can be directionally inspected; no statistical claim follows.
7. Save the `t2k.shadow-review.v1` JSON report and verify it by replaying
   trusted independent inputs. The exported JSON schema
   `@t2kai/core/schema/t2k-shadow-review.v1.json` describes shape, not trust.
   `eligible_for_review` does not authorize a decision, grant eligibility to
   an actual person, or instruct an external system to act. The rollback
   version/hash is only a reference to be independently checked if authorized
   operations later consider rollback.

## Interpretation and limits

- Logged outcomes belong to the observed actions. IPS is a statistical replay
  diagnostic conditional on correct logging and propensity assumptions,
  sufficient support, and independence/representativeness. It cannot establish
  causal lift, reliable uncertainty under unknown confounding/dependence, or
  safety of actions with unobserved outcomes. The synthetic example is not
  evidence of actual efficacy. There is no prospective assignment or canary.
- Coverage in each row comes from the host's independently reviewed source
  records. The report shows usable state/outcome coverage, policy action-match
  coverage, abstention, and supporting locators. It cannot prove source truth,
  group independence, propensity accuracy, chronology authenticity, or that the
  candidate creator never inspected the holdout. The host must verify these
  before freezing or evaluating; a content hash is not a signature.
- Full trusted inputs must be retained separately; the report intentionally
  includes only evidence hashes, locators, evaluated reward vectors and replay
  metrics. Never reconstruct trusted inputs from the incoming report to
  verify it. A candidate report's own recalculated hash does not establish
  authenticity. Keep the same authorization boundaries as the source data.
- No persistent registry, signer, durable scheduler, monitoring loop, deployment,
  or rollback executor is added. This is a staged local candidate, not a
  published npm release. Future work: bind this review to the independently
  authorized database lifecycle, group-aware statistical estimates, prespecified
  slice/fairness and canary safety tests, signed audit receipts and actual
  rollback operation verification. Preserve the existing live promotion gates
  and do not auto-promote based on a portable review.
