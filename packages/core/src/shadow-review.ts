/** Offline, evidence-bound shadow replay. Does not activate, promote, or roll back a policy. */
import { canonicalJson, semanticHash } from "./compiler.js";
import { array, identifier, integer, object, reasoningData, requireCondition, textValue, timestamp } from "./reasoning-input.js";
import { evaluateReferencePolicy, evaluateReferenceReplay, parseReferencePolicySpecification, type ReferenceReplayResult, type ReferencePolicySpecification, type ReferenceReplayEpisode } from "./reference-policy.js";
import { evaluateReferenceReward, type ReferenceRewardEvaluation } from "./reference-reward.js";
import type { JsonObject, RewardDimensionSpec } from "./types.js";

export const SHADOW_REVIEW_VERSION = "t2k.shadow-review.v1" as const;
export const SHADOW_FREEZE_VERSION = "t2k.shadow-freeze.v1" as const;
const ABSTAIN = "abstain";
interface Locator { sourceRef: string; locator: string }
export interface ShadowObservation extends Locator {
  measureRef: string; observedValue: number; baselineValue: number | null;
  unit: string; observationWindow: string; observedAt: string;
}
export interface ShadowEpisode {
  episodeId: string;
  graphKey: string;
  behaviorVersionId: string;
  /** Host-pinned independence group (account, subject, or time-series group). */
  groupId: string;
  stateObservedAt: string;
  decisionAt: string;
  closedAt: string;
  state: JsonObject;
  stateCoverage: "complete" | "partial" | "unknown";
  stateSource: Locator;
  behaviorSource: Locator;
  loggedAction: string;
  /** Independently logged full per-episode behavior distribution. */
  probabilities: Record<string, number>;
  allowedActions: string[];
  outcomeCoverage: "complete" | "partial" | "unknown";
  observations: ShadowObservation[];
}
export interface ShadowPolicy {
  versionId: string;
  specification: JsonObject;
}
export interface ShadowObjective extends Locator {
  objectiveRef: string; revision: string; rewardSpec: RewardDimensionSpec[];
}
export interface ShadowCriteria {
  minimumEpisodes: number; minimumImprovement: number; confidenceZ: number;
  minimumCoverage: number; minimumPropensity: number;
}
export interface ShadowTrainingInput {
  graphKey: string;
  ontologyHash: string;
  runtimeBuildHash: string;
  policyKey: string;
  candidate: ShadowPolicy;
  baseline: ShadowPolicy;
  objective: ShadowObjective;
  criteria: ShadowCriteria;
  actions: string[];
  frozenAt: string;
  training: ShadowEpisode[];
}
export interface ShadowReviewInput {
  trainingInput: ShadowTrainingInput;
  /** Independently stored pre-evaluation binding, not from receipt being checked. */
  expectedFreezeHash: string;
  holdout: ShadowEpisode[];
  /** Host-pinned held-out dataset digest, after outcome records close. */
  expectedHoldoutHash: string;
  evaluatedAt: string;
}
type RowIssue = "state_unavailable" | "outcome_unavailable" | "abstained" | "behavior_support_missing" | "candidate_action_prohibited" | "baseline_action_prohibited" | "candidate_guardrail_violation" | "baseline_guardrail_violation";
interface ShadowRow {
  episodeId: string; groupId: string; behaviorVersionId: string; evidenceHash: string; loggedAction: string;
  candidateAction: string | null; baselineAction: string | null;
  candidateMatched: boolean; baselineMatched: boolean;
  issues: RowIssue[];
  reward: ReferenceRewardEvaluation | null;
  sources: Locator[];
}
interface ShadowSummary {
  sampleSize: number; stateCoverage: number; outcomeCoverage: number;
  candidateMatchCoverage: number; baselineMatchCoverage: number;
  candidateAbstentions: number; baselineAbstentions: number;
  rows: ShadowRow[];
  replay: ReferenceReplayResult | null;
  status: "passed" | "failed" | "needs_review";
  notes: string[];
}
export interface ShadowFreeze {
  freezeVersion: typeof SHADOW_FREEZE_VERSION;
  graphKey: string; ontologyHash: string; runtimeBuildHash: string; policyKey: string;
  candidateVersionId: string; candidateHash: string; baselineVersionId: string;
  /** Exact previous version for a hypothetical rollback plan, not executed. */
  rollbackVersionId: string; rollbackHash: string;
  objectiveHash: string; criteriaHash: string; actionsHash: string;
  trainingHash: string; frozenAt: string;
  training: ShadowSummary;
  authorization: "not_authorized";
  freezeHash: string;
}
export interface ShadowReview {
  reportVersion: typeof SHADOW_REVIEW_VERSION;
  method: "offline_logged_shadow_replay";
  authorization: "not_authorized";
  activation: "not_performed";
  interpretation: "noncausal_replay_only";
  freeze: ShadowFreeze; evaluatedAt: string; holdoutHash: string;
  holdout: ShadowSummary;
  status: "eligible_for_review" | "failed" | "needs_review";
  reportHash: string;
}

