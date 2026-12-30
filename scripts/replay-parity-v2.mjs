/** Exact 17-case differential corpus copied verbatim from the pinned Studio
 * source, compared without substituting its evaluator or repinning packages.
 * Run after local Core and exact Studio contracts builds:
 * node scripts/replay-parity-v2.mjs /path/to/studio-checkout
 */
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {execFileSync} from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import {fileURLToPath,pathToFileURL} from "node:url";
import {isDeepStrictEqual} from "node:util";
import {withLoggedChanceRule} from "./logged-chance-rule.mjs";
import {reasoningBuildManifest,verifyReasoningBuild} from "../packages/core/scripts/reasoning-build.mjs";
import {evaluateReferenceReplay as coreReplay} from "../packages/core/dist/reference-policy.js";
import {evaluateReferenceReplayV2,hashReferenceReplayV2Inputs,hashReferenceReplayV2ReviewedBaseline} from "../packages/core/dist/reference-replay-v2.js";
const frozen=process.argv[2]==="--frozen-studio";
const studioRoot=path.resolve(process.argv[frozen?3:2]??"");
const sha=b=>createHash("sha256").update(b).digest("hex");
const studioSourceCommit="09d114cb593ddeded665db74b7b0b4681c4447fd";
assert(process.argv[frozen?3:2],"Explicit local Studio checkout or independently pinned frozen Studio artifact required");
let original;
if(frozen){
  original=await fs.readFile(path.join(studioRoot,"scripts/replay-parity-corpus.mjs"),"utf8");
}else{
  assert.equal(execFileSync("git",["-C",studioRoot,"diff","--name-only",studioSourceCommit,"--","packages/studio-contracts","scripts/replay-parity-corpus.mjs"],{encoding:"utf8"}).trim(),"","Studio comparison source differs from pinned snapshot");
  original=execFileSync("git",["-C",studioRoot,"show",studioSourceCommit+":scripts/replay-parity-corpus.mjs"],{encoding:"utf8"});
}
assert.equal(sha(original),"08cbe3310c0e20b8456da2668b71d72d53fd963796ed626bc1c5bd24d77666ac","Pinned Studio corpus source differs");
const studioDistRoot=path.join(studioRoot,"packages/studio-contracts/dist");
const inventory={};
async function visit(dir){
 for(const entry of (await fs.readdir(dir,{withFileTypes:true})).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)){
  const full=path.join(dir,entry.name);assert(!entry.isSymbolicLink(),"Studio artifact symlink unsupported");
  if(entry.isDirectory())await visit(full);
  else if(/\.(js|json)$/.test(entry.name))inventory[path.relative(studioDistRoot,full).split(path.sep).join("/")]=sha(await fs.readFile(full));
 }
}
await visit(studioDistRoot);
const studioDistInventorySha256=sha(JSON.stringify(inventory));
if(frozen)assert.equal(studioDistInventorySha256,process.argv[4],"Frozen Studio executable inventory does not match independently recorded digest");
const originalCases=original.slice(original.indexOf("const floor="),original.indexOf("\nconst project="));
const reviewedCaseHash="c2977100d2645f8fccaa13123c76893f5c423efeb02bd43a91b95ba5a214e5ed";
assert.equal(sha(originalCases),reviewedCaseHash,"Pinned Studio corpus changed");
const thisSource=await fs.readFile(fileURLToPath(import.meta.url),"utf8");
assert.equal(sha(thisSource.slice(thisSource.indexOf("\nconst floor=")+1,thisSource.indexOf("\nconst project="))),reviewedCaseHash,"Copied case definitions drifted");
const studioModule=path.join(studioRoot,"packages/studio-contracts/dist/reference-policy.js");
const {evaluateReferenceReplay:studioReplay}=await import(pathToFileURL(studioModule).href);
const corePackage=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"../packages/core/package.json");
const manifest=JSON.parse(await fs.readFile(corePackage,"utf8"));
const build=reasoningBuildManifest(corePackage);
const engineIdentity={packageName:manifest.name,version:manifest.version,buildHash:build.buildHash};
const stablePublicRoot=process.env.T2K_REPLAY_STABLE_PACKAGE_DIR;
let stablePublicIdentity=null,stableReplay=null;
if(stablePublicRoot){
  stablePublicIdentity=verifyReasoningBuild(path.join(stablePublicRoot,"package.json"));
  assert.deepEqual(stablePublicIdentity,{version:"0.11.0",buildHash:"e06c9d1d787f20637b7096940b4636f819a273d6eba7fdc7d8541f3dbbed5a59"});
  stableReplay=(await import(pathToFileURL(path.join(stablePublicRoot,"dist/reference-policy.js")).href)).evaluateReferenceReplay;
}
const floor={minimumEpisodes:20,minimumImprovement:.05,minimumCoverage:.2,confidenceZ:1.96};
const policy=(action,evaluation=floor)=>({referencePolicy:{rules:[],defaultAction:action,evaluation}});
const baseEpisodes=(n=20)=>Array.from({length:n},(_,i)=>({
  episodeId:"fixture-"+i,state:{pressure:.8},loggedAction:i%2?"new":"old",scalarReward:i%2?1:-1,
  learningMode:"supervised_feedback",behaviorProbability:null,guardrailViolation:false,
}));
const input=(episodes=baseEpisodes(),baseline=policy("old"),candidate=policy("new"))=>({
  baselineSpecification:baseline,candidateSpecification:candidate,episodes
});
const legacy={...floor,minimumEpisodes:4};
const cases=[
  {id:"supported-20",value:input(),expected:["passed","passed"]},
  {id:"supported-19",value:input(baseEpisodes(19)),expected:["needs_review","needs_review"]},
  {id:"one-episode",value:input(baseEpisodes(1)),expected:["needs_review","needs_review"]},
  {id:"unobserved-action",value:input(baseEpisodes(),policy("old"),policy("unobserved")),expected:["needs_review","needs_review"]},
  {id:"same-policy-no-action-change",value:input(baseEpisodes(),policy("old"),policy("old")),expected:["failed","failed"]},
  {id:"adverse-candidate",value:input(baseEpisodes().map(e=>({...e,scalarReward:e.loggedAction==="new"?-1:1}))),expected:["failed","failed"]},
  {id:"matching-guardrail",value:input(baseEpisodes().map((e,i)=>({...e,guardrailViolation:i===1}))),expected:["failed","failed"]},
  {id:"missing-guardrail",value:input(baseEpisodes().map((e,i)=>i?e:{...e,guardrailViolation:undefined})),expected:["error","error"]},
  {id:"duplicate-episode",value:input([...baseEpisodes(),baseEpisodes()[0]]),expected:["error","error"]},
  {id:"conflicting-episode",value:input([...baseEpisodes(),{...baseEpisodes()[0],scalarReward:2}]),expected:["error","error"]},
  {id:"missing-bandit-propensity",value:input(baseEpisodes().map(e=>({...e,learningMode:"contextual_bandit"}))),expected:["error","error"]},
  {id:"invalid-bandit-propensity",value:input(baseEpisodes().map(e=>({...e,learningMode:"contextual_bandit",behaviorProbability:0}))),expected:["error","error"]},
  {id:"nonfinite-reward",value:input(baseEpisodes().map((e,i)=>i?e:{...e,scalarReward:Infinity})),expected:["error","error"]},
  {id:"threshold-equality",value:input(baseEpisodes().map(e=>({...e,scalarReward:e.loggedAction==="new"?.05:-.05}))),expected:["failed","failed"]},
  {id:"candidate-stronger-gate",value:input(baseEpisodes(),policy("old"),policy("new",{...floor,minimumEpisodes:100})),expected:["passed","needs_review"],difference:"Studio baseline owns assessment gate; Core uses stricter max. Candidate registration in Studio separately rejects changed gate."},
  {id:"strict-legacy-baseline",value:input(baseEpisodes(4),policy("old",legacy),policy("new",legacy)),expected:["error","needs_review"],difference:"Studio strict baseline contract rejects below-floor declaration; Core retains diagnostic contract and refuses positive weak pass."},
  {id:"explicit-legacy-baseline",value:input(baseEpisodes(4),policy("old",legacy),policy("new",legacy)),options:{evaluationContractValidationMode:"legacy"},expected:["passed","needs_review"],difference:"Studio explicit grandfathered mode treats declared four episodes as not weak. Core has non-waivable 20-sample promotion floor. Requires baseline migration, not silent semantics change."},
];

