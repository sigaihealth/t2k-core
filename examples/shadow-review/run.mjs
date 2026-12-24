import assert from "node:assert/strict";
import { createShadowReview, computeShadowEpisodeSetHash, freezeShadowCandidate, verifyShadowReview } from "../../packages/core/dist/shadow-review.js";
import { makeShadowFixture } from "./fixtures.mjs";

// Train and holdout are synthetic, disjoint by job/source IDs and time.
// Candidate is hand authored; the experiment does not claim a model was trained.
const fixture=makeShadowFixture();
const frozen=freezeShadowCandidate(fixture.trainingInput);
const trustedInput={...fixture,expectedFreezeHash:frozen.freezeHash,expectedHoldoutHash:computeShadowEpisodeSetHash(fixture.holdout)};
const report=createShadowReview(trustedInput);
assert.equal(report.status,"eligible_for_review");
assert.equal(report.activation,"not_performed");
assert.equal(report.holdout.replay.candidate.coverage,0.5);
assert.equal(report.holdout.replay.baseline.coverage,0.5);
assert.ok(verifyShadowReview(trustedInput,JSON.parse(JSON.stringify(report))));

const unsafe=makeShadowFixture();
unsafe.holdout[0].allowedActions=["overtime"];
const blocked=createShadowReview({...unsafe,expectedFreezeHash:frozen.freezeHash,expectedHoldoutHash:computeShadowEpisodeSetHash(unsafe.holdout)});
assert.equal(blocked.status,"failed");
const incomplete=makeShadowFixture();
incomplete.holdout[0].observations.pop();
const needsReview=createShadowReview({...incomplete,expectedFreezeHash:frozen.freezeHash,expectedHoldoutHash:computeShadowEpisodeSetHash(incomplete.holdout)});
assert.equal(needsReview.status,"needs_review");
assert.equal(needsReview.holdout.replay,null);
console.log(JSON.stringify({
  status:report.status,authorization:report.authorization,activation:report.activation,
  freezeHash:frozen.freezeHash,rollbackVersion:frozen.rollbackVersionId,rollbackHash:frozen.rollbackHash,
  trainingEpisodes:frozen.training.sampleSize,holdoutEpisodes:report.holdout.sampleSize,
  objective:"Synthetic completion reward with working-hours guardrail",
  candidateCoverage:report.holdout.replay.candidate.coverage,baselineCoverage:report.holdout.replay.baseline.coverage,
  estimatedImprovement:report.holdout.replay.estimatedImprovement,lowerBound:report.holdout.replay.improvementConfidenceLower,
  unsafeCandidate:blocked.status,missingEvidence:needsReview.status,
  interpretation:"Logged-action replay, not a causal estimate or a promotion. No real action executed.",
},null,2));
