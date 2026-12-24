import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import Ajv from "ajv";
import { compileOntologyPackSet, semanticHash } from "../compiler.js";
import { compileGraphFunction, computeReasoningGraphHash } from "../reasoning.js";
import { createAnswerReceipt, verifyAnswerReceipt, computeOwlAnswerSnapshotHash, type GraphAnswerInput, type OwlAnswerInput } from "../answer.js";
import { ontology, makeFunction, makeGraph } from "../../../../examples/harborlight-reasoning/fixtures.mjs";
const validate = new Ajv().compile(JSON.parse(readFileSync(new URL("../../../../schemas/t2k-answer.v1.schema.json", import.meta.url), "utf8")));
const h = compileOntologyPackSet(ontology).resolutionHash;
const scope = (graphKey: string, expectedSnapshotHash: string) => ({ questionRef: "approved:q1", graphKey,
  asOf: "2026-09-05T12:00:00Z", expectedSnapshotHash, ontologyHash: h, runtimeBuildHash: "f".repeat(64) });
const graphInput = (variant = "standard", count = false): GraphAnswerInput => {
  const graph = makeGraph(h, variant);
  const definition = makeFunction(h);
  if (count) { definition.steps.push({ id: "count", op: "aggregate", from: "options", operation: "count" });
    definition.return = "count"; definition.output = { kind: "scalar", valueType: "number" }; }
  return { method: "graph_function", graph, arguments: { jobId: "job-1" },
    scope: scope(graph.graphKey, computeReasoningGraphHash(graph)), compiled: compileGraphFunction({ definition, ontology }) };
};
const named = (value: string) => ({ termType: "NamedNode", value });
const q = (s: string, p: string, o: string) => ({ subject: named(s), predicate: named(p), object: named(o) });
const quads = [q("urn:claim", "urn:submittedBy", "urn:practice"),
  q("urn:submits", "http://www.w3.org/2002/07/owl#inverseOf", "urn:submittedBy"),
  q("urn:otherClaim", "urn:submittedBy", "urn:otherPractice")];
const owlInput = (): OwlAnswerInput => ({ method: "owl_fact", quads,
  scope: scope("synthetic.dental", computeOwlAnswerSnapshotHash(quads)),
  fact: { s: "urn:practice", p: "urn:submits", o: "urn:claim" }, sourceRef: "synthetic://dental/v1" });
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));
function rehash(r: any) { const { receiptHash, ...body } = r; r.receiptHash = semanticHash(body); return r; }
describe("portable answer replay", () => {
 it("replays exact scoped dispatch claims, exclusions, and count", () => {
  const input = graphInput();
  const r = createAnswerReceipt(input);
  expect(r.result.status).toBe("complete");
  expect(r.result.value).toEqual([{ jobId: "job-1", routeId: "route-a", crewId: "crew-a", capacityHours: 4 }]);
  expect(r.authorization).toBe("not_authorized");
  expect(validate(copy(r)), JSON.stringify(validate.errors)).toBe(true);
  expect(verifyAnswerReceipt(input, copy(r))).toBe(true);
  expect(r.result.supportingClaimIds).not.toContain("crew-b.capacity_hours");
  const count = createAnswerReceipt(graphInput("standard", true));
  expect(count.result.value).toBe(1);
  expect(count.calculation).toEqual({ operation: "count", unit: "count" });
 });
 it.each(["missing_availability", "stale_availability", "partial_view", "conflicting_capacity"])("replays abstention for %s", variant => {
  const input = graphInput(variant); const r = createAnswerReceipt(input);
  expect(r.result.status).toBe("needs_review"); expect(r.result.value).toBeNull();
  expect(verifyAnswerReceipt(input, copy(r))).toBe(true);
 });
 it("rejects forged answers despite replacement hashes", () => {
  const input = graphInput(); const r = createAnswerReceipt(input);
  for (const change of [
    (v: any) => v.result.evidence.pop(), (v: any) => v.result.supportingClaimIds.pop(),
    (v: any) => v.result.exclusions.pop(), (v: any) => v.result.value[0].capacityHours = 99,
    (v: any) => v.scope.runtimeBuildHash = "0".repeat(64),
    (v: any) => v.authorization = "authorized", (v: any) => v.extra = "unsupported",
  ]) { const altered = copy(r); change(altered); expect(verifyAnswerReceipt(input, rehash(altered))).toBe(false); }
  expect(verifyAnswerReceipt(graphInput("more_capacity"), r)).toBe(false);
  expect(verifyAnswerReceipt({ ...input, arguments: { jobId: "different" } }, r)).toBe(false);
 });
 it("replays a dental inferred relation with exact premises and axioms", () => {
  const input = owlInput(); const r = createAnswerReceipt(input);
  expect(r.result.status).toBe("complete");
  expect(r.result.evidence.find(x => x.p === "urn:submits")).toMatchObject({ asserted: false, depth: 1 });
  expect(r.result.assertedStatements).toHaveLength(2);
  expect(r.result.evidence.some(x => x.s === "urn:otherClaim")).toBe(false);
  expect(validate(copy(r)), JSON.stringify(validate.errors)).toBe(true);
  expect(verifyAnswerReceipt(input, copy(r))).toBe(true);
  const tampered = copy(r); tampered.result.assertedStatements.pop();
  expect(verifyAnswerReceipt(input, rehash(tampered))).toBe(false);
  expect(verifyAnswerReceipt({ ...input, quads: quads.slice(0,1) }, r)).toBe(false);
 });
 it("does not assert a negative conclusion from missing facts", () => {
  const input = { ...owlInput(), fact: { s: "urn:practice", p: "urn:performed", o: "urn:claim" } };
  const r = createAnswerReceipt(input);
  expect(r.result).toMatchObject({ status: "needs_review", issue: "not_entailed_in_bounded_profile", evidence: [] });
  expect(verifyAnswerReceipt(input, copy(r))).toBe(true);
 });
 it("does not invoke candidate getters", () => {
  const input = owlInput(); const r = createAnswerReceipt(input);
  let accessed = false;
  Object.defineProperty(r, "receiptHash", { get() { accessed = true; return ""; } });
  expect(verifyAnswerReceipt(input, r)).toBe(false); expect(accessed).toBe(false);
 });
});
