// Entirely synthetic dispatch decisions. No actual customer or production data.
const criteria = { minimumEpisodes:20,minimumImprovement:0.05,confidenceZ:1.96,minimumCoverage:0.4,minimumPropensity:0.05 };
const {minimumPropensity,...evaluation}=criteria;
const policy=(versionId,action)=>({versionId,specification:{referencePolicy:{
  rules:[{all:[{path:"pressure",operator:"gte",value:0.5}],action}],
  defaultAction:"abstain",evaluation:{...evaluation},
}}});
function sample(split,index,action,positive){
  const episodeId=split+"-"+index;
  const month=split==="training"?"08":"09";
  const source=(field)=>({sourceRef:"synthetic://dispatch/"+split,locator:episodeId+"/"+field});
  return {episodeId,graphKey:"synthetic.dispatch",behaviorVersionId:"randomized-logging-v1",groupId:episodeId+"-job",
    stateObservedAt:"2026-"+month+"-01T08:00:00Z",decisionAt:"2026-"+month+"-01T09:00:00Z",
    closedAt:"2026-"+month+"-02T09:00:00Z", state:{pressure:0.8},stateCoverage:"complete",stateSource:source("state"),
    behaviorSource:source("probability"),loggedAction:action,probabilities:{overtime:0.5,rebalance:0.5},
    allowedActions:["overtime","rebalance"],outcomeCoverage:"complete",observations:[
      {measureRef:"service.completed",observedValue:positive?2:0,baselineValue:1,unit:"count",observationWindow:"24h",observedAt:"2026-"+month+"-02T08:00:00Z",...source("completion")},
      {measureRef:"safety.hours",observedValue:8,baselineValue:null,unit:"h",observationWindow:"24h",observedAt:"2026-"+month+"-02T08:00:00Z",...source("hours")},
    ]};
}
export function makeShadowFixture(){
  const training=Array.from({length:4},(_,i)=>sample("training",i,i<2?"overtime":"rebalance",i>=2));
  const holdout=Array.from({length:20},(_,i)=>sample("holdout",i,i<10?"overtime":"rebalance",i>=10));
  const trainingInput={graphKey:"synthetic.dispatch",policyKey:"dispatch",ontologyHash:"a".repeat(64),runtimeBuildHash:"b".repeat(64),
    candidate:policy("dispatch-v2","rebalance"),baseline:policy("dispatch-v1","overtime"),
    objective:{objectiveRef:"completion-safety",revision:"v1",sourceRef:"synthetic://objective",locator:"v1",rewardSpec:[
      {measureRef:"service.completed",label:"Completed jobs",direction:"maximize",weight:1,required:true,guardrail:false,unit:"count",observationWindow:"24h",aggregation:"latest",baselineMethod:"explicit",attributionMethod:"direct"},
      {measureRef:"safety.hours",label:"Working hours",direction:"range",weight:0.1,required:true,guardrail:true,unit:"h",minimum:0,maximum:10,observationWindow:"24h",aggregation:"latest",baselineMethod:"none",attributionMethod:"direct"},
    ]},criteria:{...criteria},actions:["overtime","rebalance"],frozenAt:"2026-08-15T00:00:00Z",training};
  return {trainingInput,holdout,evaluatedAt:"2026-09-03T00:00:00Z"};
}
