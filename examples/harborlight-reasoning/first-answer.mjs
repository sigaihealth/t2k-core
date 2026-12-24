// Offline, synthetic first-answer walkthrough. No model, database, or connector.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { compileOntologyPackSet, semanticHash } from "../../packages/core/dist/compiler.js";
import { compileGraphFunction, computeReasoningGraphHash } from "../../packages/core/dist/reasoning.js";
import { createAnswerReceipt, verifyAnswerReceipt } from "../../packages/core/dist/answer.js";
import { ontology, makeFunction, makeGraph } from "./fixtures.mjs";

const flags = process.argv.slice(2);
assert.ok(flags.length === 0 || (flags.length === 1 && flags[0] === "--json"), "Use no arguments or --json.");
const json = flags.length > 0;

// Compile one reviewed, typed query rather than interpreting a natural-language answer.
const question = "Which crews can take job-1 under its recorded requirements?";
const resolution = compileOntologyPackSet(ontology);
assert.equal(resolution.status, "valid", JSON.stringify(resolution.diagnostics));
const hash = resolution.resolutionHash;
const compiled = compileGraphFunction({ definition: makeFunction(hash), ontology });
const graph = makeGraph(hash);

// Demonstration build fingerprint over the local compiled JS modules.
// This is not a signed runtime attestation or authentication of a release.
const dist = new URL("../../packages/core/dist/", import.meta.url);
const build = createHash("sha256");
for (const name of readdirSync(dist).filter(name => name.endsWith(".js")).sort()) {
  const contents = readFileSync(new URL(name, dist));
  build.update(JSON.stringify([name, contents.length]));
  build.update(contents);
}
const runtimeBuildHash = build.digest("hex");

// These are trusted inputs from the fixture and reviewed query, not from the proof file.
const inputFor = snapshot => ({
  method: "graph_function",
  scope: {
    questionRef: "harborlight:crew-eligibility",
    graphKey: snapshot.graphKey,
    asOf: snapshot.asOf,
    expectedSnapshotHash: computeReasoningGraphHash(snapshot),
    ontologyHash: hash,
    runtimeBuildHash,
  },
  compiled,
  graph: snapshot,
  arguments: { jobId: "job-1" },
});
const input = inputFor(graph);
const receipt = createAnswerReceipt(input);
assert.equal(receipt.result.status, "complete");
assert.deepEqual(receipt.result.value, [{ jobId: "job-1", routeId: "route-a", crewId: "crew-a", capacityHours: 4 }]);
assert.equal(receipt.authorization, "not_authorized");

// Replay across a portable JSON boundary. Never rebuild trusted inputs from the candidate.
const portable = JSON.parse(JSON.stringify(receipt));
assert.equal(verifyAnswerReceipt(input, portable), true);
const evidence = receipt.result.evidence.filter(e => receipt.result.supportingClaimIds.includes(e.claimId));
assert.ok(evidence.some(e => e.claimId === "crew-a.capacity_hours" && e.evidence.length));
assert.ok(!receipt.result.supportingClaimIds.includes("crew-b.capacity_hours"));

// Negative control: a modified result is rejected even after its hashes are recomputed.
const tampered = structuredClone(portable);
tampered.result.value[0].capacityHours = 99;
const { resultHash: oldResultHash, ...resultBody } = tampered.result;
tampered.result.resultHash = semanticHash(resultBody);
const { receiptHash: oldReceiptHash, ...receiptBody } = tampered;
tampered.receiptHash = semanticHash(receiptBody);
assert.equal(verifyAnswerReceipt(input, tampered), false);

// Missing availability is a different snapshot. It needs review, never a fabricated answer.
const incomplete = inputFor(makeGraph(hash, "missing_availability"));
assert.equal(verifyAnswerReceipt(incomplete, portable), false);
const review = createAnswerReceipt(incomplete);
assert.equal(review.result.status, "needs_review");
assert.equal(review.result.value, null);
assert.equal(verifyAnswerReceipt(incomplete, JSON.parse(JSON.stringify(review))), true);

const checks = {
  exactReplay: true, tamperedEvenWithNewHashesRejected: true, wrongSnapshotRejected: true,
  missingAvailabilityNeedsReview: true, actionAuthorized: false,
};
if (json) {
  console.log(JSON.stringify({ question, checks, receipt: portable, review }, null, 2));
} else {
  console.log("T2K First Answer · synthetic fixture");
  console.log("Question:", question);
  const [option] = receipt.result.value;
  console.log(`Answer: ${option.crewId} via ${option.routeId}, ${option.capacityHours} available hours.`);
  console.log("As of:", receipt.scope.asOf, "· snapshot:", receipt.scope.expectedSnapshotHash);
  console.log("Supporting source locators:");
  for (const claim of evidence) {
    for (const source of claim.evidence) console.log(" -", claim.claimId, "→", source.sourceRef, source.locator);
  }
  console.log("Excluded alternatives:", [...new Set(receipt.result.exclusions.map(e => e.bindings.crew).filter(Boolean))].join(", "));
  console.log("Exact portable replay: PASS");
  console.log("Tampered answer (even after recalculating hashes): REJECTED");
  console.log("Wrong snapshot: REJECTED");
  console.log("Missing availability:", review.result.status, "(no answer)");
  console.log("Action authorization:", receipt.authorization);
  console.log("Replay verifies selected evidence and calculation, not source truth or evidence-selection completeness.");
}
