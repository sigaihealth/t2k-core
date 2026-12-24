import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import Ajv from "ajv";
import { compileOntologyPackSet, semanticHash } from "../compiler.js";
import { computeOwlAnswerSnapshotHash, createAnswerReceipt, verifyAnswerReceipt } from "../answer.js";
import { compileGraphFunction, computeReasoningGraphHash } from "../reasoning.js";
import { createCompositeAnswerReceipt, verifyCompositeAnswerReceipt, type CompositeAnswerInput } from "../composite-answer.js";
import { ontology, makeFunction, makeGraph } from "../../../../examples/harborlight-reasoning/fixtures.mjs";

const schema = (name: string) => JSON.parse(readFileSync(new URL("../../../../schemas/" + name + ".schema.json", import.meta.url), "utf8"));
const legacy = schema("t2k-answer.v1"), composite = schema("t2k-composite-answer.v1");
const validate = new Ajv().compile(composite);
const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const named = (value: string) => ({ termType: "NamedNode", value });
const q = (s: string,p: string,o: string) => ({ subject:named(s),predicate:named(p),object:named(o) });
const observedAt = "2026-09-05T11:45:00Z", asOf = "2026-09-05T12:00:00Z";

function fixture(domain: "dispatch" | "energy", operation: "count" | "sum", variant = "standard"): CompositeAnswerInput {
  let o = ontology, graph: any, definition: any, id: string, property: string, unit: string;
  if (domain === "dispatch") {
    const h = compileOntologyPackSet(o).resolutionHash;
    graph = makeGraph(h, variant);
    definition = makeFunction(h);
    definition.steps.push({ id: "aggregate",op:"aggregate",from:"options",operation,...(operation === "sum" ? {field:"capacityHours"} : {}) });
    id = "job-1"; property = "harborlight.reasoning:crew.capacity_hours"; unit = "h";
  } else {
    const manifest = {
      manifestType:"t2k.ontology-pack", manifestVersion:"1.0", ontologyId:"energy.example", ontologyVersion:"1.0.0",
      label:"Energy example", description:"Synthetic building meter ledger.", packKind:"workflow",status:"accepted",
      scope:{domain:"synthetic_energy",description:"Meter readings."},
      objectTypes:[
        { id:"building", label:"Building", family:"Assets", nodeKind:"physical", purpose:"Synthetic building", identity:["building_id"], properties:[] },
        { id:"meter", label:"Meter", family:"Assets", nodeKind:"physical", purpose:"One approved interval reading", identity:["meter_id"], properties:[
          {id:"usage",valueType:"number",required:true,description:"Interval energy usage",authorityDomain:"metering",temporal:true},
        ]},
      ],
      structuralRelationships:[{from:"building",property:"has_meter",to:"meter",cardinality:"one_to_many"}],
      reasoningFunctions:[{id:"usage",input:"Building",output:"Usage amount",humanCheckpoint:"No action authority"}],
    };
    // Use the same well-typed node kind as the accepted example pack.
    manifest.objectTypes.forEach(x => x.nodeKind = "case");
    o = { manifests:[manifest], roots:[{ontologyId:manifest.ontologyId,version:manifest.ontologyVersion}],mode:"deployment" };
    const r=compileOntologyPackSet(o);
    expect(r.status,JSON.stringify(r.diagnostics)).toBe("valid");
    const h=r.resolutionHash;
    id="building-1"; property="energy.example:meter.usage";unit="kWh";
    const relation="energy.example:relation:building:has_meter:meter";
    graph={snapshotVersion:"t2k.reasoning-graph.v1",graphKey:"synthetic.site.energy",ontologyResolutionHash:h,asOf,coverage:"complete",
      entities:[{entityId:id,typeRef:"energy.example:building"},...["m1","m2"].map(entityId=>({entityId,typeRef:"energy.example:meter"}))],
      claims:[]};
    for(const [meter,usage] of [["m1",12],["m2",7]] as const) {
      for(const [claimId,subjectId,predicateRef,extra] of [
        [meter+".relation",id,relation,{objectId:meter}],[meter+".usage",meter,property,{value:usage}],
      ] as const) graph.claims.push({claimId,subjectId,predicateRef,...extra,revision:"1",status:"accepted",polarity:"positive",observedAt,
        evidence:[{sourceRef:"synthetic://energy/ledger",locator:claimId}]});
    }
    definition={artifactVersion:"t2k.graph-function.v1",functionRef:"energy.example:reasoning_function:usage",ontologyResolutionHash:h,
      inputs:{jobId:"string"},output:{kind:"scalar",valueType:"number"},maxAgeSeconds:3600,limits:{maxRows:20,maxWork:1000},
      steps:[{id:"building",op:"lookup",typeRef:"energy.example:building",as:"building",entityId:{argument:"jobId"}},
        {id:"meters",op:"traverse",from:"building",source:"building",relation,direction:"outgoing",as:"meter"},
        {id:"rows",op:"project",from:"meters",fields:{usage:{binding:"meter",property}}},
        {id:"aggregate",op:"aggregate",from:"rows",operation,...(operation === "sum" ? {field:"usage"} : {})}],
      return:"aggregate"};
  }
  definition.return="aggregate"; definition.output={kind:"scalar",valueType:"number"};
  const h=graph.ontologyResolutionHash, iri="urn:"+id, owner="urn:owner";
  const fact={s:owner,p:"urn:owns",o:iri};
  const quads=[q(iri,"urn:ownedBy",owner), q("urn:owns","http://www.w3.org/2002/07/owl#inverseOf","urn:ownedBy"), q("urn:unrelated","urn:ownedBy","urn:otherOwner")];
  const common={questionRef:"approved:scope-question",graphKey:graph.graphKey,asOf,ontologyHash:h,runtimeBuildHash:"f".repeat(64)};
  const properties = new Map<string,string>();
  if(domain==="dispatch") {
    for(const p of ["crew.capacity_hours","job.hours"]) properties.set("harborlight.reasoning:"+p,"h");
    for(const p of ["crew.start_minute","crew.end_minute","job.start_minute","job.end_minute"]) properties.set("harborlight.reasoning:"+p,"min");
  } else if(operation==="sum") properties.set(property,unit);
  const unitBindings=[...properties].map(([propertyRef,unit])=>({propertyRef,unit,observedAt,sourceRef:"synthetic://reviewed/dictionary",locator:propertyRef}));
  const unitEvidence=graph.claims.filter(c=>properties.has(c.predicateRef)).map(c=>({claimId:c.claimId,revision:c.revision,unit:properties.get(c.predicateRef)!,observedAt,...c.evidence[0]}));
  return {
    owl:{method:"owl_fact",scope:{...common,expectedSnapshotHash:computeOwlAnswerSnapshotHash(quads)},quads,fact,sourceRef:"synthetic://reviewed/rdf"},
    graph:{method:"graph_function",scope:{...common,expectedSnapshotHash:computeReasoningGraphHash(graph)},graph,compiled:compileGraphFunction({definition,ontology:o}),arguments:{jobId:id}},
    plan:{evaluationAt:asOf,maxAgeSeconds:1800,rdfCoverage:"complete",rdfObservedAt:observedAt,
      bridge:{term:"object",iri,argument:"jobId",entityId:id,observedAt,sourceRef:"synthetic://reviewed/crosswalk",locator:"row-1"},
      unitBindings,unitEvidence},
  };
}

