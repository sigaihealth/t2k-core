import { describe,expect,it } from "vitest";
import {readFileSync} from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import { evaluateReferenceReplay,type ReferenceReplayEpisode } from "../reference-policy.js";
import { evaluateReferenceReplayV2,hashReferenceReplayV2Inputs,hashReferenceReplayV2ReviewedBaseline,verifyReferenceReplayV2Result,
  ReferenceReplayV2Error,REFERENCE_REPLAY_V2_FLOOR,REFERENCE_REPLAY_V2_FORMAT,REFERENCE_REPLAY_V2_LIMITS,type ReferenceReplayV2Gate,type ReferenceReplayV2Input,type ReferenceReplayV2Mode } from "../reference-replay-v2.js";
import type {JsonObject} from "../types.js";
import {semanticHash} from "../compiler.js";

const engine={packageName:"@t2kai/core" as const,version:"0.11.0-rc.2",buildHash:"a".repeat(64)};
const floor:ReferenceReplayV2Gate={...REFERENCE_REPLAY_V2_FLOOR};
const policy=(action:string,evaluation:ReferenceReplayV2Gate=floor):JsonObject=>({referencePolicy:{rules:[],defaultAction:action,evaluation:{...evaluation}}});
const episodes=(n=20):ReferenceReplayEpisode[]=>Array.from({length:n},(_,i)=>({episodeId:"fixture-"+i,state:{pressure:.8},loggedAction:i%2?"new":"old",scalarReward:i%2?1:-1,learningMode:"supervised_feedback",behaviorProbability:.5,guardrailViolation:false}));
function contract({mode="strict",baseline=policy("old"),candidate=policy("new"),selected=episodes(),review=true}:{mode?:ReferenceReplayV2Mode;baseline?:JsonObject;candidate?:JsonObject;selected?:ReferenceReplayEpisode[];review?:boolean}={}):ReferenceReplayV2Input{
 const args={baselineSpecification:baseline,candidateSpecification:candidate,episodes:selected};
 const hashes=hashReferenceReplayV2Inputs(args);
 const reviewedBaseline=review?{baselineSpecificationHash:hashes.baselineSpecificationHash,evaluation:{...(baseline.referencePolicy as JsonObject).evaluation as unknown as ReferenceReplayV2Gate},reviewArtifactHash:"b".repeat(64)}:null;
 return {format:REFERENCE_REPLAY_V2_FORMAT,mode,...args,hashes,reviewedBaseline,reviewedBaselineHash:reviewedBaseline?hashReferenceReplayV2ReviewedBaseline(reviewedBaseline):null,engineIdentity:engine};
}
function rejects(input:unknown,code:string,fields?:string[]){
 try{evaluateReferenceReplayV2(input);throw Error("Expected rejection");}
 catch(e){expect(e).toBeInstanceOf(ReferenceReplayV2Error);expect((e as ReferenceReplayV2Error).code).toBe(code);if(fields)expect((e as ReferenceReplayV2Error).fields).toEqual(fields);}
}
describe("strict v2 reference replay contract",()=>{
 it("equal reviewed floor, exact numerical v1 replay, eligibility without authorization, stable verified envelope",()=>{
  const x=contract(),r=evaluateReferenceReplayV2(x);
  expect(r).toMatchObject({format:REFERENCE_REPLAY_V2_FORMAT,mode:"strict",contractStatus:"validated",declaredBaselineGate:floor,declaredCandidateGate:floor,effectiveGate:floor,numericalVerdict:"passed",legacyVerdict:null,eligibleForReview:true,authorization:"not_authorized",reasonCodes:["strict_contract_validated","numerical_pass"],engineIdentity:{verification:"caller_declared_not_verified"}});
  expect(r.replay).toEqual(evaluateReferenceReplay(x));expect(r.hashes).toEqual(x.hashes);
  expect(evaluateReferenceReplayV2(x)).toEqual(r);
  expect(verifyReferenceReplayV2Result(x,r)).toBe(true);
  const pinned={engineIdentity:engine,contractHash:r.contractHash,resultHash:r.resultHash};
  expect(verifyReferenceReplayV2Result(x,r,pinned)).toBe(true);
  expect(verifyReferenceReplayV2Result(x,r,{...pinned,engineIdentity:{...engine,version:"0.11.0"}})).toBe(false);
  expect(verifyReferenceReplayV2Result(x,r,{...pinned,engineIdentity:{...engine,buildHash:"f".repeat(64)}})).toBe(false);
  expect(verifyReferenceReplayV2Result(x,r,{...pinned,resultHash:"f".repeat(64)})).toBe(false);
  expect(verifyReferenceReplayV2Result(x,r,{...pinned,contractHash:"f".repeat(64)})).toBe(false);
  const changed={...x,engineIdentity:{...engine,version:"0.11.0"}};
  expect(verifyReferenceReplayV2Result(changed,evaluateReferenceReplayV2(changed),pinned)).toBe(false);
  expect(x.hashes.selectedEvidenceHash).toBe(semanticHash({format:REFERENCE_REPLAY_V2_FORMAT,kind:"ordered-selected-evidence",value:x.episodes}));
  expect(verifyReferenceReplayV2Result(x,{...r,eligibleForReview:false})).toBe(false);
  expect(verifyReferenceReplayV2Result({...x,mode:"legacy_diagnostic"},r)).toBe(false);
 });
 it("is not eligible for review when a changed action has no logged chance",()=>{
  for(const behaviorProbability of [null,1]){
   const x=contract({selected:episodes().map(e=>({...e,behaviorProbability}))}),r=evaluateReferenceReplayV2(x);
   expect(r).toMatchObject({numericalVerdict:"needs_review",eligibleForReview:false,reasonCodes:["strict_contract_validated","numerical_needs_review"]});
   expect(r.replay.improvementConfidenceLower).toBeGreaterThan(floor.minimumImprovement);
   expect(verifyReferenceReplayV2Result(x,r)).toBe(true);
  }
 });
 it("higher reviewed baseline gate is respected and threshold equality never passes",()=>{
  const higher={...floor,minimumEpisodes:21,minimumImprovement:.05,confidenceZ:2.1,minimumCoverage:.4};
  const x=contract({baseline:policy("old",higher),candidate:policy("new",higher)});
  const result=evaluateReferenceReplayV2(x);
  expect(result.effectiveGate).toEqual(higher);expect(result.eligibleForReview).toBe(false);expect(result.replay).toEqual(evaluateReferenceReplay(x));
  const equalRewards=episodes().map(e=>({...e,scalarReward:0}));
  expect(evaluateReferenceReplayV2(contract({selected:equalRewards}))).toMatchObject({numericalVerdict:"failed",eligibleForReview:false});
  const exactCoverage=episodes().map((e,i)=>({...e,loggedAction:i<4?"old":i<8?"new":"other",scalarReward:i<4?-1:i<8?1:0}));
  const c=contract({selected:exactCoverage}),r=evaluateReferenceReplayV2(c);
  expect(r.replay.candidate.coverage).toBe(.2);expect(r.replay.baseline.coverage).toBe(.2);
  expect(r.replay.changedActionSupport[0].sufficient).toBe(true);expect(r.replay).toEqual(evaluateReferenceReplay(c));
 });
 it.each([
  ["minimumEpisodes",19],["minimumImprovement",-.00001],["confidenceZ",1.95],["minimumCoverage",.19],
 ] as const)("rejects below-floor baseline %s", (key,value)=>{
  const g={...floor,[key]:value};rejects(contract({baseline:policy("old",g),candidate:policy("new",g)}),"baseline_below_floor",[key]);
 });
 it.each([19,21,100])("rejects both weaker and stronger candidate gate %s, even if v1 computes", value=>{
  const x=contract({candidate:policy("new",{...floor,minimumEpisodes:value})});
  rejects(x,"candidate_gate_mismatch",["minimumEpisodes"]);
  expect(evaluateReferenceReplay(x)).toBeTruthy();
 });
 it("requires complete explicit gate declaration and reviewed baseline hash",()=>{
  const x=contract({review:false});rejects(x,"review_required");
  const missing=policy("old");delete ((missing.referencePolicy as JsonObject).evaluation as JsonObject).minimumCoverage;
  rejects(contract({baseline:missing,review:false}),"invalid_baseline_gate");
  const missingCandidate=policy("new");delete ((missingCandidate.referencePolicy as JsonObject).evaluation as JsonObject).minimumCoverage;
  rejects(contract({candidate:missingCandidate}),"invalid_candidate_gate");
  const base=contract(),review={...base.reviewedBaseline!,evaluation:{...floor,minimumEpisodes:21}};
  rejects({...base,reviewedBaseline:review},"review_hash_mismatch");
  rejects({...base,reviewedBaseline:review,reviewedBaselineHash:hashReferenceReplayV2ReviewedBaseline(review)},"reviewed_baseline_mismatch");
  const wrong={...base.reviewedBaseline!,baselineSpecificationHash:"c".repeat(64)};
  rejects({...base,reviewedBaseline:wrong,reviewedBaselineHash:hashReferenceReplayV2ReviewedBaseline(wrong)},"reviewed_baseline_mismatch");
 });
 it("rejects stale baseline, candidate, ordered evidence hashes and malformed SHA or identity",()=>{
  const x=contract();
  rejects({...x,baselineSpecification:policy("different")},"baseline_hash_mismatch");
  rejects({...x,candidateSpecification:policy("different")},"candidate_hash_mismatch");
  rejects({...x,episodes:[...x.episodes].reverse()},"evidence_hash_mismatch");
  rejects({...x,episodes:x.episodes.map((e,i)=>i?e:{...e,scalarReward:2})},"evidence_hash_mismatch");
  rejects({...x,hashes:{...x.hashes,selectedEvidenceHash:"A".repeat(64)}},"invalid_hash");
  rejects({...x,engineIdentity:{...engine,buildHash:""}},"invalid_engine_identity");
  rejects({...x,format:"reference-replay.v1"},"invalid_envelope");
  rejects({...x,episodes:x.episodes.map((e,i)=>i?e:{...e,guardrailViolation:undefined})},"invalid_json");
  rejects({...x,episodes:x.episodes.map((e,i)=>i?e:{...e,scalarReward:Infinity})},"invalid_json");
  let touched=false;const getter=Object.defineProperty({...x},"mode",{enumerable:true,get(){touched=true;return "strict";}});
  rejects(getter,"invalid_json");expect(touched).toBe(false);
 });
 it("legacy mode reproduces exact v1 numerical diagnostic and never eligibility, even when pass",()=>{
  const weak={...floor,minimumEpisodes:4};
  for(const x of [
    contract({mode:"legacy_diagnostic",baseline:policy("old",weak),candidate:policy("new",weak),selected:episodes(4),review:false}),
    contract({mode:"legacy_diagnostic",candidate:policy("new",{...floor,minimumEpisodes:100})}),
    contract({mode:"legacy_diagnostic"}),
  ]){
   const r=evaluateReferenceReplayV2(x);
   expect(r.replay).toEqual(evaluateReferenceReplay(x));expect(r.legacyVerdict).toBe(r.replay.status);
   expect(r.eligibleForReview).toBe(false);expect(r.authorization).toBe("not_authorized");expect(r.reasonCodes).toContain("legacy_diagnostic_only");
  }
  const weakResult=evaluateReferenceReplayV2(contract({mode:"legacy_diagnostic",baseline:policy("old",weak),candidate:policy("new",weak),selected:episodes(4),review:false}));
  expect(weakResult.reasonCodes).toEqual(expect.arrayContaining(["baseline_below_floor","reviewed_baseline_not_supplied"]));
  expect(weakResult.numericalVerdict).toBe("needs_review");
 });
 it("missing evidence, duplicate or invalid propensity do not reach review eligibility",()=>{
  const duplicate=episodes();duplicate.push(duplicate[0]);
  rejects(contract({selected:duplicate}),"replay_rejected");
  rejects(contract({selected:episodes().map(e=>({...e,learningMode:"contextual_bandit",behaviorProbability:null}))}),"replay_rejected");
  rejects(contract({selected:[]}),"invalid_evidence");
  expect(evaluateReferenceReplayV2(contract({selected:episodes(19)})).eligibleForReview).toBe(false);
 });
 it("rejects noncanonical strict action/episode identifiers while legacy stays diagnostic",()=>{
  const padded=episodes();padded[0]={...padded[0],episodeId:" fixture-0 "};
  rejects(contract({selected:padded}),"invalid_evidence");
  const logged=episodes();logged[0]={...logged[0],loggedAction:" old "};
  rejects(contract({selected:logged}),"invalid_evidence");
  rejects(contract({candidate:policy(" new ")}),"invalid_candidate_policy");
  const legacy=contract({mode:"legacy_diagnostic",selected:padded,candidate:policy(" new ")});
  expect(evaluateReferenceReplayV2(legacy).replay).toEqual(evaluateReferenceReplay(legacy));
  expect(evaluateReferenceReplayV2(legacy).eligibleForReview).toBe(false);
 });
 it("rejects proxies without invoking traps, exotic or cyclic JSON, sparse arrays and nonenumerable fields",()=>{
  const x=contract();let touched=0;
  const proxy=new Proxy(x,{ownKeys(){touched++;return Reflect.ownKeys(x);},getPrototypeOf(){touched++;return Object.getPrototypeOf(x);}});
  rejects(proxy,"invalid_json");expect(touched).toBe(0);
  const nested=new Proxy({pressure:.8},{getOwnPropertyDescriptor(){touched++;return undefined;}});
  rejects({...x,episodes:x.episodes.map((e,i)=>i?e:{...e,state:nested})},"invalid_json");
  expect(touched).toBe(0);
  const revoked=Proxy.revocable({},{});revoked.revoke();
  rejects({...x,engineIdentity:revoked.proxy},"invalid_json");
  const cycle:Record<string,unknown>={};cycle.self=cycle;
  rejects({...x,episodes:x.episodes.map((e,i)=>i?e:{...e,state:cycle})},"invalid_json");
  for(const state of [new Date(),Object.assign(Object.create({inherited:1}),{pressure:.8}),
    Object.defineProperty({pressure:.8},"hidden",{value:1}),{pressure:.8,[Symbol("secret")]:2},{bad:[,1]}]){
    rejects({...x,episodes:x.episodes.map((e,i)=>i?e:{...e,state})},"invalid_json");
  }
 });
 it("bounds v2 evidence and worst-case comparison without changing v1",()=>{
  const x=contract({selected:episodes(REFERENCE_REPLAY_V2_LIMITS.maxEpisodes+1)});
  rejects(x,"work_limit_exceeded");
  expect(evaluateReferenceReplay(x).sampleSize).toBe(REFERENCE_REPLAY_V2_LIMITS.maxEpisodes+1);
  const boundary=contract({selected:episodes(REFERENCE_REPLAY_V2_LIMITS.maxEpisodes)});
  expect(evaluateReferenceReplayV2(boundary).replay.sampleSize).toBe(REFERENCE_REPLAY_V2_LIMITS.maxEpisodes);
  const candidate=policy("new");
  (candidate.referencePolicy as JsonObject).rules=Array.from({length:REFERENCE_REPLAY_V2_LIMITS.maxRulesPerPolicy+1},()=>({all:[],action:"new"}));
  rejects(contract({candidate}),"work_limit_exceeded");
  const pathCandidate=policy("new");
  (pathCandidate.referencePolicy as JsonObject).rules=[{all:[{path:"x".repeat(REFERENCE_REPLAY_V2_LIMITS.maxPathCharacters+1),operator:"exists"}],action:"new"}];
  rejects(contract({candidate:pathCandidate}),"work_limit_exceeded");
  // The JSON node budget fits, but repeatedly canonicalizing structured
  // membership operands would multiply it; reject before the v1 work.
  const expensive=policy("new");
  (expensive.referencePolicy as JsonObject).rules=[{all:[{path:"items",operator:"contains",value:Array.from({length:500},(_,i)=>({value:i}))}],action:"new"}];
  const selected=episodes().map(e=>({...e,state:{items:Array.from({length:500},(_,i)=>({value:i}))}}));
  rejects(contract({candidate:expensive,selected}),"work_limit_exceeded");
 });
 it("rejects malformed package versions and same-build version substitution",()=>{
  const x=contract();
  for(const version of ["00.11.0","0.11.0-rc.01","0.11.0-rc..2","0.11.0-"]){
    rejects({...x,engineIdentity:{...engine,version}},"invalid_engine_identity");
  }
 });
});

it("v2 schema covers actual exact strict and diagnostic envelopes and rejects false authority",()=>{
 const json=JSON.parse(readFileSync(new URL("../../../../schemas/t2k-reference-replay.v2.schema.json",import.meta.url),"utf8"));
 const validate=new Ajv2020({strict:false}).compile(json);
 const strict=contract(),diagnostic=contract({mode:"legacy_diagnostic"});
 expect(validate(strict)).toBe(true);expect(validate(diagnostic)).toBe(true);
 expect(validate(evaluateReferenceReplayV2(strict))).toBe(true);
 const result=evaluateReferenceReplayV2(diagnostic);expect(validate(result)).toBe(true);
 expect(validate({...result,eligibleForReview:true})).toBe(false);
 expect(validate({...result,authorization:"authorized"})).toBe(false);
 const strictResult=evaluateReferenceReplayV2(strict);
 expect(validate({...strictResult,replay:{...strictResult.replay,statisticallyWeak:true}})).toBe(false);
 expect(validate({...strict,episodes:episodes(REFERENCE_REPLAY_V2_LIMITS.maxEpisodes+1)})).toBe(false);
 expect(validate({...strict,engineIdentity:{...engine,version:"0.11.0-rc.01"}})).toBe(false);
});
