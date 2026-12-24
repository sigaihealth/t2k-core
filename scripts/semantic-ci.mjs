// Offline, read-only semantic change gate. A separate trusted reviewer owns the manifest digest.
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { canonicalJson } from "../packages/core/dist/compiler.js";
import { deriveOwlLineage, compareOwlLineage } from "../packages/core/dist/owl-lineage.js";
import {
  compileGraphFunction, computeGraphEvaluationSuiteHash, evaluateGraphFunction,
  executeGraphFunction, computeReasoningGraphHash,
} from "../packages/core/dist/reasoning.js";

const requireValue = (ok, message) => { if (!ok) throw new Error(message); };
function keys(value, required, name) {
  requireValue(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).sort().join("|") === [...required].sort().join("|"), "Invalid " + name + " fields");
}
const sorted = (items) => [...items].sort((a, b) => {
  const x = canonicalJson(a), y = canonicalJson(b);
  return x < y ? -1 : x > y ? 1 : 0;
});
const equal = (a, b) => canonicalJson(a) === canonicalJson(b);
const triple = ({ s, p, o }) => ({ s, p, o });
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const deltaKeys = ["assertedAdded", "assertedRemoved", "gained", "lost", "changed"];

function readSide(side, label) {
  keys(side, ["rdf", "ontology", "definition", "suite"], label);
  requireValue(Array.isArray(side.rdf) && side.rdf.length > 0, label + " RDF must be an explicit nonempty graph");
  const lineage = deriveOwlLineage(side.rdf);
  const compiled = compileGraphFunction({ definition: side.definition, ontology: side.ontology });
  // Require an all-cases gate, not a weaker caller-selected threshold.
  const { suite } = side;
  requireValue(Array.isArray(suite.cases) && suite.cases.length > 0 &&
    suite.thresholds?.minimumAccuracy === 1 &&
    suite.thresholds.minimumCases === suite.cases.length &&
    suite.thresholds.minimumImprovement === 0, label + " requires every reviewed case to pass");
  const evaluation = evaluateGraphFunction({ candidate: compiled, suite,
    expectedSuiteHash: computeGraphEvaluationSuiteHash(suite) });
  const runs = new Map(evaluation.candidate.runs.map(run => [run.caseId, run]));
  const cases = new Map();
  for (const item of suite.cases) {
    const result = executeGraphFunction({ compiled, graph: item.graph, arguments: item.arguments,
      context: { graphKey: item.graph.graphKey, asOf: item.graph.asOf,
        expectedSnapshotHash: computeReasoningGraphHash(item.graph) } });
    requireValue(result.authorization === "not_authorized", "Unexpected authorization");
    requireValue(runs.get(item.caseId)?.resultHash === result.resultHash, "Runtime replay mismatch");
    cases.set(item.caseId, {
      passed: runs.get(item.caseId).passed, status: result.status, value: result.value,
      expectedStatus: item.expected.status, expectedValue: item.expected.value,
      supportingClaimIds: sorted(result.supportingClaimIds),
      evidenceHash: sha256(canonicalJson({ evidence: result.evidence, derivations: result.derivations,
        exclusions: result.exclusions, issues: result.issues })),
      snapshotHash: result.binding.snapshotHash, resultHash: result.resultHash,
    });
  }
  return { lineage, compiled, evaluation, cases };
}

