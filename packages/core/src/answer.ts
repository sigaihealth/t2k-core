/** Experimental portable read-only answer receipts, verified by exact replay. */
import { canonicalJson, semanticHash } from "./compiler.js";
import { graphPlan } from "./reasoning-compiler.js";
import { object, reasoningData, requireCondition, textValue, identifier, timestamp } from "./reasoning-input.js";
import { executeGraphFunction, normalizeReasoningGraph } from "./reasoning-runtime.js";
import { deriveOwlLineage, type OwlLineageFact, type OwlTriple } from "./owl-lineage.js";
import type { OwlProofQuad } from "./owl-proofs.js";
import type { CompiledGraphFunction, GraphFunctionResult } from "./reasoning-types.js";

export const ANSWER_VERSION = "t2k.answer.v1" as const;
export interface AnswerScope {
  /** The host's reviewed question identifier, not an authenticated LLM selection. */
  questionRef: string;
  graphKey: string;
  asOf: string;
  expectedSnapshotHash: string;
  ontologyHash: string;
  /** Host-pinned deployment artifact SHA-256; this module does not attest the running binary. */
  runtimeBuildHash: string;
}
interface AnswerBase {
  answerVersion: typeof ANSWER_VERSION;
  scope: AnswerScope;
  authorization: "not_authorized";
  verification: "selected_evidence_replay";
  receiptHash: string;
}
export interface GraphAnswer extends AnswerBase {
  method: "graph_function";
  coverage: "complete" | "partial";
  /** Freshness is evaluated by the function at the pinned asOf, not at verification time. */
  maxAgeSeconds: number;
  calculation: { operation: "count" | "sum" | "min" | "max" | "mean"; unit: "count" | null } | null;
  result: GraphFunctionResult;
}
export interface OwlAnswer extends AnswerBase {
  method: "owl_fact";
  coverage: "unknown";
  result: {
    status: "complete" | "needs_review";
    fact: OwlTriple;
    /** Only the selected fact and recursively referenced premises. */
    evidence: OwlLineageFact[];
    /** Locators identify statements in the pinned source, not external document spans. */
    sourceRef: string;
    assertedStatements: OwlTriple[];
    issue: "not_entailed_in_bounded_profile" | null;
  };
}
export type AnswerReceipt = GraphAnswer | OwlAnswer;
export type GraphAnswerInput = {
  method: "graph_function"; scope: AnswerScope; compiled: CompiledGraphFunction; graph: unknown; arguments: unknown;
};
export type OwlAnswerInput = {
  method: "owl_fact"; scope: AnswerScope; quads: Iterable<OwlProofQuad>; fact: OwlTriple; sourceRef: string;
};
export type AnswerInput = GraphAnswerInput | OwlAnswerInput;

function scopeData(input: AnswerScope): AnswerScope {
  const scope = reasoningData(input);
  object(scope, ["questionRef", "graphKey", "asOf", "expectedSnapshotHash", "ontologyHash", "runtimeBuildHash"]);
  identifier(scope.questionRef, "Question reference");
  identifier(scope.graphKey, "Graph key");
  scope.asOf = new Date(timestamp(scope.asOf, "Answer asOf")).toISOString();
  for (const key of ["expectedSnapshotHash", "ontologyHash", "runtimeBuildHash"]) {
    requireCondition(typeof scope[key] === "string" && /^[a-f0-9]{64}$/.test(scope[key]),
      "invalid_contract", key + " requires a SHA-256 digest.");
  }
  return scope;
}

function seal<T extends Omit<AnswerReceipt, "receiptHash">>(body: T): T & { receiptHash: string } {
  const receipt = { ...body, receiptHash: semanticHash(body) };
  reasoningData(receipt); // Creation and verification share the same resource limits.
  return receipt;
}
const triple = ({ s, p, o }: OwlTriple): OwlTriple => ({ s, p, o });
const tripleKey = (fact: OwlTriple) => canonicalJson(triple(fact));

/** Hash the exact canonical asserted RDF graph (including axioms), not the inferred closure. */
export function computeOwlAnswerSnapshotHash(quads: Iterable<OwlProofQuad>) {
  return semanticHash(deriveOwlLineage(quads).graph);
}

