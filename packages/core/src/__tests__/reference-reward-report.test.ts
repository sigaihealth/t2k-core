import {describe,it,expect} from "vitest";
import {evaluateReferenceReplay,summarizeReferenceReplayEvidence,summarizeReferenceRewardEvidence} from "../reference-policy.js";
import {parseDateOnlyUtc,parseExplicitTimestamp} from "../reference-time.js";
import {sourceFieldValueMatchesDatatype} from "../source-field-validation.js";

describe("strict calendar profile",()=>{
  it.each(["2026-02-30","2025-02-29","2026-13-01","2026-04-31","0000-01-01","2026-1-01"])("rejects invalid date %s",date=>{
    expect(parseDateOnlyUtc(date)).toBeNull();
    expect(sourceFieldValueMatchesDatatype(date,"date")).toBe(false);
  });
  it.each(["2026-02-30T00:00:00Z","2026-01-01T24:00:00Z","2026-01-01T00:00:60Z","2026-01-01T00:00:00",
    "2026-01-01T00:00:00.0001Z","0000-01-01T00:00:00Z","0001-01-01T00:00:00+00:01",
    "9999-12-31T23:59:59-00:01"])("rejects invalid or non-roundtrippable timestamp %s",value=>{
    expect(parseExplicitTimestamp(value)).toBeNull();
    expect(sourceFieldValueMatchesDatatype(value,"timestamp")).toBe(false);
  });
  it("accepts actual leap day and precise explicit offset",()=>{
    expect(new Date(parseDateOnlyUtc("2024-02-29")!).toISOString()).toBe("2024-02-29T00:00:00.000Z");
    expect(new Date(parseExplicitTimestamp("2026-01-01T00:00:00.1200+01:30")!).toISOString()).toBe("2025-12-31T22:30:00.120Z");
  });
});
describe("versioned reward reporting (no inferred confidence)",()=>{
  it("keeps actual zero numeric reward, categorical guardrail penalty and unknown separate",()=>{
    expect(summarizeReferenceRewardEvidence([
      {policyVersionId:"v",status:"complete",scalarReward:0,evaluationReward:0},
      {policyVersionId:"v",status:"complete",scalarReward:0.6,evaluationReward:0.6},
      {policyVersionId:"v",status:"guardrail_violation",scalarReward:null,evaluationReward:-1},
      {policyVersionId:"v",status:"unknown",scalarReward:null,evaluationReward:null},
    ])[0]).toMatchObject({episodeCount:4,observedRewardCount:2,guardrailViolationCount:1,unknownOutcomeCount:1,
      observedRewardMean:0.3,penalizedEvaluationUtilityMean:(0.6-1)/3,confidenceInterval:null,intervalStatus:"insufficient_observed_samples",authorization:"not_authorized"});
    expect(()=>summarizeReferenceRewardEvidence([{policyVersionId:"v",status:"guardrail_violation",scalarReward:0,evaluationReward:0}])).toThrow(/exact observed/);
    expect(summarizeReferenceRewardEvidence([{policyVersionId:"v",status:"guardrail_violation",scalarReward:null,evaluationReward:null}])[0])
      .toMatchObject({guardrailViolationCount:1,observedRewardCount:0,evaluationUtilityCount:0,unknownUtilityCount:1,penalizedEvaluationUtilityMean:null});
  });
  it("does not give a fake exact interval for identical or correlated-unverified measurements",()=>{
    const summarize=(values:number[])=>summarizeReferenceRewardEvidence(values.map(scalarReward=>({policyVersionId:"v",status:"complete" as const,scalarReward,evaluationReward:scalarReward})))[0];
    expect(summarize(Array(20).fill(0.5))).toMatchObject({confidenceInterval:null,intervalStatus:"zero_dispersion"});
    expect(summarize(Array.from({length:20},(_,i)=>i/20))).toMatchObject({confidenceInterval:null,intervalStatus:"sampling_assumptions_unverified"});
  });
  it("labels IPS nonmatches as placeholders and matched violation as categorical veto even for legacy input utility zero",()=>{
    const spec=(action:string)=>({referencePolicy:{rules:[],defaultAction:action,evaluation:{minimumEpisodes:4,minimumImprovement:0,minimumCoverage:0.2,confidenceZ:1.96}}});
    const result=evaluateReferenceReplay({candidateSpecification:spec("new"),baselineSpecification:spec("old"),episodes:[
      {episodeId:"one",state:{},loggedAction:"new",scalarReward:0,guardrailViolation:true,learningMode:"supervised_feedback",behaviorProbability:null},
      {episodeId:"two",state:{},loggedAction:"new",scalarReward:0.6,guardrailViolation:false,learningMode:"supervised_feedback",behaviorProbability:null},
      {episodeId:"three",state:{},loggedAction:"old",scalarReward:0,guardrailViolation:false,learningMode:"supervised_feedback",behaviorProbability:null},
      {episodeId:"four",state:{},loggedAction:"old",scalarReward:0.4,guardrailViolation:false,learningMode:"supervised_feedback",behaviorProbability:null},
    ]});
    expect(result.status).toBe("failed");
    expect(summarizeReferenceReplayEvidence(result)).toMatchObject({sampleSize:4,
      candidate:{matchedEpisodeCount:2,unmatchedZeroPlaceholderCount:2,observedRewardCount:1,matchedGuardrailViolationCount:1,observedMatchedRewardMean:0.6,confidenceInterval:null},
      baseline:{matchedEpisodeCount:2,unmatchedZeroPlaceholderCount:2,observedRewardCount:2,matchedGuardrailViolationCount:0,observedMatchedRewardMean:0.2,confidenceInterval:null},
      authorization:"not_authorized"});
  });
});