const normalizeAt = (at: string, label: string) => new Date(timestamp(at, label)).toISOString();
function digest(v: unknown, label: string) { requireCondition(typeof v === "string" && /^[a-f0-9]{64}$/.test(v), "invalid_contract", label + " requires SHA-256."); }
function coverage(v: unknown) { requireCondition(["complete","partial","unknown"].includes(v as string), "invalid_contract", "Unknown coverage state."); }
function locator(v: Locator) { object(v, ["sourceRef","locator"]); textValue(v.sourceRef,"Source reference"); textValue(v.locator,"Source locator"); }
const locatorKey = (v: Locator) => canonicalJson([v.sourceRef,v.locator]);
function distinctIds(values: string[], label: string) { requireCondition(new Set(values).size===values.length,"duplicate_evidence",label+" must be distinct."); }
function scalar(v: number, min: number, max: number, label: string) {
  requireCondition(typeof v==="number" && Number.isFinite(v) && v>=min && v<=max,"invalid_contract",label+" is outside its supported range.");
}
function episodesData(input: ShadowEpisode[]): ShadowEpisode[] {
  const episodes=reasoningData(input) as ShadowEpisode[];
  array(episodes, 1000, "Episodes"); requireCondition(episodes.length>0,"invalid_contract","An episode set cannot be empty.");
  const refs: string[]=[];
  for(const e of episodes) {
    object(e,["episodeId","graphKey","behaviorVersionId","groupId","stateObservedAt","decisionAt","closedAt","state","stateCoverage","stateSource","behaviorSource","loggedAction","probabilities","allowedActions","outcomeCoverage","observations"]);
    identifier(e.episodeId,"Episode id"); identifier(e.graphKey,"Episode graph key"); identifier(e.behaviorVersionId,"Behavior version"); identifier(e.groupId,"Independence group");
    e.stateObservedAt=normalizeAt(e.stateObservedAt,"State observation");e.decisionAt=normalizeAt(e.decisionAt,"Decision time");e.closedAt=normalizeAt(e.closedAt,"Episode close");
    requireCondition(e.stateObservedAt<=e.decisionAt && e.decisionAt<e.closedAt,"invalid_timestamp","State must precede decision and outcome close.");
    requireCondition(e.state && typeof e.state==="object" && !Array.isArray(e.state),"invalid_contract","State must be an object.");
    coverage(e.stateCoverage);coverage(e.outcomeCoverage);
    locator(e.stateSource);locator(e.behaviorSource); refs.push(locatorKey(e.stateSource),locatorKey(e.behaviorSource));
    identifier(e.loggedAction,"Logged action");
    array(e.allowedActions,64,"Allowed actions");e.allowedActions.forEach(a=>identifier(a,"Allowed action"));
    distinctIds(e.allowedActions,"Allowed actions");e.allowedActions.sort();
    requireCondition(e.probabilities && typeof e.probabilities==="object" && !Array.isArray(e.probabilities),"invalid_contract","Behavior probabilities must be an object.");
    array(e.observations,32,"Observations");
    const dimensions:string[]=[];
    for(const o of e.observations) {
      object(o,["measureRef","observedValue","baselineValue","unit","observationWindow","observedAt","sourceRef","locator"]);
      textValue(o.measureRef,"Measure reference");textValue(o.unit,"Measured unit");textValue(o.observationWindow,"Observation window");
      scalar(o.observedValue,-Number.MAX_VALUE,Number.MAX_VALUE,"Observed value");
      if(o.baselineValue!==null) scalar(o.baselineValue,-Number.MAX_VALUE,Number.MAX_VALUE,"Baseline");
      o.observedAt=normalizeAt(o.observedAt,"Reward observation time");
      requireCondition(o.observedAt>e.decisionAt && o.observedAt<=e.closedAt,"invalid_timestamp","Outcome must follow decision and precede episode close.");
      textValue(o.sourceRef,"Outcome source");textValue(o.locator,"Outcome locator"); refs.push(locatorKey(o));
      dimensions.push(canonicalJson([o.measureRef,o.observationWindow]));
    }
    distinctIds(dimensions,"Observation dimensions");e.observations.sort((a,b)=>a.measureRef<b.measureRef?-1:a.measureRef>b.measureRef?1:a.observationWindow<b.observationWindow?-1:a.observationWindow>b.observationWindow?1:0);
  }
  distinctIds(episodes.map(e=>e.episodeId),"Episode IDs"); distinctIds(episodes.map(e=>e.groupId),"Independence groups");
  distinctIds(refs,"Episode evidence locators");
  return episodes.sort((a,b)=>a.episodeId<b.episodeId?-1:a.episodeId>b.episodeId?1:0);
}
/** Host can pin this digest before running evaluation. No authenticity guarantee. */
export function computeShadowEpisodeSetHash(episodes: ShadowEpisode[]) { return semanticHash(episodesData(episodes)); }

