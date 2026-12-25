# Replay needs the logged chance of a changed action (unreleased correction)

Held-out replay weights each outcome by one divided by the chance that the
logged action had when it was drawn. Up to Core 0.12.0-rc.2, a chance that was
missing counted as 1 in every learning mode except `contextual_bandit` and
`sequential_rl`. With a chance of 1, the estimate mixes how good an action was
with how often it was used. A worse action could pass, and a better one could
fail, only because of how often each had been used.

## What changes

A held-out episode in which candidate and baseline choose different actions
now needs a `behaviorProbability` that is given and below 1. If any of these
episodes lacks it, the result is `needs_review`, never `passed` and never
`failed` on the estimate, and a warning gives the count. This also holds when
the chance is given as 1: an action that was certain says nothing about its
alternative. `contextual_bandit` and `sequential_rl` still reject an episode
that gives no chance at all.

These outcomes stay as they were:

- An observed guardrail violation of the candidate still fails.
- A candidate that changes no action still fails.
- Too few episodes, too little coverage or too little support still give
  `needs_review`.
- All numbers, field names and result shapes are the same. With logged chances
  below 1, every result equals that of Core 0.11.0.

`evaluateReferenceReplayV2` uses the same evaluator. Its `eligibleForReview` is
therefore `false` for the same episodes.

## What to do

1. Run a pilot in which a random draw chooses between the old and the new
   action.
2. Let the pilot policy follow that draw, record the draw in the decision state
   and pass its chance as `behaviorProbability` to `recommend`.
3. Keep the draw out of the baseline and the candidate. A policy that reads the
   draw always agrees with the logged action, so its estimate is wrong.

A share counted afterwards, such as "overtime in 60% of the cases", is not a
chance. The cases may have differed. Replay cannot check whether a given chance
is true: whoever records it answers for it. The Postgres lifecycle does compare
the stored chance with the audit record made at the time, and refuses evidence
whose chance was changed later.

The Harborlight example and the starter work this way. On their unchanged
synthetic outcomes, with a chance of 0.5 for each drawn case, the estimated
improvement is 1.10 and its paired lower bound 0.785. The 0.55 and 0.393 shown
earlier rested on missing chances.

## Stored evaluations

Evaluations, episodes and receipts stay unchanged. The Postgres lifecycle
computes the replay again before each promotion, staged deployment and
reactivation. A stored pass that rests on missing chances no longer allows any
of them. Collect evidence with logged chances. A candidate that is still
`proposed` and has no `failed` evaluation can then be evaluated again. Any other
candidate stays blocked: propose a new one with a new policy version.

A rollback to the exact version that was deployed before stays possible, even
if its old pass had no logged chances. See
[restorative rollback](restorative-legacy-rollback.md).

Studio keeps its own copy of this evaluator, so it needs the same correction
separately. Section 10 of the specification asks for the logged chance only in
`contextual_bandit` and `sequential_rl` episodes. It is unchanged; the
reference evaluator is stricter.