const project=result=>{
  const estimate=e=>({coverage:e.coverage,matchingEpisodes:e.matchingEpisodes,estimatedReward:e.estimatedReward,standardError:e.standardError,confidenceLower:e.confidenceLower,confidenceUpper:e.confidenceUpper,guardrailViolations:e.guardrailViolations});
  return {status:result.status,sampleSize:result.sampleSize,minimumEpisodes:result.minimumEpisodes,minimumCoverage:result.minimumCoverage,
    statisticallyWeak:result.statisticallyWeak,candidate:estimate(result.candidate),baseline:estimate(result.baseline),estimatedImprovement:result.estimatedImprovement,
    improvementStandardError:result.improvementStandardError,improvementConfidenceLower:result.improvementConfidenceLower,improvementConfidenceUpper:result.improvementConfidenceUpper,
    actionChanges:result.actionChanges,changedActionSupport:result.changedActionSupport??null};
};
const close=(a,b)=>{
  if(typeof a==="number"&&typeof b==="number")return Math.abs(a-b)<=1e-10*Math.max(1,Math.abs(a),Math.abs(b));
  if(a===b)return true;if(!a||!b||typeof a!=="object"||typeof b!=="object")return false;
  const ka=Object.keys(a).sort(),kb=Object.keys(b).sort();
  return ka.length===kb.length&&ka.every((k,i)=>k===kb[i]&&close(a[k],b[k]));
};
const legacyRun=(engine,c)=>{try{return {status:"evaluated",result:engine(c.value,c.options)}}catch{return {status:"error"}}};
function v2Run(c,mode){
  try{
    const hashes=hashReferenceReplayV2Inputs(c.value);
    const reviewedBaseline=mode==="strict"?{baselineSpecificationHash:hashes.baselineSpecificationHash,evaluation:c.value.baselineSpecification.referencePolicy.evaluation,reviewArtifactHash:"b".repeat(64)}:null;
    const value={format:"t2k.reference-replay.v2",mode,...c.value,hashes,reviewedBaseline,reviewedBaselineHash:reviewedBaseline?hashReferenceReplayV2ReviewedBaseline(reviewedBaseline):null,engineIdentity};
    return {status:"evaluated",result:evaluateReferenceReplayV2(value)};
  }catch(error){return {status:"rejected",code:error.code??"unexpected_error"}}
}
const knownStrict={
 "candidate-stronger-gate":"candidate_gate_mismatch",
 "strict-legacy-baseline":"baseline_below_floor",
 "explicit-legacy-baseline":"baseline_below_floor"
};
// The pinned cases log no chance. Core now holds back these three verdicts; every other outcome stays as pinned.
const loggedChanceCorrections={"supported-20":"needs_review","adverse-candidate":"needs_review","threshold-equality":"needs_review"};
const corrected=(run,c)=>run.status==="error"?run:{...run,result:withLoggedChanceRule(run.result,c.value.episodes)};
const rows=cases.map(c=>{
 const originalStudio=legacyRun(studioReplay,c),studio=corrected(originalStudio,c),core=legacyRun(coreReplay,c),strict=v2Run(c,"strict"),legacy=v2Run(c,"legacy_diagnostic");
 let stable=null;
 if(stableReplay){
   stable=legacyRun(stableReplay,c);
   assert.deepEqual(core,corrected(stable,c),c.id+" published stable v1 result changed beyond the logged-chance rule");
   const logged={...c,value:{...c.value,episodes:c.value.episodes.map(e=>({...e,behaviorProbability:e.behaviorProbability??.5}))}};
   assert.deepEqual(legacyRun(coreReplay,logged),legacyRun(stableReplay,logged),c.id+" published stable v1 result changed with logged chances");
 }
 const originalStatus=x=>x.status==="error"?"error":x.result.status;
 assert.deepEqual([originalStatus(originalStudio),originalStatus(core)],[c.expected[0],loggedChanceCorrections[c.id]??c.expected[1]],c.id+" original corpus changed");
 const rawParity=studio.status==="error"&&core.status==="error"?true:studio.status==="evaluated"&&core.status==="evaluated"&&close(project(studio.result),project(core.result));
 assert.equal(rawParity,!c.difference,c.id+" unexpected v1 comparison");
 const classification=knownStrict[c.id]??(core.status==="error"?"malformed_input":"same_declared_math");
 let strictNumericalParity=null;
 if(classification==="same_declared_math"){
   assert.equal(strict.status,"evaluated",c.id);
   strictNumericalParity=close(project(strict.result.replay),project(studio.result));
   assert(strictNumericalParity,c.id+" strict math delta");
   assert.deepEqual(strict.result.replay,core.result,c.id+" Core v1 math changed");
   assert.equal(strict.result.eligibleForReview,strict.result.numericalVerdict==="passed");
 }else{
   assert.equal(strict.status,"rejected",c.id);
   if(classification!=="malformed_input")assert.equal(strict.code,classification,c.id);
   else assert(["invalid_json","invalid_evidence","replay_rejected"].includes(strict.code),c.id+" unexplained malformed reason");
 }
 if(core.status==="evaluated"){
   assert.equal(legacy.status,"evaluated",c.id);
   assert.deepEqual(legacy.result.replay,core.result,c.id+" diagnostic v1 changed");
   assert.equal(legacy.result.eligibleForReview,false);
   assert.equal(legacy.result.legacyVerdict,core.result.status);
   assert.equal(legacy.result.authorization,"not_authorized");
 }else{assert.equal(legacy.status,"rejected",c.id);assert(["invalid_json","invalid_evidence","replay_rejected"].includes(legacy.code),c.id+" diagnostic malformed reason");}
 return {id:c.id,originalStudio:originalStatus(originalStudio),originalCore:originalStatus(core),originalNumericalParity:rawParity,classification,
   stablePublicV1:stable&&(isDeepStrictEqual(core,stable)?"identical":originalStatus(core)===originalStatus(stable)?"warning_added":"held_back"),
   strict:strict.status==="evaluated"?{status:strict.result.numericalVerdict,eligibleForReview:strict.result.eligibleForReview,authorization:strict.result.authorization,reportHash:strict.result.resultHash}:{status:"rejected",code:strict.code},
   strictNumericalParity,legacy:legacy.status==="evaluated"?{status:legacy.result.legacyVerdict,eligibleForReview:false,authorization:legacy.result.authorization,reportHash:legacy.result.resultHash}:{status:"rejected",code:legacy.code}};
});
assert.equal(rows.length,17);assert.equal(rows.filter(x=>!x.originalNumericalParity).length,3);
const result={format:"t2k.reference-replay-v2-differential.v1",scope:"Exact synthetic pure corpus; no persisted evidence adapter, authority, history rewrite, release or operational evaluation.",
 studioSourceCommit,studioComparisonArtifact:frozen?"frozen_compiled_inventory":"pinned_source_checkout",studioDistInventorySha256,studioDistSha256:sha(await fs.readFile(studioModule)),reviewedCaseHash,coreLocalBuildIdentity:engineIdentity,
 stablePublicIdentity,stablePublicV1:stableReplay?Object.fromEntries(["identical","warning_added","held_back"].map(kind=>[kind,rows.filter(x=>x.stablePublicV1===kind).length])):null,
 caseCount:rows.length,knownV1Differences:3,loggedChanceCorrections,strictClassified:rows.length,unexplainedDifferences:0,strictNumericalParity:rows.filter(x=>x.strictNumericalParity===true).length,
 rejectedStrict:rows.filter(x=>x.strict.status==="rejected").length,legacyEligible:0,rows};
console.log(JSON.stringify({...result,reportHash:sha(JSON.stringify(result))},null,2));