function normalizeTraining(input: ShadowTrainingInput) {
  const t=reasoningData(input) as ShadowTrainingInput;
  object(t,["graphKey","ontologyHash","runtimeBuildHash","policyKey","candidate","baseline","objective","criteria","actions","frozenAt","training"]);
  identifier(t.graphKey,"Graph key");identifier(t.policyKey,"Policy key");digest(t.ontologyHash,"Ontology hash");digest(t.runtimeBuildHash,"Runtime hash");
  t.frozenAt=normalizeAt(t.frozenAt,"Candidate freeze time");
  for(const p of [t.candidate,t.baseline]) {object(p,["versionId","specification"]);identifier(p.versionId,"Policy version");}
  requireCondition(t.candidate.versionId!==t.baseline.versionId,"invalid_contract","Candidate and baseline must be distinct policy versions.");
  object(t.criteria,["minimumEpisodes","minimumImprovement","confidenceZ","minimumCoverage","minimumPropensity"]);
  integer(t.criteria.minimumEpisodes,20,1000,"Minimum episodes");
  scalar(t.criteria.minimumImprovement,Number.EPSILON,2,"Minimum improvement");scalar(t.criteria.confidenceZ,1.96,10,"Confidence Z");
  scalar(t.criteria.minimumCoverage,0.2,1,"Minimum matching coverage");scalar(t.criteria.minimumPropensity,0.01,1,"Minimum behavior propensity");
  array(t.actions,64,"Action universe");requireCondition(t.actions.length>0,"invalid_contract","Action universe is empty.");
  t.actions.forEach(a=>identifier(a,"Action"));distinctIds(t.actions,"Action universe");requireCondition(!t.actions.includes(ABSTAIN),"invalid_contract","Abstain is a policy review state, not a logged action.");t.actions.sort();
  const expected={minimumEpisodes:t.criteria.minimumEpisodes,minimumImprovement:t.criteria.minimumImprovement,confidenceZ:t.criteria.confidenceZ,minimumCoverage:t.criteria.minimumCoverage};
  for(const p of [t.candidate,t.baseline]){
    const parsed=parseReferencePolicySpecification(p.specification);
    requireCondition(canonicalJson(parsed.evaluation)===canonicalJson(expected),"invalid_contract","Both policies must use the independently frozen evaluation thresholds.");
    requireCondition([parsed.defaultAction,...parsed.rules.map(r=>r.action)].every(a=>a===ABSTAIN||t.actions.includes(a)),"invalid_contract","Policy references an action outside the reviewed universe.");
  }
  object(t.objective,["objectiveRef","revision","sourceRef","locator","rewardSpec"]);
  identifier(t.objective.objectiveRef,"Objective ref");identifier(t.objective.revision,"Objective revision");
  textValue(t.objective.sourceRef,"Objective source");textValue(t.objective.locator,"Objective locator");
  array(t.objective.rewardSpec,32,"Reward dimensions");
  requireCondition(t.objective.rewardSpec.length>0 && t.objective.rewardSpec.some(d=>d.guardrail),"invalid_contract","A reviewed objective requires at least one guardrail.");
  for(const d of t.objective.rewardSpec) {
    object(d,["measureRef","label","direction","weight","required","guardrail","unit","observationWindow","aggregation","baselineMethod","attributionMethod"],["target","minimum","maximum","tolerance"]);
    textValue(d.unit,"Declared reward unit");
    requireCondition(d.required===true && d.aggregation==="latest" && d.attributionMethod==="direct" &&
      ["explicit","none"].includes(d.baselineMethod),"invalid_contract","This profile requires explicit, direct, mandatory latest observations.");
    scalar(d.weight,Number.EPSILON,1000,"Reward weight");
  }
  evaluateReferenceReward({rewardSpec:t.objective.rewardSpec,observations:[],evidenceMode:"strict"});
  t.training=episodesData(t.training);
  requireCondition(t.training.every(e=>e.closedAt<=t.frozenAt),"invalid_timestamp","Training outcome closes after candidate freeze.");
  return t;
}
function pathValue(state: JsonObject,path: string) {
  let current:unknown=state;
  for(const key of path.split(".")) {
    if(!current || typeof current!=="object" || !Object.hasOwn(current,key)) return undefined;
    current=(current as Record<string,unknown>)[key];
  }
  return current;
}
function choose(policy:ReferencePolicySpecification,e:ShadowEpisode) {
  if(e.stateCoverage!=="complete" || policy.rules.some(r=>r.all.some(c=>{
    if(c.operator==="exists") return false;
    const value=pathValue(e.state,c.path);
    if(value===null||value===undefined)return true;
    if(["gt","gte","lt","lte"].includes(c.operator)) return typeof value!=="number"||!Number.isFinite(value)||typeof c.value!=="number";
    if(c.operator==="contains")return !Array.isArray(value);
    return false;
  }))) return null;
  return evaluateReferencePolicy(policy,e.state);
}
function summarize(t:ShadowTrainingInput,episodes:ShadowEpisode[]):ShadowSummary {
  const candidate=parseReferencePolicySpecification(t.candidate.specification),baseline=parseReferencePolicySpecification(t.baseline.specification);
  const rows:ShadowRow[]=[], replayEpisodes:ReferenceReplayEpisode[]=[];
  for(const e of episodes) {
    requireCondition(e.graphKey===t.graphKey,"scope_mismatch","Episode does not belong to the independently reviewed graph.");
    object(e.probabilities,t.actions);requireCondition(t.actions.includes(e.loggedAction) && e.allowedActions.every(a=>t.actions.includes(a)),"invalid_contract","Episode action outside reviewed universe.");
    for(const p of Object.values(e.probabilities)) scalar(p,0,1,"Behavior probability");
    requireCondition(Math.abs(Object.values(e.probabilities).reduce((a,b)=>a+b,0)-1)<=1e-10 && e.probabilities[e.loggedAction]>0,"invalid_contract","Behavior distribution must sum to one and support the logged action.");
    const c=choose(candidate,e),b=choose(baseline,e),issues:RowIssue[]=[];
    if(c===null || b===null) issues.push("state_unavailable");
    if(c===ABSTAIN||b===ABSTAIN) issues.push("abstained");
    if(c && c!==ABSTAIN&&!e.allowedActions.includes(c)) issues.push("candidate_action_prohibited");
    if(b && b!==ABSTAIN&&!e.allowedActions.includes(b)) issues.push("baseline_action_prohibited");
    if(c && b && c!==ABSTAIN && b!==ABSTAIN &&
      [c,b,e.loggedAction].some(a=>e.probabilities[a]<t.criteria.minimumPropensity)) issues.push("behavior_support_missing");
    const candidateMatched = c===e.loggedAction, baselineMatched=b===e.loggedAction;
    let reward:ReferenceRewardEvaluation|null=null;
    const dimensions=new Map(t.objective.rewardSpec.map(d=>[canonicalJson([d.measureRef,d.observationWindow]),d]));
    for(const o of e.observations){
      const d=dimensions.get(canonicalJson([o.measureRef,o.observationWindow]));
      requireCondition(d && d.unit===o.unit,"invalid_contract","Observation must match reviewed measure, window and explicit unit.");
    }
    const computedReward=evaluateReferenceReward({
      rewardSpec:t.objective.rewardSpec,evidenceMode:"strict",
      observations:e.observations.map(({sourceRef,locator,...o})=>({...o,sourceRefs:[sourceRef],provenance:{sourceRef,locator}})),
    });
    if(e.outcomeCoverage==="complete") reward=computedReward;
    if(reward===null || reward.lifecycleStatus==="incomplete") issues.push("outcome_unavailable");
    const violation=computedReward.dimensions.some(d=>d.guardrailViolated);
    if(candidateMatched && violation) issues.push("candidate_guardrail_violation");
    if(baselineMatched && violation) issues.push("baseline_guardrail_violation");
    if(issues.length===0 && reward?.evaluationReward!=null) replayEpisodes.push({
      episodeId:e.episodeId,state:e.state,loggedAction:e.loggedAction,scalarReward:reward.evaluationReward,
      learningMode:"contextual_bandit",behaviorProbability:e.probabilities[e.loggedAction],guardrailViolation:violation,
    });
    rows.push({episodeId:e.episodeId,groupId:e.groupId,behaviorVersionId:e.behaviorVersionId,evidenceHash:semanticHash(e),loggedAction:e.loggedAction,candidateAction:c,baselineAction:b,
      candidateMatched,baselineMatched,issues,reward,sources:[e.stateSource,e.behaviorSource,...e.observations.map(({sourceRef,locator})=>({sourceRef,locator}))]});
  }
  const n=episodes.length;
  const replay=replayEpisodes.length===n?evaluateReferenceReplay({candidateSpecification:t.candidate.specification,baselineSpecification:t.baseline.specification,episodes:replayEpisodes}):null;
  const failure=rows.some(r=>r.issues.some(i=>i.endsWith("prohibited")||i.endsWith("guardrail_violation")));
  const status=failure?"failed":replay?.status??"needs_review";
  const fraction=(f:(r:ShadowRow)=>boolean)=>rows.filter(f).length/n;
  return {sampleSize:n,stateCoverage:fraction(r=>!r.issues.includes("state_unavailable")),outcomeCoverage:fraction(r=>!r.issues.includes("outcome_unavailable")),
    candidateMatchCoverage:fraction(r=>r.candidateMatched),baselineMatchCoverage:fraction(r=>r.baselineMatched),
    candidateAbstentions:rows.filter(r=>r.candidateAction===null||r.candidateAction===ABSTAIN).length,
    baselineAbstentions:rows.filter(r=>r.baselineAction===null||r.baselineAction===ABSTAIN).length,
    rows,replay,status,notes:["Logged outcome belongs only to the observed action. Replay and its interval are directional, not causal proof.",
      ...(replay===null?["No IPS estimate: at least one episode lacks reviewed coverage, action support, reward, or a safe non-abstaining policy decision. No incomplete cases were silently dropped."]:[])]};
}
function freeze(t:ShadowTrainingInput):ShadowFreeze {
  const body={freezeVersion:SHADOW_FREEZE_VERSION,graphKey:t.graphKey,ontologyHash:t.ontologyHash,runtimeBuildHash:t.runtimeBuildHash,policyKey:t.policyKey,
    candidateVersionId:t.candidate.versionId,candidateHash:semanticHash(t.candidate),baselineVersionId:t.baseline.versionId,
    rollbackVersionId:t.baseline.versionId,rollbackHash:semanticHash(t.baseline),objectiveHash:semanticHash(t.objective),
    criteriaHash:semanticHash(t.criteria),actionsHash:semanticHash(t.actions),trainingHash:semanticHash(t.training),frozenAt:t.frozenAt,
    training:summarize(t,t.training),authorization:"not_authorized" as const};
  const result={...body,freezeHash:semanticHash(body)};reasoningData(result);return result;
}
/** Pre-evaluation freeze; caller retains its digest separately from the holdout. */
export function freezeShadowCandidate(input:ShadowTrainingInput):ShadowFreeze { return freeze(normalizeTraining(input)); }

