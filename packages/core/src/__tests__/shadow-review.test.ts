import { readFileSync } from "node:fs";
import Ajv from "ajv";
import { describe, expect, it } from "vitest";
import { semanticHash } from "../compiler.js";
import { createShadowReview, computeShadowEpisodeSetHash, freezeShadowCandidate, verifyShadowReview, type ShadowReviewInput } from "../shadow-review.js";
import { makeShadowFixture } from "../../../../examples/shadow-review/fixtures.mjs";
const schema=new Ajv().compile(JSON.parse(readFileSync(new URL("../../../../schemas/t2k-shadow-review.v1.schema.json",import.meta.url),"utf8")));
const clone=<T>(x:T):T=>JSON.parse(JSON.stringify(x));
function bind(f=makeShadowFixture()):ShadowReviewInput{
 return {...f,expectedFreezeHash:freezeShadowCandidate(f.trainingInput).freezeHash,expectedHoldoutHash:computeShadowEpisodeSetHash(f.holdout)};
}
describe("offline held-out shadow review",()=>{
 it("computes reward from sourced held-out outcomes, pins prior version, and never activates",()=>{
  const input=bind(),r=createShadowReview(input);
  expect(r.status).toBe("eligible_for_review");
  expect(r.holdout.replay).toMatchObject({status:"passed",sampleSize:20,candidate:{coverage:0.5},baseline:{coverage:0.5}});
  expect(r.holdout.replay!.estimatedImprovement).toBeGreaterThan(1);
  expect(r.freeze.training.sampleSize).toBe(4);
  expect(r.freeze.training.replay).toMatchObject({statisticallyWeak:true,status:"needs_review"});
  expect(r.holdout.replay?.changedActionSupport).toEqual([{
    baselineAction:"overtime",candidateAction:"rebalance",episodeCount:20,
    baselineMatchingEpisodes:10,candidateMatchingEpisodes:10,baselineCoverage:.5,candidateCoverage:.5,sufficient:true,
  }]);
  const incompleteWire=clone(r);
  delete (incompleteWire.holdout.replay as Partial<NonNullable<typeof incompleteWire.holdout.replay>>).changedActionSupport;
  expect(schema(incompleteWire)).toBe(false);
  expect(r.freeze.rollbackVersionId).toBe("dispatch-v1");
  expect(r.freeze.rollbackHash).toBe(semanticHash(input.trainingInput.baseline));
  expect(r).toMatchObject({authorization:"not_authorized",activation:"not_performed",interpretation:"noncausal_replay_only"});
  expect(schema(clone(r)),JSON.stringify(schema.errors)).toBe(true);
  expect(verifyShadowReview(input,clone(r))).toBe(true);
  expect(createShadowReview({...input,holdout:[...input.holdout].reverse()})).toEqual(r);
 });
 it.each(["episodeId","groupId"] as const)("rejects overlapping training/holdout %s",key=>{
  const f=makeShadowFixture();f.holdout[0][key]=f.trainingInput.training[0][key];
  expect(()=>createShadowReview(bind(f))).toThrow(/disjoint/);
 });
 it("rejects cross-set evidence reuse and pre-freeze holdout state",()=>{
  const f=makeShadowFixture();f.holdout[0].stateSource=clone(f.trainingInput.training[0].stateSource);
  expect(()=>createShadowReview(bind(f))).toThrow(/disjoint/);
  const g=makeShadowFixture();g.holdout[0].stateObservedAt="2026-08-01T08:00:00Z";
  expect(()=>createShadowReview(bind(g))).toThrow(/follow freeze/);
 });
 it("does not drop incomplete evidence, missing state, abstentions or unsupported choices",()=>{
  for(const change of [
   (f:any)=>{f.holdout[0].observations.pop();},
   (f:any)=>{f.holdout[0].outcomeCoverage="partial";},
   (f:any)=>{f.holdout[0].state={};},
   (f:any)=>{f.holdout[0].state.pressure="large";},
   (f:any)=>{f.holdout[0].state.pressure=0.1;},
   (f:any)=>{f.holdout[0].probabilities={overtime:1,rebalance:0};},
  ]) {
   const f=makeShadowFixture();change(f);
   const r=createShadowReview(bind(f));expect(r).toMatchObject({status:"needs_review",holdout:{sampleSize:20,replay:null}});
   expect(schema(clone(r)),JSON.stringify(schema.errors)).toBe(true);
  }
 });
 it("blocks prohibited shadow actions even when logged action differs, and guardrail violations even with an incomplete outcome",()=>{
  const f=makeShadowFixture();f.holdout[0].allowedActions=["overtime"];
  const r=createShadowReview(bind(f));expect(r.status).toBe("failed");
  expect(r.holdout.rows.find(x=>x.episodeId===f.holdout[0].episodeId)!.issues).toContain("candidate_action_prohibited");
  const g=makeShadowFixture();g.holdout[10].observations[1].observedValue=12;g.holdout[10].outcomeCoverage="partial";
  const s=createShadowReview(bind(g));expect(s.status).toBe("failed");
  expect(s.holdout.rows.find(x=>x.episodeId===g.holdout[10].episodeId)!.issues).toContain("candidate_guardrail_violation");
 });
 it("rejects changed freeze, holdout, unauthorized scope, unit, propensities or objective thresholds",()=>{
  const input=bind();
  expect(()=>createShadowReview({...input,expectedFreezeHash:"0".repeat(64)})).toThrow(/binding/);
  expect(()=>createShadowReview({...input,expectedHoldoutHash:"0".repeat(64)})).toThrow(/digest/);
  for(const change of [
   (f:any)=>{f.holdout[0].graphKey="other-tenant";},
   (f:any)=>{f.holdout[0].observations[0].unit="percent";},
   (f:any)=>{f.holdout[0].probabilities={overtime:0.9,rebalance:0.9};},
   (f:any)=>{f.trainingInput.candidate.specification.referencePolicy.evaluation.minimumCoverage=0.1;},
   (f:any)=>{f.trainingInput.objective.rewardSpec[1].guardrail=false;},
  ]){const f=makeShadowFixture();change(f);expect(()=>createShadowReview(bind(f))).toThrow();}
 });
 it("rejects rehashed forged results and candidate changes",()=>{
  const input=bind(),r=createShadowReview(input),tampered=clone(r);
  tampered.holdout.replay!.estimatedImprovement=99;
  const {reportHash,...body}=tampered;tampered.reportHash=semanticHash(body);
  expect(verifyShadowReview(input,tampered)).toBe(false);
  const t=clone(input);t.trainingInput.candidate.specification.referencePolicy.defaultAction="overtime";
  expect(verifyShadowReview(t,r)).toBe(false);
  let invoked=false;Object.defineProperty(r,"status",{get(){invoked=true;return "eligible_for_review";}});
  expect(verifyShadowReview(input,r)).toBe(false);expect(invoked).toBe(false);
 });
});
