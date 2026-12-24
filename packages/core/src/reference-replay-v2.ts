/** Explicit versioned reference replay contract. The v1 evaluator is retained
 * unchanged: strict v2 gates before calling it, so equal baseline/candidate
 * gates have exactly the same numerical semantics. No approval or activation. */
import { canonicalJson, semanticHash } from "./compiler.js";
import { isProxy } from "node:util/types";
import { REFERENCE_JSON_INPUT_LIMITS } from "./reference-json-input.js";
import { evaluateReferenceReplay, parseReferencePolicySpecification,
  type ReferencePolicySpecification, type ReferenceReplayEpisode, type ReferenceReplayResult } from "./reference-policy.js";
import type { JsonObject, JsonValue } from "./types.js";

export const REFERENCE_REPLAY_V2_FORMAT = "t2k.reference-replay.v2" as const;
export const REFERENCE_REPLAY_V2_FLOOR = Object.freeze({
  minimumEpisodes: 20, minimumImprovement: 0, confidenceZ: 1.96, minimumCoverage: 0.2,
} as const);
/** Bounded synchronous comparison profile, not a wall-clock/isolation guarantee. */
export const REFERENCE_REPLAY_V2_LIMITS = Object.freeze({
  maxEpisodes: 1000, maxRulesPerPolicy: 128, maxConditionsPerPolicy: 256,
  maxPathCharacters: 512, maxComparisonWork: 5_000_000,
} as const);
export type ReferenceReplayV2Gate = ReferencePolicySpecification["evaluation"];
export type ReferenceReplayV2Mode = "strict" | "legacy_diagnostic";
export interface ReferenceReplayV2Hashes {
  baselineSpecificationHash: string;
  candidateSpecificationHash: string;
  selectedEvidenceHash: string;
}
export interface ReferenceReplayV2ReviewedBaseline {
  baselineSpecificationHash: string;
  evaluation: ReferenceReplayV2Gate;
  /** Caller supplies independently retained review artifact digest. The pure
   * evaluator cannot verify reviewer authority or that the artifact exists. */
  reviewArtifactHash: string;
}
export interface ReferenceReplayV2EngineIdentity {
  packageName: "@t2kai/core";
  version: string;
  buildHash: string;
}
export interface ReferenceReplayV2Input {
  format: typeof REFERENCE_REPLAY_V2_FORMAT;
  mode: ReferenceReplayV2Mode;
  baselineSpecification: JsonObject;
  candidateSpecification: JsonObject;
  episodes: ReferenceReplayEpisode[];
  hashes: ReferenceReplayV2Hashes;
  reviewedBaseline: ReferenceReplayV2ReviewedBaseline | null;
  reviewedBaselineHash: string | null;
  engineIdentity: ReferenceReplayV2EngineIdentity;
}
export type ReferenceReplayV2ErrorCode =
  | "invalid_json" | "invalid_envelope" | "invalid_hash" | "baseline_hash_mismatch"
  | "candidate_hash_mismatch" | "evidence_hash_mismatch" | "invalid_engine_identity"
  | "invalid_baseline_policy" | "invalid_candidate_policy" | "invalid_baseline_gate"
  | "invalid_candidate_gate" | "review_required" | "review_hash_mismatch"
  | "reviewed_baseline_mismatch" | "baseline_below_floor" | "candidate_gate_mismatch"
  | "invalid_evidence" | "work_limit_exceeded" | "replay_rejected";
export class ReferenceReplayV2Error extends Error {
  public readonly code: ReferenceReplayV2ErrorCode;
  public readonly fields: readonly (keyof ReferenceReplayV2Gate)[];
  constructor(code: ReferenceReplayV2ErrorCode, fields: readonly (keyof ReferenceReplayV2Gate)[] = []) {
    super("Reference replay v2 rejected: " + code);
    this.name = "ReferenceReplayV2Error";
    this.code = code;
    this.fields = Object.freeze([...fields]);
  }
}
export type ReferenceReplayV2ReasonCode =
  | "strict_contract_validated" | "legacy_diagnostic_only" | "baseline_below_floor"
  | "candidate_gate_mismatch" | "reviewed_baseline_not_supplied" | "numerical_pass"
  | "numerical_fail" | "numerical_needs_review";