/** Independently reproduce the frozen candidate, then evaluate a disjoint held-out set. */
export function createShadowReview(input:ShadowReviewInput):ShadowReview {
  input=reasoningData(input) as ShadowReviewInput;
  object(input,["trainingInput","expectedFreezeHash","holdout","expectedHoldoutHash","evaluatedAt"]);
  const t=normalizeTraining(input.trainingInput),f=freeze(t);
  digest(input.expectedFreezeHash,"Frozen candidate");digest(input.expectedHoldoutHash,"Holdout digest");
  requireCondition(input.expectedFreezeHash===f.freezeHash,"snapshot_mismatch","Candidate, training or rollback binding has changed.");
  const holdout=episodesData(input.holdout),holdoutHash=semanticHash(holdout);
  requireCondition(holdoutHash===input.expectedHoldoutHash,"snapshot_mismatch","Held-out evidence does not match the independently pinned digest.");
  const evaluatedAt=normalizeAt(input.evaluatedAt,"Review evaluation time");
  requireCondition(holdout.every(e=>e.stateObservedAt>t.frozenAt && e.closedAt<=evaluatedAt),"invalid_timestamp","Holdout state must follow freeze and outcomes must close before review.");
  const trainingIds=new Set(t.training.map(e=>e.episodeId)),groups=new Set(t.training.map(e=>e.groupId));
  const sources=new Set(t.training.flatMap(e=>[e.stateSource,e.behaviorSource,...e.observations].map(locatorKey)));
  requireCondition(holdout.every(e=>!trainingIds.has(e.episodeId)&&!groups.has(e.groupId)&&
    [e.stateSource,e.behaviorSource,...e.observations].every(v=>!sources.has(locatorKey(v)))),"duplicate_evidence","Training and holdout must be disjoint in episode, independence group and evidence locators.");
  const h=summarize(t,holdout);
  const trainingUnsafe=f.training.rows.some(r=>r.issues.some(i=>i.endsWith("prohibited")||i.endsWith("guardrail_violation")));
  const trainingIncomplete=f.training.replay===null;
  const status=trainingUnsafe||h.status==="failed"?"failed":trainingIncomplete||h.status!=="passed"?"needs_review":"eligible_for_review";
  const body={reportVersion:SHADOW_REVIEW_VERSION,method:"offline_logged_shadow_replay" as const,authorization:"not_authorized" as const,
    activation:"not_performed" as const,interpretation:"noncausal_replay_only" as const,freeze:f,evaluatedAt,holdoutHash,holdout:h,status} as Omit<ShadowReview,"reportHash">;
  const report={...body,reportHash:semanticHash(body)};reasoningData(report);return report;
}
function exact(a:unknown,b:unknown):boolean {
  if(a===b)return true;
  if(!a||!b||typeof a!=="object"||typeof b!=="object"||Array.isArray(a)!==Array.isArray(b))return false;
  const keys=Reflect.ownKeys(a);
  return keys.length===Reflect.ownKeys(b).length&&keys.every(k=>{const d=Object.getOwnPropertyDescriptor(b,k);return !!d&&"value"in d&&
    d.enumerable===Object.getOwnPropertyDescriptor(a,k)?.enumerable&&exact(Reflect.get(a,k),d.value);});
}
export function verifyShadowReview(input:ShadowReviewInput,candidate:unknown):boolean {
  try{reasoningData(candidate);return exact(createShadowReview(input),candidate);}catch{return false;}
}
