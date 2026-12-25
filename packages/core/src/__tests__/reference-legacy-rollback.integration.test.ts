import {Pool} from "pg";
import {pathToFileURL} from "node:url";
import {describe,it,expect} from "vitest";
import {PostgresReferenceLifecycle} from "../reference-postgres.js";
import type {DecisionLearningContract,RewardDimensionSpec} from "../types.js";

// Isolated cross-version acceptance tests. Provide the reference-postgres.js
// entrypoint of the actual public v0.10.0 (source b9def57) or v0.11.0 and, for
// each, a NEW disposable database, distinct from the normal integration DB.
// No fabricated prior pass, audit event or deployment is inserted.
// Both runtimes passed changed actions without a logged chance; 0.10 also
// passed fewer than 20 episodes.
const runtimes=[
  {name:"0.10",weak:true,episodesPerAction:6,entry:process.env.T2K_LEGACY_CORE_ENTRYPOINT,databaseUrl:process.env.T2K_LEGACY_TEST_DATABASE_URL},
  {name:"0.11",weak:false,episodesPerAction:12,entry:process.env.T2K_PRIOR_CORE_ENTRYPOINT,databaseUrl:process.env.T2K_PRIOR_TEST_DATABASE_URL},
];
const proposer={actorType:"agent",actorId:"fixture:proposer"} as const;
const reviewer={actorType:"human",actorId:"fixture:reviewer"} as const;
const evaluator={actorType:"human",actorId:"fixture:evaluator"} as const;
const promoter={actorType:"human",actorId:"fixture:promoter"} as const;
const restorer={actorType:"human",actorId:"fixture:restorer"} as const;
const assessor={actorType:"system",actorId:"fixture:assessor"} as const;
const rewardSpec:RewardDimensionSpec[]=[{measureRef:"fixture.outcome",label:"Synthetic outcome",direction:"maximize",weight:1,required:true,guardrail:false,
  unit:"ratio",observationWindow:"1d",aggregation:"latest",baselineMethod:"explicit",attributionMethod:"human_review"}];
const evaluation={minimumEpisodes:4,minimumImprovement:0.05,minimumCoverage:0.2,confidenceZ:1.96};
const spec=(action:string)=>({referencePolicy:{rules:[],defaultAction:action,evaluation}});
const learningContract:DecisionLearningContract={mode:"supervised_feedback",stateSchema:{type:"object"},actionSchema:{type:"string",enum:["a","b"]},
  rewardSpec,observationSchedule:["1d"],terminalConditions:["observation_complete"],explorationPolicy:{enabled:false},safetyConstraints:["internal"],
  promotionCriteria:{minimumEpisodes:4,minimumCoverage:0.2,minimumImprovement:0.05}};