export function createAnswerReceipt(input: GraphAnswerInput): GraphAnswer;
export function createAnswerReceipt(input: OwlAnswerInput): OwlAnswer;
export function createAnswerReceipt(input: AnswerInput): AnswerReceipt;
export function createAnswerReceipt(input: AnswerInput): AnswerReceipt {
  const scope = scopeData(input.scope);
  const base = {
    answerVersion: ANSWER_VERSION, scope, authorization: "not_authorized" as const,
    verification: "selected_evidence_replay" as const,
  };
  if (input.method === "graph_function") {
    // graphPlan authenticates compiled handles against this runtime.
    const definition = graphPlan(input.compiled).definition;
    const graph = normalizeReasoningGraph(input.graph);
    requireCondition(scope.ontologyHash === graph.ontologyResolutionHash,
      "ontology_mismatch", "Answer scope and graph ontology differ.");
    const result = executeGraphFunction({ compiled: input.compiled, graph, arguments: input.arguments,
      context: { graphKey: scope.graphKey, asOf: scope.asOf, expectedSnapshotHash: scope.expectedSnapshotHash } });
    const step = definition.steps.find(s => s.id === definition.return);
    const calculation = step?.op === "aggregate" ? { operation: step.operation,
      unit: step.operation === "count" ? "count" as const : null } : null;
    return seal({ ...base, method: "graph_function", coverage: graph.coverage,
      maxAgeSeconds: definition.maxAgeSeconds, calculation, result }) as GraphAnswer;
  }
  requireCondition(input.method === "owl_fact", "invalid_contract", "Unsupported answer method.");
  const fact = reasoningData(input.fact);
  object(fact, ["s", "p", "o"]);
  for (const field of ["s", "p", "o"]) textValue(fact[field], "Triple field");
  const sourceRef = reasoningData(input.sourceRef);
  textValue(sourceRef, "Source reference");
  const lineage = deriveOwlLineage(input.quads);
  requireCondition(semanticHash(lineage.graph) === scope.expectedSnapshotHash,
    "snapshot_mismatch", "Asserted RDF graph differs from the host-pinned snapshot.");
  const byKey = new Map(lineage.facts.map(f => [tripleKey(f), f]));
  const recorded = new Map<string, OwlLineageFact>();
  const asserted = new Map<string, OwlTriple>();
  const pending = [tripleKey(fact)];
  while (pending.length) {
    const key = pending.pop()!;
    if (recorded.has(key)) continue;
    const row = byKey.get(key);
    if (!row) continue;
    recorded.set(key, row);
    if (row.asserted) asserted.set(key, triple(row));
    for (const d of row.derivations) {
      for (const premise of d.premises) pending.push(tripleKey(premise));
      for (const axiom of d.schema) asserted.set(tripleKey(axiom), axiom);
    }
  }
  const sorted = <T>(map: Map<string, T>) => [...map.keys()].sort().map(k => map.get(k)!);
  const status = recorded.has(tripleKey(fact)) ? "complete" : "needs_review";
  return seal({ ...base, method: "owl_fact", coverage: "unknown", result: {
    status, fact, evidence: sorted(recorded), sourceRef, assertedStatements: sorted(asserted),
    issue: status === "complete" ? null : "not_entailed_in_bounded_profile",
  } }) as OwlAnswer;
}

/** Compare exact own JSON shape, never invoke candidate getters/toJSON, reject surplus fields. */
function exact(expected: unknown, candidate: unknown): boolean {
  if (expected === candidate) return true;
  if (!expected || !candidate || typeof expected !== "object" || typeof candidate !== "object" ||
      Array.isArray(expected) !== Array.isArray(candidate)) return false;
  const fields = Reflect.ownKeys(expected);
  if (fields.length !== Reflect.ownKeys(candidate).length) return false;
  return fields.every(key => {
    const p = Object.getOwnPropertyDescriptor(candidate, key);
    return !!p && "value" in p && p.enumerable === Object.getOwnPropertyDescriptor(expected, key)?.enumerable &&
      exact(Reflect.get(expected, key), p.value);
  });
}

/** Host must supply trusted inputs independently, never reconstructed solely from the candidate receipt. */
export function verifyAnswerReceipt(input: AnswerInput, candidate: unknown): boolean {
  try {
    reasoningData(candidate); // Bound candidate size and reject cycles/accessors before comparison.
    return exact(createAnswerReceipt(input), candidate);
  } catch { return false; }
}