export function reviewSemanticChange(bytes, expectedManifestSha256) {
  requireValue(Buffer.isBuffer(bytes) && bytes.length <= 16 * 1024 * 1024, "Manifest exceeds 16 MiB or is not bytes");
  const manifestSha256 = sha256(bytes);
  requireValue(/^[a-f0-9]{64}$/.test(expectedManifestSha256 ?? "") &&
    manifestSha256 === expectedManifestSha256, "Manifest differs from the independently reviewed SHA-256 digest");
  const manifest = JSON.parse(bytes.toString("utf8"));
  keys(manifest, ["version", "reviewId", "before", "after", "expectedDelta"], "manifest");
  requireValue(manifest.version === "t2k.semantic-ci.v1" && typeof manifest.reviewId === "string" &&
    /^[a-zA-Z0-9._-]{1,128}$/.test(manifest.reviewId), "Invalid review identity or version");
  keys(manifest.expectedDelta, deltaKeys, "expectedDelta");
  for (const name of deltaKeys) {
    requireValue(Array.isArray(manifest.expectedDelta[name]), "Expected delta must list exact triples");
    const entries = manifest.expectedDelta[name];
    for (const row of entries) {
      keys(row, ["s", "p", "o"], name + " triple");
      requireValue([row.s, row.p, row.o].every(term => typeof term === "string"), "Invalid triple terms");
    }
    requireValue(new Set(entries.map(canonicalJson)).size === entries.length, "Duplicate expected delta");
  }
  const before = readSide(manifest.before, "before"), after = readSide(manifest.after, "after");
  // Disallow a cross-graph comparison even when similar local triples appear.
  requireValue(JSON.parse(before.lineage.graph[0])[0] === JSON.parse(after.lineage.graph[0])[0],
    "RDF graph scopes differ");
  requireValue(before.compiled.functionRef === after.compiled.functionRef &&
    equal(before.compiled.definition.inputs, after.compiled.definition.inputs) &&
    equal(before.compiled.definition.output, after.compiled.definition.output), "Function signature changed");
  requireValue(equal(sorted(before.cases.keys()), sorted(after.cases.keys())), "Reviewed case identifiers must match");
  for (const item of manifest.before.suite.cases) {
    const replacement = manifest.after.suite.cases.find(c => c.caseId === item.caseId);
    requireValue(equal(item.arguments, replacement.arguments) &&
      item.graph.graphKey === replacement.graph.graphKey, "Matched case arguments or graph scope changed");
  }
  const oldSet = new Set(before.lineage.graph), nextSet = new Set(after.lineage.graph);
  const graphTriple = (row) => { const [, s, p, o] = JSON.parse(row); return { s, p, o }; };
  const impact = compareOwlLineage(before.lineage, after.lineage);
  const delta = {
    assertedAdded: sorted([...nextSet].filter(row => !oldSet.has(row)).map(graphTriple)),
    assertedRemoved: sorted([...oldSet].filter(row => !nextSet.has(row)).map(graphTriple)),
    gained: sorted(impact.gained.map(triple)), lost: sorted(impact.lost.map(triple)),
    changed: sorted(impact.changed.map(triple)),
  };
  const unexpectedDelta = deltaKeys.filter(name => !equal(delta[name], sorted(manifest.expectedDelta[name])));
  const cases = sorted(before.cases.keys()).map(caseId => {
    const old = before.cases.get(caseId), candidate = after.cases.get(caseId);
    return { caseId, answerChanged: old.status !== candidate.status || !equal(old.value, candidate.value),
      evidenceChanged: old.evidenceHash !== candidate.evidenceHash, before: old, after: candidate };
  });
  return {
    version: "t2k.semantic-ci-report.v1", reviewId: manifest.reviewId, manifestSha256,
    status: unexpectedDelta.length === 0 && before.evaluation.status === "passed" &&
      after.evaluation.status === "passed" ? "passed" : "failed",
    authorization: "not_authorized", delta, unexpectedDelta,
    before: { ontologyResolutionHash: before.compiled.ontologyResolutionHash, functionHash: before.compiled.functionHash,
      evaluationHash: before.evaluation.evaluationHash, passed: before.evaluation.candidate.passedCases,
      total: before.evaluation.candidate.totalCases },
    after: { ontologyResolutionHash: after.compiled.ontologyResolutionHash, functionHash: after.compiled.functionHash,
      evaluationHash: after.evaluation.evaluationHash, passed: after.evaluation.candidate.passedCases,
      total: after.evaluation.candidate.totalCases },
    cases,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [, , file, flag, pin, ...extra] = process.argv;
    requireValue(file && flag === "--reviewed-sha256" && pin && extra.length === 0,
      "Usage: node scripts/semantic-ci.mjs manifest.json --reviewed-sha256 <reviewed digest>");
    const stat = statSync(file);
    requireValue(stat.isFile() && stat.size <= 16 * 1024 * 1024, "Manifest must be a bounded regular file");
    const result = reviewSemanticChange(readFileSync(file), pin);
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.status === "passed" ? 0 : 1;
  } catch (error) {
    console.log(JSON.stringify({ version: "t2k.semantic-ci-report.v1", status: "invalid",
      authorization: "not_authorized", reason: error instanceof Error ? error.message : String(error) }, null, 2));
    process.exitCode = 2;
  }
}