describe("inference-gated typed aggregate receipts",()=>{
 it.each([["dispatch","count",1,"count"],["dispatch","sum",4,"h"],["energy","sum",19,"kWh"],["energy","count",2,"count"]] as const)(
  "replays %s %s without authorizing an action", (domain,operation,value,unit)=>{
   const input=fixture(domain,operation), r=createCompositeAnswerReceipt(input);
   expect(r.status).toBe("complete");
   expect(r.calculation).toEqual({operation,value,unit,basis:operation==="count"?"rows":"typed_property"});
   expect(r.authorization).toBe("not_authorized");
   expect(r.owl!.result.evidence.some(e=>!e.asserted)).toBe(true);
   expect(r.owl!.result.evidence.some(e=>e.s==="urn:unrelated")).toBe(false);
   expect(r.graph!.result.status).toBe("complete");
   if(domain==="energy") expect(r.sourceUnits).toHaveLength(operation==="count"?0:2);
   else expect(r.sourceUnits.some(u=>u.claimId==="crew-b.capacity_hours")).toBe(true);
   expect(validate(copy(r)),JSON.stringify(validate.errors)).toBe(true);
   expect(verifyCompositeAnswerReceipt(input,copy(r))).toBe(true);
   expect(verifyAnswerReceipt(input.owl,copy(r.owl))).toBe(true);
   expect(verifyAnswerReceipt(input.graph,copy(r.graph))).toBe(true);
  });
 it("preserves the independent v1 wire contract",()=>{
  for(const [key,value] of Object.entries(legacy.$defs)) expect(composite.$defs[key]).toEqual(value);
  const input=fixture("dispatch","count");
  expect(new Ajv().compile(legacy)(createAnswerReceipt(input.graph))).toBe(true);
 });
 it("does not calculate through missing entailment, stale RDF, stale bridge, partial coverage, or incomplete graph",()=>{
  const fresh=()=>fixture("dispatch","sum");
  for(const [alter,issue] of [
   [(i:any)=>{i.owl.fact.p="urn:notEntailed";},"owl_needs_review"],
   [(i:any)=>{i.plan.rdfObservedAt="2026-09-04T12:00:00Z";},"stale_evidence"],
   [(i:any)=>{i.plan.bridge.observedAt="2026-09-04T12:00:00Z";},"stale_evidence"],
   [(i:any)=>{i.plan.rdfCoverage="partial";},"incomplete_view"],
   [(i:any)=>{i.plan.evaluationAt="2026-09-05T13:00:00Z";},"stale_evidence"],
  ] as const) {
   const input=fresh();alter(input);const r=createCompositeAnswerReceipt(input);
   expect(r).toMatchObject({status:"needs_review",issue,graph:null,calculation:null});
   expect(validate(copy(r)),JSON.stringify(validate.errors)).toBe(true);
   expect(verifyCompositeAnswerReceipt(input,copy(r))).toBe(true);
  }
  expect(createCompositeAnswerReceipt(fixture("dispatch","sum","partial_view"))).toMatchObject({status:"needs_review",issue:"incomplete_view",graph:null});
  expect(createCompositeAnswerReceipt(fixture("dispatch","sum","missing_availability"))).toMatchObject({status:"needs_review",issue:"graph_needs_review",graph:null});
 });
 it("fails closed on mixed, missing, foreign, stale or revision-mismatched unit metadata",()=>{
  for(const [alter,issue] of [
   [(i:any)=>{i.plan.unitEvidence[0].unit="Wh";},"unit_mismatch"],
   [(i:any)=>{i.plan.unitEvidence.pop();},"unit_evidence_missing"],
   [(i:any)=>{i.plan.unitEvidence[0].locator="other-row";},"unit_evidence_missing"],
   [(i:any)=>{i.plan.unitEvidence[0].revision="2";},"unit_evidence_missing"],
   [(i:any)=>{i.plan.unitEvidence[0].observedAt="2026-09-04T12:00:00Z";},"stale_evidence"],
  ] as const) {
   const input=fixture("energy","sum");alter(input);
   expect(createCompositeAnswerReceipt(input)).toMatchObject({status:"needs_review",issue,graph:null,calculation:null});
  }
 });
 it("requires units on excluded numeric comparisons even when the answer is a count",()=>{
  const input=fixture("dispatch","count");
  input.plan.unitEvidence.find(u=>u.claimId==="crew-b.capacity_hours")!.unit="min";
  expect(createCompositeAnswerReceipt(input)).toMatchObject({status:"needs_review",issue:"unit_mismatch",graph:null,calculation:null});
  const changed=fixture("dispatch","sum");
  changed.plan.unitBindings.find(u=>u.propertyRef.endsWith("job.hours"))!.unit="min";
  expect(()=>createCompositeAnswerReceipt(changed)).toThrow(/same reviewed unit/);
 });
 it("pins the selected OWL proposition even when incomplete coverage withholds it",()=>{
  const input=fixture("dispatch","count");
  input.plan.rdfCoverage="partial";
  const r=createCompositeAnswerReceipt(input);
  expect(r.owl).toBeNull();
  expect(verifyCompositeAnswerReceipt({...input,owl:{...input.owl,fact:{...input.owl.fact,p:"urn:otherPredicate"}}},r)).toBe(false);
  expect(verifyCompositeAnswerReceipt({...input,owl:{...input.owl,sourceRef:"synthetic://wrong/source"}},r)).toBe(false);
 });
 it("withholds calculations when considered claims expire before evaluation",()=>{
  const input=fixture("energy","sum");
  const graph=copy(input.graph.graph) as any;
  graph.claims[0].validUntil="2026-09-05T12:01:00Z";
  input.graph.graph=graph;input.graph.scope.expectedSnapshotHash=computeReasoningGraphHash(graph);
  input.plan.evaluationAt="2026-09-05T12:05:00Z";
  expect(createCompositeAnswerReceipt(input)).toMatchObject({status:"needs_review",issue:"stale_evidence",calculation:null});
 });
 it("rejects cross-scope, cross-snapshot and unrelated graph lookup",()=>{
  const input=fixture("energy","sum");
  for(const alter of [
   (i:any)=>{i.owl.scope.graphKey="other.tenant";},(i:any)=>{i.owl.scope.runtimeBuildHash="0".repeat(64);},
   (i:any)=>{i.owl.scope.ontologyHash="0".repeat(64);},(i:any)=>{i.owl.scope.questionRef="other:question";},
   (i:any)=>{i.graph.scope.expectedSnapshotHash="0".repeat(64);},(i:any)=>{i.owl.scope.expectedSnapshotHash="0".repeat(64);},
   (i:any)=>{i.graph.arguments.jobId="building-2";},(i:any)=>{i.plan.bridge.iri="urn:other-building";},
   (i:any)=>{i.plan.unitBindings[0].propertyRef="energy.example:meter.other";},
  ]) {
   const changed={...input,owl:copy(input.owl),graph:{...input.graph,scope:copy(input.graph.scope),arguments:copy(input.graph.arguments)},plan:copy(input.plan)};
   alter(changed);
   expect(()=>createCompositeAnswerReceipt(changed)).toThrow();
  }
 });
 it("rejects tampering even when the attacker rehashes nested and outer receipts",()=>{
  const input=fixture("energy","sum"), r=createCompositeAnswerReceipt(input);
  for(const alter of [
   (v:any)=>{v.calculation.value=19000;v.calculation.unit="Wh";},
   (v:any)=>{v.bridge.entityId="other-building";},
   (v:any)=>{v.owl.result.evidence.pop();},
   (v:any)=>{v.graph.result.supportingClaimIds.pop();},
   (v:any)=>{v.sourceUnits.pop();},
   (v:any)=>{v.status="needs_review";},
   (v:any)=>{v.authorization="authorized";},
   (v:any)=>{v.extra="new";},
  ]) {
   const changed=copy(r);alter(changed);
   const {receiptHash: oldOwlHash,...owl}=changed.owl!;
   changed.owl!.receiptHash=semanticHash(owl);
   const {resultHash: oldGraphResultHash,...graphResult}=changed.graph!.result;
   changed.graph!.result.resultHash=semanticHash(graphResult);
   const {receiptHash: oldGraphHash,...graph}=changed.graph!;
   changed.graph!.receiptHash=semanticHash(graph);
   const {receiptHash: oldHash,...body}=changed;
   changed.receiptHash=semanticHash(body);
   expect(verifyCompositeAnswerReceipt(input,changed)).toBe(false);
  }
  let invoked=false;Object.defineProperty(r,"status",{get(){invoked=true;return "complete";}});
  expect(verifyCompositeAnswerReceipt(input,r)).toBe(false); expect(invoked).toBe(false);
 });
});
