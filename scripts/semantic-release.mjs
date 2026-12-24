// Offline preflight, never an activation or authorization service.
// A production host must supply persisted, independently authenticated state.
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { pathToFileURL, fileURLToPath } from "node:url";
import { canonicalJson } from "../packages/core/dist/compiler.js";
import { deriveOwlLineage } from "../packages/core/dist/owl-lineage.js";
import { computeGraphEvaluationSuiteHash, computeReasoningGraphHash } from "../packages/core/dist/reasoning.js";
import { reasoningBuildManifest } from "../packages/core/scripts/reasoning-build.mjs";
import { reviewSemanticChange } from "./semantic-ci.mjs";

const maxBytes = 16 * 1024 * 1024;
const sha = input => createHash("sha256").update(input).digest("hex");
const digest = input => sha(canonicalJson(input));
const eq = (a,b) => canonicalJson(a) === canonicalJson(b);
const sorted = input => [...input].sort();
const requireValue = (ok, message) => { if (!ok) throw new Error(message); };
const isHash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const isId = value => typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,160}$/.test(value);
function exact(value, fields, label) {
  requireValue(value && typeof value === "object" && !Array.isArray(value) &&
    eq(sorted(Object.keys(value)), sorted(fields)), "Invalid " + label + " fields.");
}
function parse(bytes, label) {
  requireValue(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= maxBytes, label + " must be bounded bytes.");
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}
function listIds(value,label) {
  requireValue(Array.isArray(value) && value.length > 0 && value.length <= 100 &&
    value.every(isId) && new Set(value).size === value.length, "Invalid " + label + ".");
  return sorted(value);
}
function checkScope(scope) {
  exact(scope,["workspaceKey","graphKey","rdfGraphScope"],"scope");
  requireValue(isId(scope.workspaceKey) && isId(scope.graphKey) && typeof scope.rdfGraphScope === "string" &&
    scope.rdfGraphScope.length <= 4096, "Invalid scope identity.");
}
function runtimeBinding() {
  const corePath=fileURLToPath(new URL("../packages/core/package.json",import.meta.url));
  const version=JSON.parse(readFileSync(corePath,"utf8")).version;
  return {
    coreVersion: version, coreBuildHash: reasoningBuildManifest(corePath).buildHash,
    nodeVersion: process.version,
    dependencyLockSha256: sha(readFileSync(new URL("../package-lock.json",import.meta.url))),
    semanticCiSha256: sha(readFileSync(new URL("./semantic-ci.mjs",import.meta.url))),
    releaseGateSha256: sha(readFileSync(new URL("./semantic-release.mjs",import.meta.url))),
  };
}
function revisionBinding(side, reportSide, artifacts, scope, runtime) {
  exact(artifacts,["query","shacl"],"revision artifacts");
  for (const key of ["query","shacl"]) requireValue(typeof artifacts[key] === "string" &&
    artifacts[key].trim().length > 0 && Buffer.byteLength(artifacts[key]) <= 512 * 1024, "Missing or oversized " + key + " artifact.");
  const rdf=deriveOwlLineage(side.rdf).graph;
  requireValue(rdf.length && rdf.every(row=>JSON.parse(row)[0] === scope.rdfGraphScope), "Cross-scope RDF input.");
  const allCases=[...side.suite.cases,...side.suite.trainingCases];
  requireValue(allCases.every(item=>item.graph.graphKey===scope.graphKey),"Cross-scope typed graph input.");
  return {
    scope,
    rdfGraphSha256:digest(rdf),
    caseGraphSnapshots:side.suite.cases.map(item=>({
      caseId:item.caseId, graphHash:computeReasoningGraphHash(item.graph),
    })).sort((a,b)=>a.caseId<b.caseId?-1:a.caseId>b.caseId?1:0),
    ontologyResolutionHash:reportSide.ontologyResolutionHash,
    ontologyInputSha256:digest(side.ontology),
    functionHash:reportSide.functionHash,
    functionDefinitionSha256:digest(side.definition),
    suiteHash:computeGraphEvaluationSuiteHash(side.suite),
    querySha256:sha(artifacts.query), shaclSha256:sha(artifacts.shacl),
    runtime,
  };
}

/** Compute a proposal's exact reviewed input and independently replay the report.
 * Does not create an approval. Query/SHACL execution needs independent host receipts. */