for(const {name,weak,episodesPerAction,entry,databaseUrl} of runtimes)(entry&&databaseUrl?describe:describe.skip)(`Actual public ${name} → protected candidate restorative rollback`,()=>{
  it("restores the exact previously deployed legacy candidate without permitting a new pass on the same evidence",async()=>{
    if(!entry||!databaseUrl)throw Error("Disposable cross-version fixture missing");
    const oldModule=await import(/* @vite-ignore */ pathToFileURL(entry).href) as {PostgresReferenceLifecycle:typeof PostgresReferenceLifecycle};
    const pool=new Pool({connectionString:databaseUrl});
    const old=new oldModule.PostgresReferenceLifecycle({pool});
    const next=new PostgresReferenceLifecycle({pool});
    try{
      // No destructive initialization: require an independently provisioned,
      // empty dedicated database and refuse an existing reference schema.
      expect((await pool.query("SELECT to_regclass('t2k_reference.reasoning_policies') AS present")).rows[0]?.present).toBeNull();
      await old.migrate();
      const policyKey="fixture.legacy-restoration";
      await old.createPolicy({policyKey,label:"Synthetic legacy restoration",decisionType:policyKey},proposer);
      const version=async(v:string,action:string,parentVersionId?:string)=>{
        const proposed=await old.createPolicyVersion(policyKey,{policyVersion:v,learningMode:"supervised_feedback",specification:spec(action),
          rewardSpec,parentVersionId,rationale:"Synthetic version."},proposer);
        await old.acceptPolicyVersion(policyKey,v,"Independent fixture acceptance.",reviewer);
        await old.deployPolicyVersion(policyKey,v,reviewer);
        return proposed;
      };
      const episode=async(key:string,action:string,observedValue:number,behaviorProbability?:number)=>{
        const context=await old.createDecisionContext({contextKey:"context:"+key,question:"Synthetic action",decisionType:policyKey,
          stateSnapshot:{fixture:true},objective:{},learningContract},proposer);
        const recommendation=await old.recommend(context.contextKey,{recommendationKey:"recommend:"+key,behaviorProbability},proposer);
        expect(recommendation.proposedAction).toBe(action);
        const authorization=await old.authorizeRecommendation(recommendation.id,{rationale:"Independent internal fixture",conditions:[{executionEffect:"internal"}]},reviewer);
        const row=await old.openEpisode({episodeKey:"episode:"+key,contextKey:context.contextKey,authorizedDecisionId:authorization.id,externalEffect:false},proposer);
        await old.recordObservation(row.id,{measureRef:rewardSpec[0]!.measureRef,observedValue,baselineValue:1,unit:"ratio",observationWindow:"1d",
          sourceRefs:["fixture://"+key],observedAt:"2026-01-01T00:00:00Z"},proposer);
        await old.assessReward(row.id,{assessmentKey:"assessment:"+key},assessor);
        await old.closeEpisode(row.id,"Synthetic complete internal observation.",reviewer);
        return row.id;
      };
      const a=await version("1.0.0","a");
      const training=[await episode("training","a",1.5)];
      const legacy:string[]=[],modern:string[]=[];
      for(let i=0;i<episodesPerAction;i++)legacy.push(await episode("legacy-a-"+i,"a",1.9));
      for(let i=0;i<12;i++)modern.push(await episode("modern-a-"+i,"a",0.1,0.5));
      const b=await version("1.1.0","b",a.id);
      for(let i=0;i<episodesPerAction;i++)legacy.push(await episode("legacy-b-"+i,"b",0.1));
      for(let i=0;i<12;i++)modern.push(await episode("modern-b-"+i,"b",1.9,0.5));
      await next.migrate();
      const attempted=await next.createCandidate({candidateKey:"weak-new",policyKey,sourcePolicyVersionId:b.id,proposedPolicyVersion:"1.1.1",
        proposedSpecification:spec("a"),trainingEpisodeIds:training,rationale:"Check modern weak floor."},proposer);
      const integrity=await next.verifyFrozenArtifacts();
      expect(integrity.valid).toBe(true);
      expect(integrity.fullyBound).toBe(false); // Older opening receipts do not attest externalEffect.
      expect(integrity.legacyUnboundEpisodeEffectIds).toHaveLength(training.length+legacy.length+modern.length);
      expect(integrity.legacyUnboundObservationIds.length>0).toBe(weak);
      const changed=(await pool.query("SELECT id,observed_value FROM t2k_reference.episode_observations WHERE decision_episode_id=$1",[legacy[0]])).rows[0]!;
      await pool.query("UPDATE t2k_reference.episode_observations SET observed_value='0.1'::jsonb WHERE id=$1",[changed.id]);
      try {
        await expect(next.evaluateCandidate(attempted.id,{evaluationKey:"tampered-legacy",holdoutEpisodeIds:legacy},evaluator)).rejects.toThrow(/no longer (reproduce|matches)/);
      } finally { await pool.query("UPDATE t2k_reference.episode_observations SET observed_value=$2::jsonb WHERE id=$1",[changed.id,JSON.stringify(changed.observed_value)]); }
      const attemptedReplay=await next.evaluateCandidate(attempted.id,{evaluationKey:"weak-new",holdoutEpisodeIds:legacy},evaluator);
      expect(attemptedReplay.metrics.statisticallyWeak).toBe(weak);
      expect(attemptedReplay.lifecycleStatus).toBe("needs_review");
      await expect(next.promoteCandidate(attempted.id,{reviewRationale:"Must not pass."},promoter)).rejects.toThrow(/passing evaluation/);
      // An old pass that was approved but never deployed gets no exception.
      const undeployed=await old.createCandidate({candidateKey:"old-undeployed",policyKey,sourcePolicyVersionId:b.id,proposedPolicyVersion:"1.1.2",
        proposedSpecification:spec("a"),trainingEpisodeIds:training,rationale:"Actual old runtime."},proposer);
      expect((await old.evaluateCandidate(undeployed.id,{evaluationKey:"old-undeployed",holdoutEpisodeIds:legacy},evaluator)).lifecycleStatus).toBe("passed");
      const staged=await old.promoteCandidate(undeployed.id,{reviewRationale:"Approved, not deployed.",deploy:false},promoter);
      await expect(next.deployPromotion(staged.promotion.id,reviewer)).rejects.toThrow(/verified against the current replay evaluator/);
      const oldCandidate=await old.createCandidate({candidateKey:"actual-old-candidate",policyKey,sourcePolicyVersionId:b.id,proposedPolicyVersion:"1.2.0",
        proposedSpecification:spec("a"),trainingEpisodeIds:training,rationale:"Actual old runtime."},proposer);
      const oldEvaluation=await old.evaluateCandidate(oldCandidate.id,{evaluationKey:"actual-old-replay",holdoutEpisodeIds:legacy},evaluator);
      expect(oldEvaluation.metrics.statisticallyWeak).toBe(weak);
      expect(oldEvaluation.lifecycleStatus).toBe("passed");
      expect(Object.hasOwn(oldEvaluation.metrics,"changedActionSupport")).toBe(!weak);
      const prior=await old.promoteCandidate(oldCandidate.id,{reviewRationale:"Actual historic approval."},promoter);
      const contender=await next.createCandidate({candidateKey:"new-supported",policyKey,sourcePolicyVersionId:prior.policyVersion.id,proposedPolicyVersion:"1.3.0",
        proposedSpecification:spec("b"),trainingEpisodeIds:training,rationale:"New supported challenger."},proposer);
      const currentEvaluation=await next.evaluateCandidate(contender.id,{evaluationKey:"new-supported",holdoutEpisodeIds:modern},evaluator);
      expect(currentEvaluation.lifecycleStatus).toBe("passed");
      expect(currentEvaluation.metrics.statisticallyWeak).toBe(false);
      const current=await next.promoteCandidate(contender.id,{reviewRationale:"Modern independent approval."},promoter);
      const active=async()=>(await next.getActivePolicy(policyKey))?.version.id;
      const rollback=()=>next.rollbackPromotion(current.promotion.id,"Restore previously approved exact policy; legacy evidence is directional.",restorer);
      await pool.query("UPDATE t2k_reference.policy_promotions SET previous_active_version_id=$2 WHERE id=$1",[current.promotion.id,b.id]);
      try{await expect(rollback()).rejects.toThrow(/exact previously deployed/);expect(await active()).toBe(current.policyVersion.id);}
      finally{await pool.query("UPDATE t2k_reference.policy_promotions SET previous_active_version_id=$2 WHERE id=$1",[current.promotion.id,prior.policyVersion.id]);}
      await pool.query("UPDATE t2k_reference.policy_evaluations SET metrics=metrics-'evidenceHash' WHERE id=$1",[oldEvaluation.id]);
      try{await expect(rollback()).rejects.toThrow(/bound replay evidence/);expect(await active()).toBe(current.policyVersion.id);}
      finally{await pool.query("UPDATE t2k_reference.policy_evaluations SET metrics=$2 WHERE id=$1",[oldEvaluation.id,JSON.stringify(oldEvaluation.metrics)]);}
      await expect(next.deployPolicyVersion(policyKey,prior.policyVersion.policyVersion,restorer)).rejects.toThrow(/governed rollback/);
      await rollback();
      expect(await active()).toBe(prior.policyVersion.id);
      const events=await pool.query("SELECT payload FROM t2k_reference.lifecycle_events WHERE event_type='policy_promotion_rolled_back' AND object_id=$1",[current.promotion.id]);
      expect(events.rows[0]?.payload.restorationEvidence).toBe("legacy_weak_restoration_only");
      expect((await pool.query("SELECT metrics FROM t2k_reference.policy_evaluations WHERE id=$1",[oldEvaluation.id])).rows[0]?.metrics).toEqual(oldEvaluation.metrics);
      expect((await next.verifyEventChain()).valid).toBe(true);
    }finally{await pool.end();}
  },20000);
});
