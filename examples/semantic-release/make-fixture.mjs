// Fictional governance records only. Never treat this generator as authority.
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeSuite } from "../harborlight-reasoning/fixtures.mjs";
import { reviewSemanticChange } from "../../scripts/semantic-ci.mjs";
import { computeSemanticReleaseBinding, semanticReleaseBytesSha256 as hashBytes,
  semanticReleaseDigest as hash } from "../../scripts/semantic-release.mjs";
const bytes = input => Buffer.from(JSON.stringify(input,null,2)+"\n");

export function makeFixture({unknown=false}={}) {
  const source=spawnSync(process.execPath,["examples/semantic-ci/make-manifest.mjs"],{encoding:"utf8"});
  if(source.status!==0)throw new Error(source.stderr);
  const manifest=JSON.parse(source.stdout);
  // Closed synthetic release fixture requires all known business answers. The
  // separate expected-abstention fixture must remain blocked at release time.
  if(!unknown)for(const side of [manifest.before,manifest.after]){
    const known=makeSuite(side.definition.ontologyResolutionHash).cases.find(item=>item.caseId==="test-wrong_skill");
    side.suite.cases[1]={...known,caseId:"wrong-skill"};
  }
  const manifestBytes=bytes(manifest);
  const reportBytes=bytes(reviewSemanticChange(manifestBytes,hashBytes(manifestBytes)));
  const artifactsBytes=bytes({
    version:"t2k.semantic-release-artifacts.v1",
    before:{query:"ASK { <https://example.org/dispatch/crew-a> a <https://example.org/dispatch/ElectricalCrew> }",
      shacl:"@prefix sh: <http://www.w3.org/ns/shacl#> . <urn:fixture:shape> a sh:NodeShape ; sh:targetNode <https://example.org/dispatch/crew-a> ; sh:class <https://example.org/dispatch/ElectricalCrew> ."},
    after:{query:"ASK { <https://example.org/dispatch/crew-a> a <https://example.org/dispatch/Crew> }",
      shacl:"@prefix sh: <http://www.w3.org/ns/shacl#> . <urn:fixture:shape> a sh:NodeShape ; sh:targetNode <https://example.org/dispatch/crew-a> ; sh:class <https://example.org/dispatch/Crew> ."},
  });
  const scope={workspaceKey:"synthetic-release",graphKey:"synthetic.harborlight",rdfGraphScope:""};
  const binding=computeSemanticReleaseBinding({manifestBytes,reportBytes,artifactsBytes,scope});
  const prior={revisionId:"rev-1",bindingSha256:hash(binding.before)};
  const candidate={revisionId:"rev-2",bindingSha256:hash(binding.after)};
  const policy={
    requiredCaseIds:unknown?["capacity","high-demand","missing"]:["capacity","high-demand","wrong-skill"],
    reviewerRole:"semantic-reviewer",releaseRole:"semantic-releaser",
    externalVerifierId:"fixture-verifier",externalVerifierBuildSha256:hash("synthetic fixture verifier identity"),
  };
  // Fictional external verifier results. Core does not execute SPARQL or SHACL.
  const externalChecks=["before","after"].flatMap(side=>["query","shacl"].map(kind=>({
    side,kind,status:"passed",revisionId:(side==="before"?prior:candidate).revisionId,
    bindingSha256:hash(binding[side]),artifactSha256:binding[side][kind+"Sha256"],
    verifierId:policy.externalVerifierId,verifierBuildSha256:policy.externalVerifierBuildSha256,
    evidenceSha256:hash({fixtureOnly:true,side,kind}),
  })));
  const proposal={proposalId:"fixture-proposal-2",scope,status:"pending",proposedByActorId:"fixture-author",
    prior,candidate,rollback:{...prior},bindingSha256:hash(binding),externalChecksSha256:hash(externalChecks),policySha256:hash(policy)};
  const actor=(actorId,role)=>({actorId,actorType:"human",scope:{...scope},roles:[role]});
  const state={
    version:"t2k.semantic-release-state.v1",scope,policy,activeRevision:{scope,...prior},proposal,
    approval:{dispositionId:"fixture-approved-2",proposalId:proposal.proposalId,proposalHash:hash(proposal),
      decision:"approved",reviewerActorId:"fixture-human-reviewer",reviewerRole:policy.reviewerRole,status:"current"},
    reviewer:actor("fixture-human-reviewer",policy.reviewerRole),
    releaseActor:actor("fixture-human-releaser",policy.releaseRole),externalChecks,
  };
  return {manifestBytes,reportBytes,artifactsBytes,state,binding};
}

if(process.argv[1]?.endsWith("/make-fixture.mjs")) {
  const directory=process.argv[2];
  if(!directory)throw new Error("Choose a fresh local destination for synthetic fixtures.");
  mkdirSync(directory);
  const fixture=makeFixture({unknown:process.argv[3]==="--unknown"});
  const stateBytes=bytes(fixture.state);
  for(const [name,content] of Object.entries({"manifest.json":fixture.manifestBytes,"report.json":fixture.reportBytes,
    "artifacts.json":fixture.artifactsBytes,"trusted-state.json":stateBytes,
    "trusted-state.sha256":hashBytes(stateBytes)+"\n"}))writeFileSync(join(directory,name),content,{flag:"wx",mode:0o600});
  console.log("Fictional fixture generated; the pin is not a real approval.");
}
