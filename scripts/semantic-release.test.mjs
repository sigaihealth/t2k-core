import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { makeFixture } from "../examples/semantic-release/make-fixture.mjs";
import { checkSemanticRelease, computeSemanticReleaseBinding, semanticReleaseBytesSha256 as sha,
  semanticReleaseDigest as hash } from "./semantic-release.mjs";
import { reviewSemanticChange } from "./semantic-ci.mjs";

const bytes=value=>Buffer.from(JSON.stringify(value,null,2)+"\n");
const original=makeFixture();
const originalState=bytes(original.state);
const pin=sha(originalState);
function candidate({state=originalState, trustedPin=sha(state), manifest=original.manifestBytes,
  report=original.reportBytes, artifacts=original.artifactsBytes}={}) {
  return checkSemanticRelease({manifestBytes:manifest,reportBytes:report,artifactsBytes:artifacts,
    trustedStateBytes:state,expectedTrustedStateSha256:trustedPin});
}
function edit(mutator,{repinProposal=false}={}) {
  const s=JSON.parse(originalState);mutator(s);
  if(repinProposal) s.approval.proposalHash=hash(s.proposal);
  return bytes(s);
}
test("fixture passes a preflight but cannot authorize or activate",()=>{
  const result=candidate();
  assert.equal(result.status,"eligible_for_authorized_transaction");
  assert.equal(result.authorization,"not_authorized");
  assert.deepEqual(result.rollbackReference,result.expectedActiveRevision);
  assert.deepEqual(result.reviewedCaseIds,["capacity","high-demand","wrong-skill"]);
  assert.notEqual(result.candidateRevision.bindingSha256,result.expectedActiveRevision.bindingSha256);
  const {before,after}=original.binding;
  const artifact=JSON.parse(original.artifactsBytes);
  assert.equal(before.querySha256,sha(artifact.before.query));
  assert.equal(after.shaclSha256,sha(artifact.after.shacl));
  assert.equal(before.caseGraphSnapshots.length,3);
  assert.notEqual(before.rdfGraphSha256,after.rdfGraphSha256);
  const expectedCoreVersion=JSON.parse(readFileSync(new URL("../packages/core/package.json",import.meta.url),"utf8")).version;
  assert.equal(before.runtime.coreVersion,expectedCoreVersion);
  assert.equal(after.runtime.coreVersion,expectedCoreVersion);
  assert.match(before.runtime.coreBuildHash,/^[a-f0-9]{64}$/);
  assert.equal(before.runtime.releaseGateSha256,sha(readFileSync(new URL("./semantic-release.mjs",import.meta.url))));
  assert.equal(result.candidateRevision.bindingSha256,hash(after));
  assert.deepEqual(candidate(),result);
});
test("trusted state pin and immutable exact report digest",()=>{
  assert.throws(()=>candidate({state:edit(s=>s.releaseActor.actorId="other-human"),trustedPin:pin}),/independently pinned/);
  const report=JSON.parse(original.reportBytes);report.cases[0].after.value=[];
  assert.throws(()=>candidate({report:bytes(report)}),/deterministic replay/);
  assert.throws(()=>candidate({report:Buffer.from(JSON.stringify(JSON.parse(original.reportBytes)))}),/exact reviewed manifest\/report/);
});
test("active revision and exact rollback, including stale same-ID content",()=>{
  for(const mutator of [s=>s.activeRevision.revisionId="new-active",
    s=>s.activeRevision.bindingSha256="0".repeat(64),
    s=>s.activeRevision.scope.workspaceKey="different"])assert.throws(()=>candidate({state:edit(mutator)}),/Stale or cross-scope/);
  assert.throws(()=>candidate({state:edit(s=>{s.proposal.rollback.revisionId="not-prior";},{repinProposal:true})}),/exact prior immutable/);
  assert.throws(()=>candidate({state:edit(s=>{s.proposal.candidate.revisionId=s.proposal.prior.revisionId;},{repinProposal:true})}),/distinct immutable/);
});
test("role, current exact disposition, and separation of all three actors",()=>{
  for(const mutator of [
    s=>s.approval.decision="rejected",s=>s.approval.status="revoked",
    s=>s.approval.proposalId="other",s=>s.approval.proposalHash="f".repeat(64),
    s=>s.approval.reviewerRole="different",
  ]) assert.throws(()=>candidate({state:edit(mutator)}),/current approved disposition/);
  assert.throws(()=>candidate({state:edit(s=>s.policy.releaseRole="different")}),/policy revision/);
  assert.throws(()=>candidate({state:edit(s=>s.reviewer.actorType="agent")}),/human role/);
  assert.throws(()=>candidate({state:edit(s=>s.reviewer.roles=["guest"])}),/human role/);
  assert.throws(()=>candidate({state:edit(s=>s.releaseActor.scope.workspaceKey="other")}),/human role/);
  assert.throws(()=>candidate({state:edit(s=>s.reviewer.scope.graphKey="other.graph")}),/human role/);
  assert.throws(()=>candidate({state:edit(s=>{s.reviewer.actorId=s.proposal.proposedByActorId;s.approval.reviewerActorId=s.reviewer.actorId;})}),/different actors/);
  assert.throws(()=>candidate({state:edit(s=>s.releaseActor.actorId=s.reviewer.actorId)}),/different actors/);
  assert.throws(()=>candidate({state:edit(s=>s.releaseActor.actorId=s.proposal.proposedByActorId)}),/different actors/);
});
test("independent required-case inventory and explicit unknown block release",()=>{
  assert.throws(()=>candidate({state:edit(s=>{s.policy.requiredCaseIds.push("unreviewed-case");s.proposal.policySha256=hash(s.policy);})}),/inventory differs/);
  const u=makeFixture({unknown:true});
  assert.equal(JSON.parse(u.reportBytes).status,"passed"); // expected unknown passes semantic regression but cannot release.
  assert.throws(()=>candidate({state:bytes(u.state),manifest:u.manifestBytes,report:u.reportBytes,artifacts:u.artifactsBytes}),/Unknown, missing, or failed/);
});
test("exact query and SHACL artifacts and trusted verifier receipt binding",()=>{
  for(const key of ["query","shacl"]) {
    const a=JSON.parse(original.artifactsBytes);a.after[key]+=" ";
    assert.throws(()=>candidate({artifacts:bytes(a)}),/exact reviewed manifest\/report\/artifacts\/runtime/);
  }
  for(const mutation of [
    s=>s.externalChecks.pop(),s=>s.externalChecks[0].status="unknown",
    s=>s.externalChecks[1].revisionId="rev-other",s=>s.externalChecks[2].artifactSha256="0".repeat(64),
    s=>s.externalChecks[3].verifierId="imposter",s=>s.externalChecks[3].verifierBuildSha256="a".repeat(64),
    s=>s.externalChecks[3].bindingSha256="a".repeat(64),s=>s.externalChecks[1]=s.externalChecks[0],
  ]) assert.throws(()=>candidate({state:edit(s=>{mutation(s);s.proposal.externalChecksSha256=hash(s.externalChecks);},{repinProposal:true})}),/external check/i);
  assert.throws(()=>candidate({state:edit(s=>s.externalChecks[0].evidenceSha256="b".repeat(64))}),/exact external checks/);
});
test("runtime, graph, ontology/function revision bindings cannot be substituted",()=>{
  assert.throws(()=>candidate({state:edit(s=>{s.proposal.bindingSha256="e".repeat(64);},{repinProposal:true})}),/exact reviewed manifest\/report\/artifacts\/runtime/);
  for(const side of ["prior","candidate"])assert.throws(()=>candidate({state:edit(s=>{s.proposal[side].bindingSha256="c".repeat(64);},{repinProposal:true})}),/binding differs/);
  const manifest=JSON.parse(original.manifestBytes);
  for(const side of [manifest.before,manifest.after])for(const item of side.suite.cases)item.graph.graphKey="other.graph";
  const manifestBytes=bytes(manifest);
  const reportBytes=bytes(reviewSemanticChange(manifestBytes,sha(manifestBytes)));
  assert.throws(()=>computeSemanticReleaseBinding({manifestBytes,reportBytes,artifactsBytes:original.artifactsBytes,scope:original.state.scope}),/Cross-scope typed graph/);
  const cross=JSON.parse(original.manifestBytes);
  for(const side of [cross.before,cross.after])for(const quad of side.rdf)quad.graph={termType:"NamedNode",value:"https://example.org/other"};
  const crossBytes=bytes(cross);
  assert.throws(()=>computeSemanticReleaseBinding({manifestBytes:crossBytes,
    reportBytes:bytes(reviewSemanticChange(crossBytes,sha(crossBytes))),artifactsBytes:original.artifactsBytes,scope:original.state.scope}),/Cross-scope RDF/);
});
const tmp=mkdtempSync(join(tmpdir(),"semantic-release-test-"));after(()=>rmSync(tmp,{recursive:true,force:true}));
test("actual CLI exits nonzero on blocked fixture, no external activation",()=>{
  const paths=["manifest","report","artifacts","state"].map(name=>join(tmp,name+".json"));
  [original.manifestBytes,original.reportBytes,original.artifactsBytes,originalState].forEach((data,i)=>writeFileSync(paths[i],data));
  const invoke=p=>spawnSync(process.execPath,["scripts/semantic-release.mjs",...paths,"--trusted-state-sha256",p],{encoding:"utf8"});
  const positive=invoke(pin);assert.equal(positive.status,0,positive.stderr);
  assert.equal(JSON.parse(positive.stdout).authorization,"not_authorized");
  const negative=invoke("0".repeat(64));assert.equal(negative.status,1);
  assert.equal(JSON.parse(negative.stdout).status,"blocked");
});