export function computeSemanticReleaseBinding({manifestBytes,reportBytes,artifactsBytes,scope}) {
  checkScope(scope);
  const manifest=parse(manifestBytes,"Manifest");
  const report=parse(reportBytes,"Report");
  const artifacts=parse(artifactsBytes,"Artifacts");
  exact(artifacts,["version","before","after"],"artifact bundle");
  requireValue(artifacts.version==="t2k.semantic-release-artifacts.v1","Unsupported artifact bundle.");
  const manifestHash=sha(manifestBytes);
  const replay=reviewSemanticChange(manifestBytes,manifestHash);
  requireValue(eq(report,replay),"Semantic report differs from deterministic replay.");
  requireValue(replay.status==="passed" && replay.authorization==="not_authorized","Semantic CI did not pass.");
  const runtime=runtimeBinding();
  const before=revisionBinding(manifest.before,replay.before,artifacts.before,scope,runtime);
  const after=revisionBinding(manifest.after,replay.after,artifacts.after,scope,runtime);
  return {
    scope, reviewId: replay.reviewId,
    manifestSha256:manifestHash, reportSha256:sha(reportBytes), artifactsSha256:sha(artifactsBytes),
    before,after,
    cases:replay.cases.map(item=>({caseId:item.caseId,
      beforeStatus:item.before.status, afterStatus:item.after.status,
      beforeExpected:item.before.expectedStatus, afterExpected:item.after.expectedStatus,
      beforePassed:item.before.passed, afterPassed:item.after.passed})),
  };
}

function checkRevision(revision,binding,label) {
  exact(revision,["revisionId","bindingSha256"],label);
  requireValue(isId(revision.revisionId) && isHash(revision.bindingSha256) &&
    revision.bindingSha256===digest(binding), label + " binding differs from the recomputed revision.");
}
function checkActor(actor,scope,role,label) {
  exact(actor,["actorId","actorType","scope","roles"],label);
  requireValue(isId(actor.actorId) && actor.actorType==="human" && eq(actor.scope,scope) &&
    Array.isArray(actor.roles) && actor.roles.includes(role) && actor.roles.every(isId),label + " lacks authenticated human role in scope.");
}

function checkExternalChecks(receipts,proposal,binding,policy) {
  requireValue(Array.isArray(receipts)&&receipts.length===4,"Exactly four query/SHACL external check receipts are required.");
  const seen=new Set();
  for(const receipt of receipts) {
    exact(receipt,["side","kind","status","revisionId","bindingSha256","artifactSha256","verifierId","verifierBuildSha256","evidenceSha256"],"external check receipt");
    requireValue(["before","after"].includes(receipt.side) && ["query","shacl"].includes(receipt.kind),"Unsupported external check.");
    const key=receipt.side+"/"+receipt.kind;
    requireValue(!seen.has(key),"Duplicate external check.");seen.add(key);
    const revision=receipt.side==="before"?proposal.prior:proposal.candidate;
    const artifact=binding[receipt.side][receipt.kind+"Sha256"];
    requireValue(receipt.status==="passed" && receipt.revisionId===revision.revisionId &&
      receipt.bindingSha256===revision.bindingSha256 && receipt.artifactSha256===artifact &&
      receipt.verifierId===policy.externalVerifierId &&
      receipt.verifierBuildSha256===policy.externalVerifierBuildSha256 && isHash(receipt.evidenceSha256),
      "External check receipt is absent, unknown, stale, or not bound to the trusted verifier/revision.");
  }
}

