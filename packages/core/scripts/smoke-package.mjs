import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { verifyReasoningBuild } from "./reasoning-build.mjs";

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);
const workspaceRoot = path.resolve(packageRoot, "../..");
const smokeRoot = await mkdtemp(path.join(tmpdir(), "t2k-core-smoke-"));

const smokeProgram = String.raw`
import {
  T2kClient,
  canonicalSourceMappingHash,
  parseOntologyPackManifest,
  reconcileCanonicalRecords,
  evaluateReferenceReplayV2 as rootReplayV2,
} from "@t2kai/core";
import { compileOntologyPackSet } from "@t2kai/core/compiler";
import { compileOwlProofs, verifyOwlProofs } from "@t2kai/core/owl-proofs";
import { compareOwlLineage, deriveOwlLineage, verifyOwlLineage } from "@t2kai/core/owl-lineage";
import { ANSWER_VERSION, computeOwlAnswerSnapshotHash, createAnswerReceipt, verifyAnswerReceipt } from "@t2kai/core/answer";
import { COMPOSITE_ANSWER_VERSION, createCompositeAnswerReceipt, verifyCompositeAnswerReceipt } from "@t2kai/core/composite-answer";
import { SHADOW_REVIEW_VERSION, freezeShadowCandidate, createShadowReview, verifyShadowReview } from "@t2kai/core/shadow-review";
import { REFERENCE_REPLAY_V2_FORMAT, evaluateReferenceReplayV2, hashReferenceReplayV2Inputs, hashReferenceReplayV2ReviewedBaseline, verifyReferenceReplayV2Result } from "@t2kai/core/reference-replay-v2";
import { createRequire } from "node:module";
import {
  compileGraphFunction,
  executeGraphFunction,
  generateGraphFunction,
  graphGenerationOntologyContext,
  graphGenerationProgramSchema,
} from "@t2kai/core/reasoning";
import {
  PostgresReferenceLifecycle,
  computeReferenceReconciliationProposalHash,
} from "@t2kai/core/postgres";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import Ajv from "ajv";
import Ajv2020 from "ajv/dist/2020.js";

// Exercise the public subpath from the installed archive.
const ns = "https://example.org/order/";
const rdf = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const owl = "http://www.w3.org/2002/07/owl#";
const term = (value) => value.startsWith("_:")
  ? { termType: "BlankNode", value: value.slice(2) }
  : { termType: "NamedNode", value };
const quad = (s, p, o) => ({ subject: term(s), predicate: term(p), object: term(o) });
const facts = [
  quad(ns + "includesProduct", owl + "propertyChainAxiom", "_:1"),
  quad("_:1", rdf + "first", ns + "hasLine"),
  quad("_:1", rdf + "rest", "_:2"),
  quad("_:2", rdf + "first", ns + "product"),
  quad("_:2", rdf + "rest", rdf + "nil"),
  quad(ns + "hasLine", owl + "inverseOf", ns + "lineOf"),
  quad(ns + "L", ns + "lineOf", ns + "O"),
  quad(ns + "L", ns + "product", ns + "P"),
];
const proofProgram = compileOwlProofs(facts);
assert.ok(proofProgram.query.includes(ns + "includesProduct"));
const path = proofProgram.chains.find(c => c.rule === "propertyChainRF");
assert.ok(path);
const proof = { ...path, s: ns + "O", via: ns + "L", o: ns + "P" };
assert.equal(verifyOwlProofs(facts, [proof]), true);
assert.equal(verifyOwlProofs(facts.slice(1), [proof]), false);
assert.equal(verifyOwlProofs(facts.slice(0, -1), [proof]), false);

// A second rule consumes the chain conclusion. Losing a witness must
// also retract the downstream conclusion when there is no other support.
const lineageInput = [
  ...facts,
  quad(ns + "includesProduct", owl + "inverseOf", ns + "partOfOrder"),
];
const lineage = deriveOwlLineage(lineageInput);
const downstream = row => row.s === ns + "P" && row.p === ns + "partOfOrder" && row.o === ns + "O";
assert.ok(lineage.facts.some(row => downstream(row) && !row.asserted && row.depth === 3));
assert.equal(verifyOwlLineage(lineageInput, JSON.parse(JSON.stringify(lineage))), true);
const edited = lineageInput.filter(row => row.predicate.value !== ns + "product");
assert.equal(verifyOwlLineage(edited, lineage), false);
assert.ok(compareOwlLineage(lineage, deriveOwlLineage(edited)).lost.some(downstream));

// Additive receipt exports must work in the *packed* candidate. A selected
// OWL answer is replayed under the host-pinned build identity; migration must
// create a new receipt rather than silently rewriting its build binding.
assert.equal(ANSWER_VERSION, "t2k.answer.v1");
assert.equal(COMPOSITE_ANSWER_VERSION, "t2k.composite-answer.v1");
assert.equal(SHADOW_REVIEW_VERSION, "t2k.shadow-review.v1");
assert.equal(typeof createCompositeAnswerReceipt, "function");
assert.equal(typeof verifyCompositeAnswerReceipt, "function");
assert.equal(typeof freezeShadowCandidate, "function");
assert.equal(typeof createShadowReview, "function");
assert.equal(typeof verifyShadowReview, "function");
const resolvePackageFile = createRequire(import.meta.url);
const wireSchemas = new Map();
for (const name of ["t2k-answer.v1", "t2k-composite-answer.v1", "t2k-shadow-review.v1"]) {
  const schema = JSON.parse(await readFile(resolvePackageFile.resolve("@t2kai/core/schema/" + name + ".json"), "utf8"));
  wireSchemas.set(name, new Ajv().compile(schema));
}
const actualBuild = JSON.parse(await readFile(resolvePackageFile.resolve("@t2kai/core/package.json"), "utf8")).t2kReasoningBuild.buildHash;
const actualManifest = JSON.parse(await readFile(resolvePackageFile.resolve("@t2kai/core/package.json"), "utf8"));
assert.equal(rootReplayV2, evaluateReferenceReplayV2);
const gate = {minimumEpisodes:20,minimumImprovement:0,confidenceZ:1.96,minimumCoverage:.2};
const replayPolicy = action => ({referencePolicy:{rules:[],defaultAction:action,evaluation:gate}});
const replayInput = {baselineSpecification:replayPolicy("old"),candidateSpecification:replayPolicy("new"),
  episodes:Array.from({length:20},(_,i)=>({episodeId:"synthetic-"+i,state:{},loggedAction:i%2?"new":"old",
    scalarReward:i%2?1:-1,learningMode:"supervised_feedback",behaviorProbability:null,guardrailViolation:false}))};
const replayHashes=hashReferenceReplayV2Inputs(replayInput);
const reviewedBaseline={baselineSpecificationHash:replayHashes.baselineSpecificationHash,evaluation:gate,reviewArtifactHash:"a".repeat(64)};
const engineIdentity={packageName:"@t2kai/core",version:actualManifest.version,buildHash:actualBuild};
const replayEnvelope={format:REFERENCE_REPLAY_V2_FORMAT,mode:"strict",...replayInput,hashes:replayHashes,reviewedBaseline,
  reviewedBaselineHash:hashReferenceReplayV2ReviewedBaseline(reviewedBaseline),engineIdentity};
const v2Schema=JSON.parse(await readFile(resolvePackageFile.resolve("@t2kai/core/schema/t2k-reference-replay.v2.json"),"utf8"));
const validateV2=new Ajv2020({strict:false}).compile(v2Schema);
const v2Receipt=evaluateReferenceReplayV2(replayEnvelope);
assert.equal(validateV2(replayEnvelope),true);
assert.equal(validateV2(v2Receipt),true);
assert.equal(v2Receipt.authorization,"not_authorized");
assert.equal(verifyReferenceReplayV2Result(replayEnvelope,v2Receipt,{engineIdentity,contractHash:v2Receipt.contractHash,resultHash:v2Receipt.resultHash}),true);
assert.equal(verifyReferenceReplayV2Result(replayEnvelope,{...v2Receipt,authorization:"authorized"}),false);

const reviewedInput = { method: "owl_fact", quads: lineageInput, sourceRef: "synthetic://order",
  fact: { s: ns + "P", p: ns + "partOfOrder", o: ns + "O" },
  scope: { questionRef: "order-proof", graphKey: "synthetic.order", asOf: "2026-01-01T00:00:00Z",
    expectedSnapshotHash: computeOwlAnswerSnapshotHash(lineageInput), ontologyHash: "a".repeat(64), runtimeBuildHash: actualBuild } };
const receipt = createAnswerReceipt(reviewedInput);
assert.equal(receipt.result.status, "complete");
assert.equal(wireSchemas.get("t2k-answer.v1")(JSON.parse(JSON.stringify(receipt))), true);
assert.equal(verifyAnswerReceipt(reviewedInput, JSON.parse(JSON.stringify(receipt))), true);
const alternateScope = { ...reviewedInput, scope: { ...reviewedInput.scope, runtimeBuildHash: "0".repeat(64) } };
assert.equal(verifyAnswerReceipt(alternateScope, receipt), false);
assert.notEqual(createAnswerReceipt(alternateScope).receiptHash, receipt.receiptHash);


const manifest = {
  manifestType: "t2k.ontology-pack",
  manifestVersion: "1.0",
  ontologyVersion: "1.0.0",
  ontologyId: "smoke",
  label: "Smoke",
  description: "External package smoke test",
  packKind: "core",
  status: "accepted",
  scope: {
    domain: "test",
    description: "Test scope",
    jurisdictions: [],
    industries: [],
    businessStages: [],
    organizationSizes: [],
    exclusions: [],
  },
  extends: [],
  contextDimensions: [],
  objectTypes: [{
    id: "business",
    label: "Business",
    family: "Operating entity",
    nodeKind: "operating-entity",
    identity: ["name"],
    purpose: "Represents a business",
    properties: [{
      id: "name",
      valueType: "string",
      required: true,
      description: "Name",
      authorityDomain: "identity",
      temporal: false,
    }],
  }],
};

const parsed = parseOntologyPackManifest(manifest);
const reasoningOntology = {
  manifests: [{
    ...manifest,
    reasoningFunctions: [{ id: "names", input: "Business view", output: "Names", humanCheckpoint: "Review before use" }],
  }],
  roots: [{ ontologyId: "smoke", version: "1.0.0" }],
  mode: "deployment",
};
const reasoningResolution = compileOntologyPackSet(reasoningOntology);
const reasoningDefinition = {
  artifactVersion: "t2k.graph-function.v1",
  functionRef: "smoke:reasoning_function:names",
  ontologyResolutionHash: reasoningResolution.resolutionHash,
  inputs: {},
  output: { kind: "rows", fields: { name: "string" } },
  maxAgeSeconds: 3600,
  limits: { maxRows: 10, maxWork: 100 },
  steps: [
    { id: "businesses", op: "lookup", typeRef: "smoke:business", as: "business" },
    { id: "names", op: "project", from: "businesses", fields: { name: { binding: "business", property: "smoke:business.name" } } },
  ],
  return: "names",
};
const reasoningFunction = compileGraphFunction({ ontology: reasoningOntology, definition: reasoningDefinition });
const reasoningGraph = {
  snapshotVersion: "t2k.reasoning-graph.v1", graphKey: "synthetic.smoke",
  asOf: "2026-09-05T12:00:00Z", ontologyResolutionHash: reasoningResolution.resolutionHash,
  coverage: "complete", entities: [{ entityId: "business-1", typeRef: "smoke:business" }],
  claims: [{
    claimId: "business-name", revision: "1", subjectId: "business-1", predicateRef: "smoke:business.name",
    value: "Synthetic Business", status: "accepted", polarity: "positive", observedAt: "2026-09-05T12:00:00Z",
    evidence: [{ sourceRef: "synthetic://smoke", locator: "name" }],
  }],
};
const reasoningResult = executeGraphFunction({
  compiled: reasoningFunction,
  graph: reasoningGraph,
  arguments: {},
  context: { graphKey: "synthetic.smoke", asOf: "2026-09-05T12:00:00Z" },
});
if (reasoningResult.status !== "complete" || reasoningResult.value[0].name !== "Synthetic Business" ||
  reasoningResult.authorization !== "not_authorized" || reasoningResult.supportingClaimIds[0] !== "business-name") {
  throw new Error("Installed reasoning subpath did not execute the evidence-bound function.");
}
const { steps, return: returned, ...template } = reasoningDefinition;
const generationContract = {
  task: "Return the name of every business with supporting claim evidence.",
  ontology: reasoningOntology,
  template,
  maximumAttempts: 2,
  trainingCases: [{
    caseId: "development-business-name",
    graph: reasoningGraph,
    arguments: {},
    expected: {
      status: "complete",
      value: [{ name: "Synthetic Business" }],
      evidence: { supportingClaimIds: ["business-name"], consideredClaimIds: [], exclusions: [], rows: [] },
    },
    forbiddenRows: [],
  }],
};
const program = { steps, return: returned };
const faultyProgram = structuredClone(program);
faultyProgram.steps[1].fields.name = { literal: "Incorrect business" };
const checkpoints = [];
let providerCalls = 0;
const generation = await generateGraphFunction(generationContract, async (request) => {
  providerCalls++;
  // The next request must wait for the prior durable checkpoint to complete.
  assert.equal(checkpoints.length, request.attempt - 1);
  const programSchema = graphGenerationProgramSchema(request);
  const validateProgram = new Ajv({ strict: true }).compile(programSchema);
  assert.equal(validateProgram(program), true, JSON.stringify(validateProgram.errors));
  const wrongType = structuredClone(program);
  wrongType.steps[1].fields.name = { literal: 42 };
  assert.equal(validateProgram(wrongType), false);
  const context = graphGenerationOntologyContext(request);
  assert.equal(context.fullResolutionHash, reasoningResolution.resolutionHash);
  assert.ok(context.mapping.some((item) => item.definitionKey === template.functionRef));
  for (const mapping of context.mapping) {
    assert.equal(mapping.contentHash, reasoningResolution.definitions.find((item) => item.definitionKey === mapping.definitionKey)?.contentHash);
  }
  return request.attempt === 1 ? faultyProgram : program;
}, {
  onAttempt: async (attempt) => {
    await new Promise((resolve) => setImmediate(resolve));
    checkpoints.push(attempt.status);
  },
});
assert.equal(providerCalls, 2);
assert.deepEqual(checkpoints, ["training_failed", "ready"]);
assert.equal(generation.status, "ready_for_evaluation");
assert.equal(generation.authorization, "not_authorized");
assert.equal(generation.functionHash, reasoningFunction.functionHash);
const compiled = compileOntologyPackSet({
  manifests: [manifest],
  roots: [{ ontologyId: "smoke", version: "^1.0.0" }],
});
const schemaUrl = import.meta.resolve(
  "@t2kai/core/schema/t2k-ontology-pack.v1.json"
);
const schema = JSON.parse(await readFile(new URL(schemaUrl), "utf8"));
const client = new T2kClient({ baseUrl: "https://studio.t2k.ai/" });
if (typeof canonicalSourceMappingHash !== "function") {
  throw new Error("The public canonical source-mapping hash helper is missing.");
}
const reconciliationHash = computeReferenceReconciliationProposalHash({
  proposalKey: "smoke:proposal-1",
  objectType: "business",
  objectKey: "business-1",
  baseRevisionId: null,
  proposedContent: { name: "Synthetic Business" },
  evidence: { synthetic: true },
  executionReceiptIds: [],
  requiredReviewerRole: "records_steward",
  rationale: "Verify the packed reconciliation hash export.",
});

if (
  !parsed ||
  compiled.status !== "valid" ||
  compiled.packs.length !== 1 ||
  schema.title !== "T2K Ontology Pack Manifest" ||
  typeof PostgresReferenceLifecycle !== "function" ||
  !/^[0-9a-f]{64}$/.test(reconciliationHash) ||
  typeof reconcileCanonicalRecords !== "function" ||
  !client
) {
  throw new Error("Installed package did not satisfy the public contract.");
}
`;