export interface ReferenceReplayV2Result {
  format: typeof REFERENCE_REPLAY_V2_FORMAT;
  mode: ReferenceReplayV2Mode;
  contractStatus: "validated" | "diagnostic_only";
  engineIdentity: ReferenceReplayV2EngineIdentity & { verification: "caller_declared_not_verified" };
  hashes: ReferenceReplayV2Hashes;
  reviewedBaseline: ReferenceReplayV2ReviewedBaseline | null;
  reviewedBaselineHash: string | null;
  declaredBaselineGate: ReferenceReplayV2Gate;
  declaredCandidateGate: ReferenceReplayV2Gate;
  effectiveGate: ReferenceReplayV2Gate;
  contractHash: string;
  numericalVerdict: ReferenceReplayResult["status"];
  legacyVerdict: ReferenceReplayResult["status"] | null;
  eligibleForReview: boolean;
  authorization: "not_authorized";
  reasonCodes: ReferenceReplayV2ReasonCode[];
  replay: ReferenceReplayResult;
  resultHash: string;
}

const hashPattern = /^[a-f0-9]{64}$/;
const gateKeys = ["minimumEpisodes", "minimumImprovement", "confidenceZ", "minimumCoverage"] as const;
function fail(code: ReferenceReplayV2ErrorCode, fields?: readonly (keyof ReferenceReplayV2Gate)[]): never {
  throw new ReferenceReplayV2Error(code, fields);
}
function object(x: unknown): x is JsonObject {
  return Boolean(x && typeof x === "object" && !Array.isArray(x));
}
function exactKeys(x: unknown, keys: readonly string[]): x is JsonObject {
  return object(x) && Object.keys(x).length === keys.length && keys.every(k => Object.hasOwn(x,k));
}
// One bounded descriptor-only pass. Unlike the legacy shared snapshot, v2
// rejects explicit undefined, non-JSON prototypes and even nested proxies
// before reading descriptors. Evaluate only this own-data copy.
function strictSnapshot(raw: unknown): JsonValue {
  let nodes=0, text=0;
  const ancestors=new WeakSet<object>();
  function countText(value:string) {
    text+=value.length;
    if(text>REFERENCE_JSON_INPUT_LIMITS.maxTextCharacters)fail("invalid_json");
  }
  function copy(value:unknown,depth:number):JsonValue {
    if(++nodes>REFERENCE_JSON_INPUT_LIMITS.maxNodes||depth>REFERENCE_JSON_INPUT_LIMITS.maxDepth)fail("invalid_json");
    if(value===null||typeof value==="boolean")return value;
    if(typeof value==="string"){countText(value);return value;}
    if(typeof value==="number"){if(!Number.isFinite(value))fail("invalid_json");return value;}
    if(!value||typeof value!=="object"||isProxy(value)||ancestors.has(value))fail("invalid_json");
    const proto=Object.getPrototypeOf(value);
    const array=Array.isArray(value);
    if(array?proto!==Array.prototype:proto!==Object.prototype&&proto!==null)fail("invalid_json");
    const keys=Reflect.ownKeys(value);
    if(keys.length>REFERENCE_JSON_INPUT_LIMITS.maxNodes-nodes+Number(array)||keys.some(key=>typeof key!=="string"))fail("invalid_json");
    ancestors.add(value);
    const own=(key:string):JsonValue=>{
      const d=Object.getOwnPropertyDescriptor(value,key);
      if(!d||!("value" in d)||!d.enumerable)fail("invalid_json");
      return copy(d.value,depth+1);
    };
    let output:JsonValue;
    if(array){
      const length=Object.getOwnPropertyDescriptor(value,"length")?.value;
      if(!Number.isSafeInteger(length)||length<0||keys.length!==length+1||
        keys.some(key=>key!=="length"&&!/^(0|[1-9]\d*)$/.test(String(key))))fail("invalid_json");
      const result:JsonValue[]=[];
      for(let i=0;i<length;i++)result.push(own(String(i)));
      output=result;
    }else{
      const result=Object.create(null) as JsonObject;
      for(const key of keys as string[]){countText(key);result[key]=own(key);}
      output=result;
    }
    ancestors.delete(value);return output;
  }
  try{return copy(raw,0);}catch(error){
    if(error instanceof ReferenceReplayV2Error)throw error;
    fail("invalid_json");
  }
}
function digest(kind: string, value: JsonValue | object) {
  return semanticHash({ format: REFERENCE_REPLAY_V2_FORMAT, kind, value });
}
function hashString(x: unknown): x is string {return typeof x === "string" && hashPattern.test(x);}
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/;
function validVersion(value:unknown):value is string{
  if(typeof value!=="string"||value.length>80)return false;
  const match=versionPattern.exec(value);
  return Boolean(match&&(!match[4]||match[4].split(".").every(part=>part&&!/^0\d+$/.test(part))));
}
function validEngineIdentity(value:unknown):value is JsonObject{
  return exactKeys(value,["packageName","version","buildHash"])&&value.packageName==="@t2kai/core"&&validVersion(value.version)&&hashString(value.buildHash);
}
export function hashReferenceReplayV2Inputs(input: { baselineSpecification: unknown; candidateSpecification: unknown; episodes: unknown }): ReferenceReplayV2Hashes {
  const copy=strictSnapshot(input);
  if(!exactKeys(copy,["baselineSpecification","candidateSpecification","episodes"]))fail("invalid_envelope");
  return {
    baselineSpecificationHash: digest("baseline-specification",copy.baselineSpecification!),
    candidateSpecificationHash: digest("candidate-specification",copy.candidateSpecification!),
    selectedEvidenceHash: digest("ordered-selected-evidence",copy.episodes!),
  };
}
export function hashReferenceReplayV2ReviewedBaseline(reviewedBaseline: unknown): string {
  return digest("reviewed-baseline-contract",strictSnapshot(reviewedBaseline));
}
function gateFrom(value: JsonValue | undefined, code: "invalid_baseline_gate" | "invalid_candidate_gate"): ReferenceReplayV2Gate {
  if (!exactKeys(value,gateKeys)) fail(code);
  const {minimumEpisodes,minimumImprovement,confidenceZ,minimumCoverage}=value;
  if(typeof minimumEpisodes!=="number"||!Number.isSafeInteger(minimumEpisodes)||minimumEpisodes<1||
    typeof minimumImprovement!=="number"||!Number.isFinite(minimumImprovement)||
    typeof confidenceZ!=="number"||!Number.isFinite(confidenceZ)||confidenceZ<=0||
    typeof minimumCoverage!=="number"||!Number.isFinite(minimumCoverage)||minimumCoverage<=0||minimumCoverage>1)fail(code);
  return {minimumEpisodes,minimumImprovement,confidenceZ,minimumCoverage};
}
function parseDeclared(spec:JsonValue, baseline:boolean,mode:ReferenceReplayV2Mode):ReferencePolicySpecification {
  if(!object(spec))fail(baseline?"invalid_baseline_policy":"invalid_candidate_policy");
  const raw=spec.referencePolicy;
  if(!object(raw))fail(baseline?"invalid_baseline_policy":"invalid_candidate_policy");
  // Strict v2 requires the full declaration, never implicit parser defaults.
  // Diagnostic mode preserves historical v1 parser defaults when absent.
  let explicit:ReferenceReplayV2Gate|undefined;
  if(mode==="strict"){
    explicit=gateFrom(raw.evaluation,baseline?"invalid_baseline_gate":"invalid_candidate_gate");
    const canonicalAction=(action:unknown)=>typeof action==="string"&&action.length>0&&action===action.trim();
    if(!canonicalAction(raw.defaultAction)||!Array.isArray(raw.rules)||
       raw.rules.some(rule=>!object(rule)||!canonicalAction(rule.action)))fail(baseline?"invalid_baseline_policy":"invalid_candidate_policy");
  }
  let parsed:ReferencePolicySpecification;
  try{parsed=parseReferencePolicySpecification(spec);}catch{fail(baseline?"invalid_baseline_policy":"invalid_candidate_policy");}
  return {...parsed,evaluation:explicit??parsed.evaluation};
}
// The v1 numerical implementation remains unchanged. Bound the new lane's
// input size and conservative worst-case condition-comparison work so a wide
// policy and many/large states cannot multiply a bounded JSON snapshot into
// an unbounded synchronous computation. Units are deterministic, not a
// calibrated runtime or resource isolation claim.
function weight(value:unknown):number{
  if(typeof value==="string")return 1+Math.ceil(value.length/64);
  if(Array.isArray(value))return 1+value.reduce<number>((n,v)=>n+weight(v),0);
  if(value&&typeof value==="object")return 1+Object.entries(value).reduce((n,[k,v])=>n+Math.ceil(k.length/64)+weight(v),0);
  return 1;
}
function checkWork(episodes:JsonValue[],policies:ReferencePolicySpecification[]){
  const limits=REFERENCE_REPLAY_V2_LIMITS, n=episodes.length;
  if(n>limits.maxEpisodes)fail("work_limit_exceeded");
  const stateWeight=episodes.reduce<number>((total,e)=>total+weight((e as JsonObject).state),0);
  let work=stateWeight+n;
  for(const policy of policies){
    const conditions=policy.rules.flatMap(rule=>rule.all);
    if(policy.rules.length>limits.maxRulesPerPolicy||conditions.length>limits.maxConditionsPerPolicy||
      conditions.some(c=>c.path.length>limits.maxPathCharacters))fail("work_limit_exceeded");
    work+=n*policy.rules.length;
    for(const c of conditions){
      const expected=weight(c.value);
      work+=n*(1+c.path.split(".").length+Math.ceil(c.path.length/64));
      if(c.operator==="eq"||c.operator==="neq")work+=stateWeight+n*expected;
      else if(c.operator==="in")work+=stateWeight*(Array.isArray(c.value)?c.value.length:0)+n*expected;
      else if(c.operator==="contains")work+=stateWeight*(1+expected);
      if(work>limits.maxComparisonWork)fail("work_limit_exceeded");
    }
  }
  if(work>limits.maxComparisonWork)fail("work_limit_exceeded");
}
const below=(gate:ReferenceReplayV2Gate)=>gateKeys.filter(k=>gate[k]<REFERENCE_REPLAY_V2_FLOOR[k]);
const different=(a:ReferenceReplayV2Gate,b:ReferenceReplayV2Gate)=>gateKeys.filter(k=>a[k]!==b[k]);

