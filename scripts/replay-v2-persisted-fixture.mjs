/** Offline synthetic-only persisted corpus and private sidecar compatibility.
 * Explicit local fixture/artifact paths; no DB, network, publisher or policy
 * mutation. A synthetic review observation digest is not independent custody. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL, fileURLToPath } from "node:url";
import { withLoggedChanceRule } from "./logged-chance-rule.mjs";
import { reasoningBuildManifest, verifyReasoningBuild } from "../packages/core/scripts/reasoning-build.mjs";
import { semanticHash } from "../packages/core/dist/compiler.js";
import { evaluateReferenceReplay } from "../packages/core/dist/reference-policy.js";
import { evaluateReferenceReplayV2, hashReferenceReplayV2Inputs, hashReferenceReplayV2ReviewedBaseline, verifyReferenceReplayV2Result } from "../packages/core/dist/reference-replay-v2.js";

const [fixturePath,provenancePath,receiptModule,stablePublicRoot]=process.argv.slice(2);
assert(fixturePath&&provenancePath&&receiptModule&&stablePublicRoot,"Explicit synthetic fixture, provenance export, compiled Studio receipt module and verified stable package directory required.");
const read=async file=>JSON.parse(await fs.readFile(file,"utf8"));
const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
const fixtureBytes=await fs.readFile(fixturePath),provenanceBytes=await fs.readFile(provenancePath);
const fixture=JSON.parse(fixtureBytes),provenance=JSON.parse(provenanceBytes);
assert.equal(fixture.format,"t2k.synthetic-persisted-replay-fixture.v1");
assert.match(fixture.fixtureSourceCommit,/^[a-f0-9]{40}$/);
assert.deepEqual(Object.keys(provenance).sort(),["committed","waived"]);
const stable=verifyReasoningBuild(path.join(stablePublicRoot,"package.json"));
assert.deepEqual(stable,{version:"0.11.0",buildHash:"e06c9d1d787f20637b7096940b4636f819a273d6eba7fdc7d8541f3dbbed5a59"});
const stableReplay=(await import(pathToFileURL(path.join(stablePublicRoot,"dist/reference-policy.js")).href)).evaluateReferenceReplay;
const pkgPath=fileURLToPath(new URL("../packages/core/package.json",import.meta.url));
const pkg=await read(pkgPath);
const engineIdentity={packageName:pkg.name,version:pkg.version,buildHash:reasoningBuildManifest(pkgPath).buildHash};
const receipts=(await import(pathToFileURL(path.resolve(receiptModule)).href)).default;
const fields=["method","status","sampleSize","minimumEpisodes","minimumCoverage","statisticallyWeak","candidate","baseline","estimatedImprovement","improvementStandardError","improvementConfidenceLower","improvementConfidenceUpper","actionChanges","changedActionSupport","episodeResults"];
const envelope=(input,reviewArtifactHash,mode="strict")=>{
  const hashes=hashReferenceReplayV2Inputs(input);
  const reviewedBaseline=mode==="strict"?{baselineSpecificationHash:hashes.baselineSpecificationHash,evaluation:input.baselineSpecification.referencePolicy.evaluation,reviewArtifactHash}:null;
  return {format:"t2k.reference-replay.v2",mode,...input,hashes,reviewedBaseline,
    reviewedBaselineHash:reviewedBaseline?hashReferenceReplayV2ReviewedBaseline(reviewedBaseline):null,engineIdentity};
};
const anchor=r=>({engineIdentity,contractHash:r.contractHash,resultHash:r.resultHash});
const rows=[];
for(const c of fixture.cases){
  if(c.adapterStatus==="unknown_incomplete"){
    assert.equal(c.label,"waived-missing");assert(!c.input);
    rows.push({label:c.label,strict:"not_invoked",eligibleForReview:false});continue;
  }
  assert.equal(semanticHash(c.studioEvidence),c.evidenceHash);
  assert.deepEqual(c.input.episodes,c.studioEvidence.episodes);
  assert.deepEqual(c.input.baselineSpecification,c.studioEvidence.baselineSpecification);
  const published=stableReplay(c.input),exactStable=withLoggedChanceRule(published,c.input.episodes);
  assert.deepEqual(evaluateReferenceReplay(c.input),exactStable,"published stable v1 changed beyond the logged-chance rule");
  const strict=envelope(c.input,c.reviewArtifactHash);
  if(c.label==="legacy-four"){
    assert.equal(c.studioResult.status,"passed");
    assert.throws(()=>evaluateReferenceReplayV2(strict),e=>e.code==="baseline_below_floor");
    const diagnostic=envelope(c.input,c.reviewArtifactHash,"legacy_diagnostic"),r=evaluateReferenceReplayV2(diagnostic);
    assert.deepEqual(r.replay,exactStable);
    assert.equal(r.numericalVerdict,"needs_review");assert.equal(r.eligibleForReview,false);
    assert(verifyReferenceReplayV2Result(diagnostic,r,anchor(r)));
    rows.push({label:c.label,studio:"passed",strict:"baseline_below_floor",diagnostic:r.numericalVerdict,eligibleForReview:false});
    continue;
  }
  const r=evaluateReferenceReplayV2(strict);
  assert.deepEqual(r.replay,exactStable);
  const studioResult=withLoggedChanceRule(c.studioResult,c.input.episodes);
  for(const field of fields)assert.deepEqual(r.replay[field],studioResult[field],c.label+" projection: "+field);
  assert(verifyReferenceReplayV2Result(strict,r,anchor(r)));
  assert.equal(r.authorization,"not_authorized");
  assert.equal(r.eligibleForReview,c.label==="committed-strict"&&exactStable===published);
  assert.equal(verifyReferenceReplayV2Result(strict,r,{...anchor(r),engineIdentity:{...engineIdentity,version:"0.11.0-rc.2"}}),false);
  assert.equal(verifyReferenceReplayV2Result(strict,{...r,eligibleForReview:!r.eligibleForReview},anchor(r)),false);
  assert.throws(()=>evaluateReferenceReplayV2({...strict,episodes:[...strict.episodes].reverse()}),e=>e.code==="evidence_hash_mismatch");
  rows.push({label:c.label,studio:c.studioResult.status,strict:r.numericalVerdict,exactProjection:true,eligibleForReview:r.eligibleForReview,authorization:r.authorization,resultHash:r.resultHash});
}
assert.deepEqual(rows.map(r=>r.label),["unsupported-action","committed-strict","waived-violation","waived-missing","legacy-four"]);
const bindings=[];
for(const [label,c] of Object.entries(provenance)){
  const {input,sidecar,studioEvaluation,receipt}=c;
  assert(receipts.verifyReplayProvenanceReceipt(input,sidecar,studioEvaluation,receipt));
  const reviewDigest=sidecar.rows.find(row=>row.relation==="reasoning_policy_versions"&&row.id===sidecar.baselineVersionId).sha256;
  const x=envelope(input,reviewDigest),r=evaluateReferenceReplayV2(x);
  assert.deepEqual(r.hashes,receipt.numericHashes);
  assert(verifyReferenceReplayV2Result(x,r,anchor(r)));
  const binding=receipts.bindDiagnosticCoreReplay(input,sidecar,studioEvaluation,receipt,r);
  assert(receipts.verifyDiagnosticCoreReplayBinding(input,sidecar,studioEvaluation,receipt,r,binding));
  assert.equal(binding.eligibleForReview,false);assert.equal(binding.authorization,"not_authorized");
  const changed=structuredClone(sidecar);changed.selectedRows[0].assessmentId="different-synthetic-assessment";
  assert.equal(receipts.verifyDiagnosticCoreReplayBinding(input,changed,studioEvaluation,receipt,r,binding),false);
  assert.deepEqual(hashReferenceReplayV2Inputs(input),r.hashes); // numeric hashes alone don't bind DB assessment identity
  bindings.push({label,provenanceReceiptHash:receipt.receiptHash,coreResultHash:r.resultHash,bindingHash:binding.bindingHash,
    eligibleForReview:false,authorization:"not_authorized",verification:binding.verification});
}
console.log(JSON.stringify({
  format:"t2k.synthetic-persisted-reference-replay-v2-proposal.v1",authorization:"not_authorized",
  fixtureSourceCommit:fixture.fixtureSourceCommit,fixtureSha256:sha(fixtureBytes),provenanceSha256:sha(provenanceBytes),
  stablePublicIdentity:stable,candidateLocalBuildIdentity:engineIdentity,
  rows,bindings,
},null,2));