export function checkSemanticRelease({manifestBytes,reportBytes,artifactsBytes,trustedStateBytes,expectedTrustedStateSha256}) {
  requireValue(isHash(expectedTrustedStateSha256)&&Buffer.isBuffer(trustedStateBytes)&&
    trustedStateBytes.length<=maxBytes&&sha(trustedStateBytes)===expectedTrustedStateSha256,
    "Trusted governance snapshot digest differs from independently pinned state.");
  const state=parse(trustedStateBytes,"Trusted governance state");
  exact(state,["version","scope","policy","activeRevision","proposal","approval","reviewer","releaseActor","externalChecks"],"trusted state");
  requireValue(state.version==="t2k.semantic-release-state.v1","Unsupported state version.");
  const {scope,policy,activeRevision,proposal,approval,reviewer,releaseActor,externalChecks}=state;
  checkScope(scope);
  exact(policy,["requiredCaseIds","reviewerRole","releaseRole","externalVerifierId","externalVerifierBuildSha256"],"policy");
  const required=listIds(policy.requiredCaseIds,"required case inventory");
  requireValue([policy.reviewerRole,policy.releaseRole,policy.externalVerifierId].every(isId) &&
    isHash(policy.externalVerifierBuildSha256),"Invalid trusted policy.");
  exact(proposal,["proposalId","scope","status","proposedByActorId","prior","candidate","rollback","bindingSha256","externalChecksSha256","policySha256"],"proposal");
  requireValue(isId(proposal.proposalId)&&isId(proposal.proposedByActorId)&&proposal.status==="pending"&&eq(proposal.scope,scope),
    "Proposal is not pending in the trusted scope.");
  requireValue(proposal.policySha256===digest(policy),"Proposal policy revision is stale or differs from approval.");
  const binding=computeSemanticReleaseBinding({manifestBytes,reportBytes,artifactsBytes,scope});
  requireValue(proposal.bindingSha256===digest(binding),"Proposal does not bind the exact reviewed manifest/report/artifacts/runtime.");
  requireValue(eq(required,listIds(binding.cases.map(item=>item.caseId),"reported case inventory")),"Required case inventory differs from reviewed report.");
  requireValue(binding.cases.every(item=>item.beforePassed&&item.afterPassed&&
    item.beforeStatus==="complete"&&item.afterStatus==="complete"&&item.beforeExpected==="complete"&&item.afterExpected==="complete"),
    "Unknown, missing, or failed business case blocks release.");
  checkRevision(proposal.prior,binding.before,"Prior revision");
  checkRevision(proposal.candidate,binding.after,"Candidate revision");
  requireValue(proposal.prior.revisionId!==proposal.candidate.revisionId,"Candidate must have a distinct immutable revision.");
  requireValue(proposal.prior.bindingSha256!==proposal.candidate.bindingSha256,"Candidate does not change the bound revision.");
  exact(activeRevision,["scope","revisionId","bindingSha256"],"active revision");
  requireValue(eq(activeRevision.scope,scope)&&activeRevision.revisionId===proposal.prior.revisionId&&
    activeRevision.bindingSha256===proposal.prior.bindingSha256,"Stale or cross-scope active baseline.");
  exact(proposal.rollback,["revisionId","bindingSha256"],"rollback reference");
  requireValue(eq(proposal.rollback,proposal.prior),"Rollback reference must be the exact prior immutable revision.");
  checkExternalChecks(externalChecks,proposal,binding,policy);
  requireValue(proposal.externalChecksSha256===digest(externalChecks),"The proposal does not bind the exact external checks.");
  const proposalHash=digest(proposal);
  exact(approval,["dispositionId","proposalId","proposalHash","decision","reviewerActorId","reviewerRole","status"],"approval");
  requireValue(isId(approval.dispositionId)&&approval.proposalId===proposal.proposalId&&approval.proposalHash===proposalHash&&
    approval.decision==="approved"&&approval.status==="current"&&approval.reviewerActorId===reviewer.actorId&&
    approval.reviewerRole===policy.reviewerRole,"A current approved disposition of the exact persisted proposal is required.");
  checkActor(reviewer,scope,policy.reviewerRole,"Reviewer");
  checkActor(releaseActor,scope,policy.releaseRole,"Release actor");
  requireValue(new Set([proposal.proposedByActorId,reviewer.actorId,releaseActor.actorId]).size===3,
    "Proposer, approving reviewer and accepting human must be different actors.");
  return {
    version:"t2k.semantic-release-check.v1",status:"eligible_for_authorized_transaction",
    authorization:"not_authorized", scope, proposalId:proposal.proposalId, proposalHash,
    dispositionId:approval.dispositionId, trustedStateSha256:expectedTrustedStateSha256,
    bindingSha256:proposal.bindingSha256, externalChecksSha256:proposal.externalChecksSha256,
    expectedActiveRevision:proposal.prior, candidateRevision:proposal.candidate, rollbackReference:proposal.rollback,
    reviewedCaseIds:required, evidenceMode:"semantic-ci-replayed; external checks attested by trusted host state",
  };
}

export const semanticReleaseDigest=digest; // Canonical JSON identity, not a signature.
export const semanticReleaseBytesSha256=sha;

function readBounded(path) {
  const stat=statSync(path);requireValue(stat.isFile()&&stat.size<=maxBytes,"Expected a bounded regular input file.");
  return readFileSync(path);
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    const [,,manifest,report,artifacts,state,flag,pin,...extra]=process.argv;
    requireValue(manifest&&report&&artifacts&&state&&flag==="--trusted-state-sha256"&&pin&&!extra.length,
      "Usage: node scripts/semantic-release.mjs manifest.json report.json artifacts.json trusted-state.json --trusted-state-sha256 <independent pin>");
    console.log(JSON.stringify(checkSemanticRelease({manifestBytes:readBounded(manifest),reportBytes:readBounded(report),
      artifactsBytes:readBounded(artifacts),trustedStateBytes:readBounded(state),expectedTrustedStateSha256:pin}),null,2));
  } catch(error) {
    console.log(JSON.stringify({version:"t2k.semantic-release-check.v1",status:"blocked",authorization:"not_authorized",
      reason:error instanceof Error?error.message:String(error)},null,2));process.exitCode=1;
  }
}