try {
  const originalManifest = await readFile(path.join(packageRoot, "package.json"));
  const pack = () => JSON.parse(execFileSync(
      "npm",
      [
        "pack",
        "--workspace",
        "@t2kai/core",
        "--pack-destination",
        smokeRoot,
        "--silent",
        "--json",
      ],
      { cwd: workspaceRoot, encoding: "utf8" }
    ));
  const packResult = pack();
  const tarball = path.join(smokeRoot, packResult[0].filename);
  const firstTarball = await readFile(tarball);
  assert.deepEqual(await readFile(path.join(packageRoot, "package.json")), originalManifest,
    "Packing must restore the original source package manifest.");
  const repeatedPack = pack();
  assert.equal(repeatedPack[0].integrity, packResult[0].integrity, "Repeated packs must have identical integrity.");
  assert.deepEqual(await readFile(tarball), firstTarball, "Repeated packs must have identical bytes.");
  assert.deepEqual(await readFile(path.join(packageRoot, "package.json")), originalManifest,
    "Repeated packing must leave the source manifest unchanged.");
  assert.ok(!packResult[0].files.some((file) => file.path.startsWith("tmp/")), "The recovery journal must never ship.");

  await writeFile(
    path.join(smokeRoot, "package.json"),
    JSON.stringify({ name: "t2k-core-smoke", private: true, type: "module" })
  );
  execFileSync(
    "npm",
    ["install", tarball, "--ignore-scripts", "--no-audit", "--no-fund"],
    { cwd: smokeRoot, stdio: "inherit" }
  );
  execFileSync(process.execPath, ["--input-type=module", "--eval", smokeProgram], {
    cwd: smokeRoot,
    stdio: "inherit",
  });

  const installedManifestPath = path.join(smokeRoot, "node_modules/@t2kai/core/package.json");
  const installedManifestBytes = await readFile(installedManifestPath);
  const installedManifest = JSON.parse(installedManifestBytes.toString("utf8"));
  const build = verifyReasoningBuild(installedManifestPath);
  assert.equal(build.version, installedManifest.version);
  assert.ok(Object.hasOwn(installedManifest.t2kReasoningBuild.files, "dist/reasoning.js"));
  assert.ok(Object.hasOwn(installedManifest.t2kReasoningBuild.files, "dist/owl-proofs.js"));
  assert.ok(Object.hasOwn(installedManifest.t2kReasoningBuild.files, "dist/owl-lineage.js"));
  assert.ok(Object.hasOwn(installedManifest.t2kReasoningBuild.files, "dist/schema/t2k-ontology-pack.v1.schema.json"));
  for (const file of ["dist/answer.js", "dist/composite-answer.js", "dist/shadow-review.js", "dist/schema/t2k-answer.v1.schema.json", "dist/schema/t2k-composite-answer.v1.schema.json", "dist/schema/t2k-shadow-review.v1.schema.json"]) {
    assert.ok(Object.hasOwn(installedManifest.t2kReasoningBuild.files, file), "Candidate executable inventory must include " + file);
  }
  const executablePath = path.join(path.dirname(installedManifestPath), "dist/reasoning.js");
  const executableBytes = await readFile(executablePath);
  await writeFile(executablePath, Buffer.concat([executableBytes, Buffer.from("\n// tampered executable\n")]));
  assert.throws(() => verifyReasoningBuild(installedManifestPath), /does not match its build manifest/);
  await writeFile(executablePath, executableBytes);
  installedManifest.dependencies.pg = "tampered";
  await writeFile(installedManifestPath, JSON.stringify(installedManifest));
  assert.throws(() => verifyReasoningBuild(installedManifestPath), /does not match its build manifest/);
  await writeFile(installedManifestPath, installedManifestBytes);
  assert.deepEqual(verifyReasoningBuild(installedManifestPath), build);
  console.log(`Packed @t2kai/core@${installedManifest.version} smoke test passed; repeatable tarball and build ${build.buildHash} verified.`);
} finally {
  await rm(smokeRoot, { recursive: true, force: true });
}
