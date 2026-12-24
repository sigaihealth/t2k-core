/** Experimental, bounded inference-gated typed aggregate receipts. No action capabilities. */
import { semanticHash } from "./compiler.js";
import { createAnswerReceipt, type AnswerScope, type GraphAnswer, type GraphAnswerInput, type OwlAnswer, type OwlAnswerInput } from "./answer.js";
import { graphPlan, operandType } from "./reasoning-compiler.js";
import { array, identifier, integer, object, reasoningData, requireCondition, textValue, timestamp } from "./reasoning-input.js";
import { computeReasoningGraphHash, normalizeReasoningGraph, validateGraphArguments, validateGraphTypes } from "./reasoning-runtime.js";

export const COMPOSITE_ANSWER_VERSION = "t2k.composite-answer.v1" as const;
interface Locator { sourceRef: string; locator: string }
interface ObservedLocator extends Locator { observedAt: string }

/** Host-reviewed mapping between one RDF term and the graph's lookup argument. */
export interface AnswerBridge extends ObservedLocator {
  term: "subject" | "object";
  iri: string;
  argument: string;
  entityId: string;
}
/** No conversions. Units for a typed property must be independently supplied by the host. */
export interface AnswerUnitBinding extends ObservedLocator {
  propertyRef: string;
  unit: string;
}
export interface AnswerUnitEvidence extends ObservedLocator {
  claimId: string;
  revision: string;
  unit: string;
}
export interface CompositeAnswerPlan {
  /** Independent host evaluation time, not caller wall-clock or model-provided time. */
  evaluationAt: string;
  maxAgeSeconds: number;
  /** Trusted adapter's assertion for the RDF view, not completeness established by OWL. */
  rdfCoverage: "complete" | "partial" | "unknown";
  rdfObservedAt: string;
  bridge: AnswerBridge;
  /** One reviewed unit per numeric property in a comparison or aggregate. */
  unitBindings: AnswerUnitBinding[];
  unitEvidence: AnswerUnitEvidence[];
}
export interface CompositeAnswerInput {
  owl: OwlAnswerInput;
  graph: GraphAnswerInput;
  plan: CompositeAnswerPlan;
}
type Issue = "incomplete_view" | "stale_evidence" | "owl_needs_review" | "graph_needs_review" | "unit_evidence_missing" | "unit_mismatch";
type Operation = "count" | "sum" | "min" | "max" | "mean";
export interface CompositeAnswerReceipt {
  answerVersion: typeof COMPOSITE_ANSWER_VERSION;
  method: "owl_gated_aggregate";
  verification: "selected_evidence_replay";
  authorization: "not_authorized";
  graphScope: AnswerScope;
  owlScope: AnswerScope;
  /** Hash binds independently supplied full reviewed plan, including unused unit records. */
  planHash: string;
  owlRequestHash: string;
  graphFunctionHash: string;
  graphArgumentsHash: string;
  evaluationAt: string;
  maxAgeSeconds: number;
  rdfObservedAt: string;
  coverage: { graph: "complete" | "partial"; rdf: CompositeAnswerPlan["rdfCoverage"] };
  bridge: AnswerBridge;
  unitBindings: AnswerUnitBinding[];
  sourceUnits: AnswerUnitEvidence[];
  status: "complete" | "needs_review";
  issue: Issue | null;
  owl: OwlAnswer | null;
  /** Present only if the calculation passed all independent replay/freshness/unit checks. */
  graph: GraphAnswer | null;
  calculation: { operation: Operation; value: number; unit: string; basis: "rows" | "typed_property" } | null;
  receiptHash: string;
}
const freshness = (at: string, asOf: number, evaluation: number, limit: number) => {
  const observed = timestamp(at, "ObservedAt");
  return observed <= asOf && evaluation - observed <= limit * 1000;
};
function normalizeAt(at: string, name: string) { return new Date(timestamp(at, name)).toISOString(); }
function locator(value: ObservedLocator) {
  textValue(value.sourceRef, "Source reference"); textValue(value.locator, "Source locator");
  value.observedAt = normalizeAt(value.observedAt, "ObservedAt");
}
function scope(value: AnswerScope): AnswerScope {
  const v = reasoningData(value);
  object(v, ["questionRef", "graphKey", "asOf", "expectedSnapshotHash", "ontologyHash", "runtimeBuildHash"]);
  identifier(v.questionRef, "Question reference"); identifier(v.graphKey, "Graph key");
  v.asOf = normalizeAt(v.asOf, "Answer asOf");
  for (const key of ["expectedSnapshotHash", "ontologyHash", "runtimeBuildHash"]) {
    requireCondition(typeof v[key] === "string" && /^[a-f0-9]{64}$/.test(v[key]), "invalid_contract", key + " requires SHA-256.");
  }
  return v;
}
function planData(value: CompositeAnswerPlan): CompositeAnswerPlan {
  const p = reasoningData(value) as CompositeAnswerPlan;
  object(p, ["evaluationAt", "maxAgeSeconds", "rdfCoverage", "rdfObservedAt", "bridge", "unitBindings", "unitEvidence"]);
  p.evaluationAt = normalizeAt(p.evaluationAt, "Evaluation time");
  p.rdfObservedAt = normalizeAt(p.rdfObservedAt, "RDF observed time");
  integer(p.maxAgeSeconds, 1, 315_360_000, "Answer freshness limit");
  requireCondition(["complete", "partial", "unknown"].includes(p.rdfCoverage), "invalid_contract", "Unsupported RDF coverage.");
  object(p.bridge, ["term", "iri", "argument", "entityId", "sourceRef", "locator", "observedAt"]);
  requireCondition(["subject", "object"].includes(p.bridge.term) && typeof p.bridge.iri === "string" && /^[a-z][a-z0-9+.-]*:[^\s<>]+$/i.test(p.bridge.iri),
    "invalid_contract", "Bridge requires a named RDF term.");
  identifier(p.bridge.argument, "Argument"); identifier(p.bridge.entityId, "Entity id"); locator(p.bridge);
  array(p.unitBindings, 64, "Reviewed units");
  const properties = new Set<string>();
  for (const binding of p.unitBindings) {
    object(binding, ["propertyRef", "unit", "sourceRef", "locator", "observedAt"]);
    identifier(binding.propertyRef, "Numeric property"); textValue(binding.unit, "Reviewed unit"); locator(binding);
    requireCondition(!properties.has(binding.propertyRef), "invalid_contract", "Duplicate reviewed property unit.");
    properties.add(binding.propertyRef);
  }
  p.unitBindings.sort((a, b) => a.propertyRef < b.propertyRef ? -1 : a.propertyRef > b.propertyRef ? 1 : 0);
  array(p.unitEvidence, 12_000, "Unit records");
  const seen = new Set<string>();
  for (const u of p.unitEvidence) {
    object(u, ["claimId", "revision", "unit", "sourceRef", "locator", "observedAt"]);
    identifier(u.claimId, "Claim id"); identifier(u.revision, "Claim revision"); textValue(u.unit, "Unit"); locator(u);
    requireCondition(!seen.has(u.claimId), "invalid_contract", "Duplicate unit record.");
    seen.add(u.claimId);
  }
  p.unitEvidence.sort((a, b) => a.claimId < b.claimId ? -1 : a.claimId > b.claimId ? 1 : 0);
  return p;
}