/**
 * Pure v2 gate plus numerical replay. Exact canonical JSON hashes bind the
 * original policies and ordered evidence, not a reinterpreted gate. A
 * caller-declared review digest and engine identity are not authenticated
 * approval or package attestation. Eligible means numerical review only.
 */
export function evaluateReferenceReplayV2(input: unknown): ReferenceReplayV2Result {
  const x=strictSnapshot(input);
  if(!exactKeys(x,["format","mode","baselineSpecification","candidateSpecification","episodes","hashes","reviewedBaseline","reviewedBaselineHash","engineIdentity"])||
     x.format!==REFERENCE_REPLAY_V2_FORMAT||(x.mode!=="strict"&&x.mode!=="legacy_diagnostic"))fail("invalid_envelope");
  const mode:ReferenceReplayV2Mode=x.mode;
  if(!exactKeys(x.hashes,["baselineSpecificationHash","candidateSpecificationHash","selectedEvidenceHash"])||
     !hashString(x.hashes.baselineSpecificationHash)||!hashString(x.hashes.candidateSpecificationHash)||!hashString(x.hashes.selectedEvidenceHash))fail("invalid_hash");
  const hashes:ReferenceReplayV2Hashes={
    baselineSpecificationHash:digest("baseline-specification",x.baselineSpecification!),
    candidateSpecificationHash:digest("candidate-specification",x.candidateSpecification!),
    selectedEvidenceHash:digest("ordered-selected-evidence",x.episodes!),
  };
  if(hashes.baselineSpecificationHash!==x.hashes.baselineSpecificationHash)fail("baseline_hash_mismatch");
  if(hashes.candidateSpecificationHash!==x.hashes.candidateSpecificationHash)fail("candidate_hash_mismatch");
  if(hashes.selectedEvidenceHash!==x.hashes.selectedEvidenceHash)fail("evidence_hash_mismatch");
  if(!validEngineIdentity(x.engineIdentity))fail("invalid_engine_identity");
  const engineIdentity={packageName:"@t2kai/core" as const,version:x.engineIdentity.version as string,buildHash:x.engineIdentity.buildHash as string,verification:"caller_declared_not_verified" as const};
  const baselinePolicy=parseDeclared(x.baselineSpecification!,true,mode);
  const candidatePolicy=parseDeclared(x.candidateSpecification!,false,mode);
  const baseline=baselinePolicy.evaluation,candidate=candidatePolicy.evaluation;
  let review:ReferenceReplayV2ReviewedBaseline|null=null;
  let reviewHash:string|null=null;
  if(x.reviewedBaseline===null){
    if(x.reviewedBaselineHash!==null)fail("invalid_hash");
    if(mode==="strict")fail("review_required");
  }else{
    if(!exactKeys(x.reviewedBaseline,["baselineSpecificationHash","evaluation","reviewArtifactHash"])||
      !hashString(x.reviewedBaseline.baselineSpecificationHash)||!hashString(x.reviewedBaseline.reviewArtifactHash)||!hashString(x.reviewedBaselineHash))fail("invalid_hash");
    reviewHash=digest("reviewed-baseline-contract",x.reviewedBaseline);
    if(reviewHash!==x.reviewedBaselineHash)fail("review_hash_mismatch");
    const reviewedGate=gateFrom(x.reviewedBaseline.evaluation,"invalid_baseline_gate");
    if(x.reviewedBaseline.baselineSpecificationHash!==hashes.baselineSpecificationHash||different(baseline,reviewedGate).length)fail("reviewed_baseline_mismatch");
    review={baselineSpecificationHash:hashes.baselineSpecificationHash,evaluation:reviewedGate,reviewArtifactHash:x.reviewedBaseline.reviewArtifactHash};
  }
  const weak=below(baseline),delta=different(baseline,candidate);
  if(mode==="strict"){
    if(weak.length)fail("baseline_below_floor",weak);
    if(delta.length)fail("candidate_gate_mismatch",delta);
  }
  if(!Array.isArray(x.episodes)||!x.episodes.length||x.episodes.some(e=>!exactKeys(e,["episodeId","state","loggedAction","scalarReward","learningMode","behaviorProbability","guardrailViolation"])||!object(e.state)))fail("invalid_evidence");
  if(mode==="strict"&&x.episodes.some(e=>{
    const row=e as JsonObject;
    return typeof row.episodeId!=="string"||row.episodeId.length===0||row.episodeId!==row.episodeId.trim()||
      typeof row.loggedAction!=="string"||row.loggedAction.length===0||row.loggedAction!==row.loggedAction.trim();
  }))fail("invalid_evidence");
  checkWork(x.episodes,[baselinePolicy,candidatePolicy]);
  let replay:ReferenceReplayResult;
  try{replay=evaluateReferenceReplay({baselineSpecification:x.baselineSpecification as JsonObject,candidateSpecification:x.candidateSpecification as JsonObject,episodes:x.episodes as unknown as ReferenceReplayEpisode[]});}
  catch{fail("replay_rejected");}
  // v1 math is unchanged; strict declarations are equal so its max operator
  // cannot silently revise the reviewed baseline. Legacy exposes actual v1 max.
  const effectiveGate:ReferenceReplayV2Gate={minimumEpisodes:Math.max(baseline.minimumEpisodes,candidate.minimumEpisodes),
    minimumImprovement:Math.max(baseline.minimumImprovement,candidate.minimumImprovement),confidenceZ:Math.max(baseline.confidenceZ,candidate.confidenceZ),minimumCoverage:Math.max(baseline.minimumCoverage,candidate.minimumCoverage)};
  const reasons:ReferenceReplayV2ReasonCode[]=[mode==="strict"?"strict_contract_validated":"legacy_diagnostic_only"];
  if(mode==="legacy_diagnostic"){
    if(weak.length)reasons.push("baseline_below_floor");
    if(delta.length)reasons.push("candidate_gate_mismatch");
    if(!review)reasons.push("reviewed_baseline_not_supplied");
  }
  reasons.push(replay.status==="passed"?"numerical_pass":replay.status==="failed"?"numerical_fail":"numerical_needs_review");
  const contract={
    format:REFERENCE_REPLAY_V2_FORMAT,mode,contractStatus:mode==="strict"?"validated" as const:"diagnostic_only" as const,
    engineIdentity,hashes,reviewedBaseline:review,reviewedBaselineHash:reviewHash,
    declaredBaselineGate:baseline,declaredCandidateGate:candidate,effectiveGate,
  };
  const result={...contract,contractHash:digest("validated-contract",contract),
    numericalVerdict:replay.status,legacyVerdict:mode==="legacy_diagnostic"?replay.status:null,
    eligibleForReview:mode==="strict"&&replay.status==="passed"&&!replay.statisticallyWeak,
    authorization:"not_authorized" as const,reasonCodes:reasons,replay};
  return {...result,resultHash:digest("result",result)};
}

/** Separately retained verifier anchor. The host must independently resolve
 * verified package identity and preserve the expected commitments. Merely
 * supplying this object is not authentication of that host or artifact. */
export interface ReferenceReplayV2VerificationAnchor {
  engineIdentity:ReferenceReplayV2EngineIdentity;
  contractHash:string;
  resultHash:string;
}
/** Recompute the exact pure v2 result. Optional anchor prevents replacing an
 * independently retained identity/contract/result, including same-build
 * different-version packages. Neither mode attests the running binary. */
export function verifyReferenceReplayV2Result(input: unknown, result: unknown, anchor?:ReferenceReplayV2VerificationAnchor): boolean {
  try {
    const supplied=strictSnapshot(result), expected=evaluateReferenceReplayV2(input);
    if(canonicalJson(supplied)!==canonicalJson(expected))return false;
    if(anchor===undefined)return true;
    const pinned=strictSnapshot(anchor);
    if(!exactKeys(pinned,["engineIdentity","contractHash","resultHash"])||
       !validEngineIdentity(pinned.engineIdentity)||!hashString(pinned.contractHash)||!hashString(pinned.resultHash))return false;
    const {verification:_,...declaredIdentity}=expected.engineIdentity;
    return canonicalJson(pinned.engineIdentity)===canonicalJson(declaredIdentity)&&
      pinned.contractHash===expected.contractHash&&pinned.resultHash===expected.resultHash;
  } catch { return false; }
}