/**
 * Combine one positive RDF entailment and a rooted typed aggregate. Inputs must
 * be independently host-authorized; verification never obtains scope from the
 * receipt. This is not an identity resolution engine or an authentication gate.
 */
export function createCompositeAnswerReceipt(input: CompositeAnswerInput): CompositeAnswerReceipt {
  requireCondition(input.owl.method === "owl_fact" && input.graph.method === "graph_function",
    "invalid_contract", "Composite answer requires OWL and graph-function inputs.");
  const owlScope = scope(input.owl.scope), graphScope = scope(input.graph.scope);
  for (const f of ["questionRef", "graphKey", "asOf", "ontologyHash", "runtimeBuildHash"] as const) {
    requireCondition(owlScope[f] === graphScope[f], "scope_mismatch", "Independent inputs must address the same reviewed scope, question and asOf.");
  }
  const plan = planData(input.plan);
  const compiledPlan = graphPlan(input.graph.compiled);
  const definition = compiledPlan.definition;
  const graph = normalizeReasoningGraph(input.graph.graph);
  requireCondition(graph.graphKey === graphScope.graphKey && graph.asOf === graphScope.asOf &&
    graph.ontologyResolutionHash === graphScope.ontologyHash && input.graph.compiled.ontologyResolutionHash === graphScope.ontologyHash &&
    computeReasoningGraphHash(graph) === graphScope.expectedSnapshotHash,
    "snapshot_mismatch", "Graph does not match the host-pinned composite scope.");
  validateGraphTypes(graph, compiledPlan);
  const args = reasoningData(input.graph.arguments);
  requireCondition(args && typeof args === "object" && !Array.isArray(args), "invalid_contract", "Expected graph arguments.");
  validateGraphArguments(args, definition);
  const fact = reasoningData(input.owl.fact);
  const term = plan.bridge.term === "subject" ? fact.s : fact.o;
  const roots = definition.steps.filter(s => s.op === "lookup");
  requireCondition(term === plan.bridge.iri && args[plan.bridge.argument] === plan.bridge.entityId &&
    roots.length === 1 && roots[0].entityId && "argument" in roots[0].entityId &&
    roots[0].entityId.argument === plan.bridge.argument,
    "bridge_mismatch", "The selected RDF term and reviewed entity lookup must match the bridge.");
  const aggregate = definition.steps.find(s => s.id === definition.return);
  requireCondition(aggregate?.op === "aggregate", "invalid_contract", "Composite results require a scalar aggregate.");
  const operation = aggregate.operation;
  const units = new Map(plan.unitBindings.map(u => [u.propertyRef, u]));
  const requiredProperties = new Set<string>();
  function reviewedUnit(propertyRef: string) {
    const unit = units.get(propertyRef);
    requireCondition(unit, "unit_mismatch", "Missing unit binding for a numeric property.");
    requiredProperties.add(propertyRef);
    return unit.unit;
  }
  // Numeric filters determine membership and therefore both counts and sums.
  // This bounded profile supports only same-unit property comparisons, not
  // arbitrary numeric literals/arguments or conversions.
  for (const step of definition.steps) if (step.op === "filter") {
    const state = compiledPlan.stepTypes.get(step.from)!;
    for (const { left, right } of step.all) {
      const lt = operandType(left, definition.inputs, state, compiledPlan.definitions);
      const rt = operandType(right, definition.inputs, state, compiledPlan.definitions);
      if (lt === "number" || lt === "integer" || rt === "number" || rt === "integer") {
        requireCondition("property" in left && "property" in right,
          "unit_mismatch", "Numeric filters require two reviewed typed properties, not literals or arguments.");
        requireCondition(reviewedUnit(left.property) === reviewedUnit(right.property),
          "unit_mismatch", "Numeric comparison properties must have the same reviewed unit.");
      }
    }
  }
  let aggregateProperty: string | null = null, outputUnit = "count";
  if (operation !== "count") {
    const projection = definition.steps.find(s => s.id === aggregate.from);
    const operand = projection?.op === "project" ? projection.fields[aggregate.field!] : undefined;
    requireCondition(operand && "property" in operand, "unit_mismatch", "Numeric aggregates must project one typed property.");
    aggregateProperty = operand.property;
    outputUnit = reviewedUnit(aggregateProperty);
  }
  requireCondition(units.size === requiredProperties.size,
    "invalid_contract", "Reviewed unit bindings must match exactly the numeric properties used by the selected query.");
  // Replay the bounded OWL claim against the independently pinned asserted snapshot
  // even for review results. A stale/incomplete receipt must not accept a substituted RDF graph.
  const owl = createAnswerReceipt({ ...input.owl, scope: owlScope });
  const asOf = timestamp(graphScope.asOf, "Snapshot time"), evaluation = timestamp(plan.evaluationAt, "Evaluation time");
  requireCondition(evaluation >= asOf, "invalid_timestamp", "Evaluation cannot precede the snapshot.");
  const maxAgeSeconds = Math.min(plan.maxAgeSeconds, definition.maxAgeSeconds);
  const base: Omit<CompositeAnswerReceipt, "receiptHash" | "status" | "issue" | "owl" | "graph" | "sourceUnits" | "calculation"> = {
    answerVersion: COMPOSITE_ANSWER_VERSION, method: "owl_gated_aggregate", verification: "selected_evidence_replay",
    authorization: "not_authorized", graphScope, owlScope, planHash: semanticHash(plan),
    owlRequestHash: semanticHash({ fact: owl.result.fact, sourceRef: owl.result.sourceRef }),
    graphFunctionHash: input.graph.compiled.functionHash, graphArgumentsHash: semanticHash(args),
    evaluationAt: plan.evaluationAt, maxAgeSeconds, rdfObservedAt: plan.rdfObservedAt,
    coverage: { graph: graph.coverage, rdf: plan.rdfCoverage }, bridge: plan.bridge, unitBindings: plan.unitBindings,
  };
  function seal(result: Pick<CompositeAnswerReceipt, "status" | "issue" | "owl" | "graph" | "sourceUnits" | "calculation">) {
    const body = { ...base, ...result };
    const receipt = { ...body, receiptHash: semanticHash(body) };
    reasoningData(receipt);
    return receipt;
  }
  const review = (issue: Issue, acceptedOwl: OwlAnswer | null = null) => seal({
    status: "needs_review", issue, owl: acceptedOwl, graph: null, sourceUnits: [], calculation: null,
  });
  if (graph.coverage !== "complete" || plan.rdfCoverage !== "complete") return review("incomplete_view");
  if (evaluation - asOf > maxAgeSeconds * 1000 ||
      !freshness(plan.rdfObservedAt, asOf, evaluation, maxAgeSeconds) ||
      !freshness(plan.bridge.observedAt, asOf, evaluation, maxAgeSeconds) ||
      plan.unitBindings.some(u => !freshness(u.observedAt, asOf, evaluation, maxAgeSeconds))) return review("stale_evidence");
  if (owl.result.status !== "complete") return review("owl_needs_review", owl);
  const computed = createAnswerReceipt({ ...input.graph, scope: graphScope, graph, arguments: args });
  if (computed.result.status !== "complete" || typeof computed.result.value !== "number" ||
      !Number.isFinite(computed.result.value)) return review("graph_needs_review", owl);
  const claims = new Map(graph.claims.map(c => [c.claimId, c]));
  const supporting = computed.result.supportingClaimIds.map(id => claims.get(id)!);
  const considered = computed.result.evidence.map(e => claims.get(e.claimId)!);
  if (considered.some(c => !freshness(c.observedAt, asOf, evaluation, maxAgeSeconds) ||
      (c.validUntil && timestamp(c.validUntil, "Claim validity") <= evaluation))) return review("stale_evidence", owl);
  const selectedUnits: AnswerUnitEvidence[] = [];
  if (aggregateProperty && computed.result.trace.at(-1)!.inputRows > 0 &&
      !supporting.some(c => c.predicateRef === aggregateProperty)) return review("unit_evidence_missing", owl);
  const byId = new Map(plan.unitEvidence.map(u => [u.claimId, u]));
  // Check considered numeric claims, not just supporting rows: a wrong unit
  // in an excluded row can invalidate the selection and every aggregate.
  for (const claim of considered.filter(c => requiredProperties.has(c.predicateRef))) {
    const u = byId.get(claim.claimId);
    if (!u || u.revision !== claim.revision || !claim.evidence.some(e => e.sourceRef === u.sourceRef && e.locator === u.locator)) return review("unit_evidence_missing", owl);
    if (u.unit !== units.get(claim.predicateRef)!.unit) return review("unit_mismatch", owl);
    if (!freshness(u.observedAt, asOf, evaluation, maxAgeSeconds)) return review("stale_evidence", owl);
    selectedUnits.push(u);
  }
  return seal({ status: "complete", issue: null, owl, graph: computed, sourceUnits: selectedUnits,
    calculation: { operation, unit: outputUnit,
      basis: operation === "count" ? "rows" : "typed_property", value: computed.result.value } });
}

// Strict canonical equality of own JSON data; no extra properties or candidate accessors.
function exact(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Reflect.ownKeys(a);
  return keys.length === Reflect.ownKeys(b).length && keys.every(k => {
    const d = Object.getOwnPropertyDescriptor(b, k);
    return !!d && "value" in d && d.enumerable === Object.getOwnPropertyDescriptor(a, k)?.enumerable &&
      exact(Reflect.get(a, k), d.value);
  });
}
/** No claim of author authenticity, source truth, model selection, or real-world completeness. */
export function verifyCompositeAnswerReceipt(input: CompositeAnswerInput, candidate: unknown): boolean {
  try { reasoningData(candidate); return exact(createCompositeAnswerReceipt(input), candidate); }
  catch { return false; }
}
