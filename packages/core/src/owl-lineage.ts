/**
 * Deterministic forward proofs for a bounded profile of RDFS and OWL.
 * Pass one asserted graph. Blank labels are preserved, so use the same
 * canonicalization before replaying a graph from another serialization.
 */
import type { OwlProofQuad } from "./owl-proofs.js";

export interface OwlTriple { s: string; p: string; o: string }
export type OwlRule = "subclass" | "subproperty" | "domain" | "range" | "inverse"
  | "symmetric" | "transitive" | "propertyChain";
export interface OwlDerivation {
  rule: OwlRule;
  depth: number;
  /** Direct facts in traversal order. Resolve each in the report for earlier steps. */
  premises: OwlTriple[];
  /** First the asserted axiom, then list links and inverse expressions in order. */
  schema: OwlTriple[];
}
export interface OwlLineageFact extends OwlTriple {
  asserted: boolean;
  /** Minimum number of inference rounds, zero for asserted statements. */
  depth: number;
  derivations: OwlDerivation[];
}
export interface OwlLineage {
  version: 1;
  /** Sorted, unique JSON [scope, subject, predicate, object] keys. */
  graph: string[];
  facts: OwlLineageFact[];
  /** Unsupported schema/operator evidence is retained as asserted data, not inferred. */
  profileWarnings?: string[];
}
export interface OwlLineageOptions {
  maxFacts?: number;
  maxDerivations?: number;
  maxDepth?: number;
  maxSteps?: number;
}
export interface OwlImpact {
  /** Previously derived conclusions absent from the new closure. */
  lost: OwlLineageFact[];
  /** Newly derived conclusions absent from the old closure. */
  gained: OwlLineageFact[];
  /** Still available, with changed status or direct or upstream support. */
  changed: OwlLineageFact[];
}

const rdf = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const rdfs = "http://www.w3.org/2000/01/rdf-schema#";
const owl = "http://www.w3.org/2002/07/owl#";
const xsd = "http://www.w3.org/2001/XMLSchema#";
const type = rdf + "type", inverse = owl + "inverseOf", nil = rdf + "nil";
const chain = owl + "propertyChainAxiom", first = rdf + "first", rest = rdf + "rest";
const limits = { maxFacts: 40_000, maxDerivations: 50_000, maxDepth: 64, maxSteps: 1_000_000 };

function requireValue(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error("OWL lineage: " + reason);
}

type Term = OwlProofQuad["object"];
function iri(t: Term) {
  const v = t.value;
  requireValue(t.termType === "NamedNode" && typeof v === "string" && v.length <= 4096
    && /^[a-z][a-z0-9+.-]*:/i.test(v) && !/[\u0000-\u0020\u007f-\u009f<>"{}|^\\`\ud800-\udfff]/u.test(v),
  "invalid or oversized IRI");
  return v;
}
function resource(t: Term) {
  if (t.termType !== "BlankNode") return iri(t);
  requireValue(typeof t.value === "string" && t.value.length > 0 && t.value.length <= 4096
    && !/[\s\u0000-\u001f\ud800-\udfff]/u.test(t.value), "invalid blank node");
  return "_:" + t.value;
}
function value(t: Term & { language?: string; datatype?: Term; direction?: string }) {
  if (t.termType !== "Literal") return resource(t);
  const lang = t.language === undefined ? "" : t.language;
  requireValue(typeof lang === "string" && lang.length <= 255 &&
    (!lang || /^[a-z]+(?:-[a-z0-9]+)*$/i.test(lang)) && !t.direction &&
    typeof t.value === "string" && t.value.length <= 65_536 && !/[\ud800-\udfff]/u.test(t.value),
  "invalid or oversized RDF 1.1 literal");
  const datatype = t.datatype === undefined ? (lang ? rdf + "langString" : xsd + "string") : iri(t.datatype);
  requireValue(Boolean(lang) === (datatype === rdf + "langString"), "inconsistent language literal");
  return JSON.stringify(t.value) + (lang ? "@" + lang : datatype === xsd + "string" ? "" : "^^<" + datatype + ">");
}

/** Stable references for UI matching. Treat the strings as data, never as markup or query text. */
export function owlTriple(quad: OwlProofQuad): OwlTriple {
  return { s: resource(quad.subject), p: iri(quad.predicate), o: value(quad.object) };
}
function key({ s, p, o }: OwlTriple) { return JSON.stringify([s, p, o]); }
function named(v: string) { return !v.startsWith("_:") && !v.startsWith('"'); }
function builtin(v: string) { return [rdf, rdfs, owl, xsd].some(ns => v.startsWith(ns)); }
function append<T>(map: Map<string, T[]>, k: string, item: T) {
  const items = map.get(k);
  if (items) items.push(item);
  else map.set(k, [item]);
}
function sorted<T>(map: Map<string, T>) {
  return [...map.keys()].sort().map(k => map.get(k)!);
}

interface Entry {
  id: number;
  t: OwlTriple;
  fact: OwlLineageFact;
  deps: Set<Entry>;
  /** Entries that this one supports directly. */
  users: Set<Entry>;
  /** Higher than the rank of every entry in deps. */
  rank: number;
  proofs: Set<string>;
}
type Index = Map<string, Map<string, Entry[]>>;
function index(map: Index, e: Entry, reverse = false) {
  if (!map.has(e.t.p)) map.set(e.t.p, new Map());
  append(map.get(e.t.p)!, reverse ? e.t.o : e.t.s, e);
}
type Step = { predicate: string; reverse: boolean };
type PathRule = { rule: "transitive" | "propertyChain"; schema: Entry[]; steps: Step[] };
type Direct = { rule: Exclude<OwlRule, "transitive" | "propertyChain">; axiom: Entry; target: string };

function program(rows: Entry[], forward: Index) {
  const unary = new Map<string, Direct[]>(), classes = new Map<string, Direct[]>();
  const paths: PathRule[] = [];
  let chains = 0;
  function only(node: string, p: string) {
    const values = forward.get(p)?.get(node);
    requireValue(values?.length === 1 && !values[0].t.o.startsWith('"'), "malformed list or inverse expression");
    return values[0];
  }
  for (const axiom of rows) {
    const { s, p, o } = axiom.t;
    if (p === chain) {
      requireValue(named(s) && ++chains <= 128, "invalid property or too many chains");
      const schema = [axiom], steps: Step[] = [], seen = new Set<string>();
      for (let head = o; head !== nil;) {
        requireValue(!seen.has(head) && steps.length < 8, "cyclic or oversized property chain");
        seen.add(head);
        const item = only(head, first), next = only(head, rest);
        schema.push(item, next);
        const reverse = !named(item.t.o);
        const member = reverse ? only(item.t.o, inverse) : item;
        if (reverse) schema.push(member);
        requireValue(named(member.t.o), "invalid inverse property");
        steps.push({ predicate: member.t.o, reverse });
        head = next.t.o;
      }
      requireValue(steps.length >= 2 && !forward.get(first)?.has(nil) && !forward.get(rest)?.has(nil),
        "expected a terminated chain of two to eight properties");
      paths.push({ rule: "propertyChain", schema, steps });
      continue;
    }
    if (p === type && o === owl + "TransitiveProperty" && named(s)) {
      const step = { predicate: s, reverse: false };
      paths.push({ rule: "transitive", schema: [axiom], steps: [step, step] });
    }
    if (p === type && o === owl + "SymmetricProperty" && named(s))
      append(unary, s, { rule: "symmetric", axiom, target: s });
    if (p === type || p === inverse || p === rdfs + "subClassOf" || p === rdfs + "subPropertyOf"
      || p === rdfs + "domain" || p === rdfs + "range")
      requireValue(!o.startsWith('"'), "literal in schema declaration or type");
    // Anonymous class restrictions are not named superclasses.
    if (!named(s) || !named(o)) continue;
    switch (p) {
      case rdfs + "subClassOf": append(classes, s, { rule: "subclass", axiom, target: o }); break;
      case rdfs + "subPropertyOf": append(unary, s, { rule: "subproperty", axiom, target: o }); break;
      case rdfs + "domain": append(unary, s, { rule: "domain", axiom, target: o }); break;
      case rdfs + "range": append(unary, s, { rule: "range", axiom, target: o }); break;
      case inverse:
        append(unary, s, { rule: "inverse", axiom, target: o });
        append(unary, o, { rule: "inverse", axiom, target: s });
    }
  }
  return { unary, classes, paths };
}

/**
 * Compute a complete bounded closure or throw. The proof graph is a DAG.
 * Retain independent alternatives, including support for asserted statements.
 * A later edge that would close a dependency cycle is not an explanation.
 */
export function deriveOwlLineage(quads: Iterable<OwlProofQuad>, options: OwlLineageOptions = {}): OwlLineage {
  const cap = { ...limits, ...options };
  for (const k of Object.keys(limits) as (keyof typeof limits)[]) {
    requireValue(Number.isSafeInteger(cap[k]) && cap[k] >= 0 && cap[k] <= limits[k], "invalid " + k);
  }
  let count = 0, chars = 0, work = 0, moves = 0, proofs = 0, references = 0;
  const tick = () => requireValue(++work <= cap.maxSteps, "maxSteps exceeded");
  const input = new Map<string, OwlTriple>();
  let scope: string | undefined;
  for (const quad of quads) {
    tick();
    requireValue(++count <= 20_000, "more than 20,000 input rows");
    const g = quad.graph;
    const graph = !g || (g.termType === "DefaultGraph" && g.value === "") ? "" : iri(g);
    scope ??= graph;
    requireValue(graph === scope, "expected one graph");
    const t = owlTriple(quad);
    const k = JSON.stringify([graph, t.s, t.p, t.o]);
    requireValue((chars += k.length) <= 8_388_608, "input character budget exceeded");
    input.set(k, t);
  }
  const graph = [...input.keys()].sort(), all = new Map<string, Entry>();
  const forward: Index = new Map(), backward: Index = new Map();
  function add(t: OwlTriple, depth: number): Entry {
    requireValue(all.size < cap.maxFacts, "maxFacts exceeded");
    const fact = { ...t, asserted: depth === 0, depth, derivations: [] };
    const entry: Entry = { id: all.size, t, fact, deps: new Set(), users: new Set(), rank: 0, proofs: new Set() };
    all.set(key(t), entry);
    return entry;
  }
  function record(e: Entry) {
    index(forward, e);
    index(backward, e, true);
  }
  let active = graph.map(k => add(input.get(k)!, 0));
  active.forEach(record);
  const { unary, classes, paths } = program(active, forward);
  const touched = new Map<string, PathRule[]>();
  for (const path of paths)
    for (const p of new Set(path.steps.map(step => step.predicate))) append(touched, p, path);

  // Dependency check is iterative, including for asserted facts with alternatives.
  function searchSupport(target: Entry, premises: Entry[]) {
    const stack = [...premises], visited = new Set<Entry>();
    while (stack.length) {
      tick();
      const item = stack.pop()!;
      if (item === target) return true;
      if (visited.has(item)) continue;
      visited.add(item);
      for (const child of item.deps) { tick(); stack.push(child); }
    }
    return false;
  }
  const rankAbove = (premises: Entry[]) => 1 + Math.max(...premises.map(e => e.rank));
  // Entries rank above their support. Raising the target above new premises also
  // raises what rests on it, and meets a premise there exactly when it is circular.
  // Raising has a step budget of its own. Once it is spent, search all support.
  function circular(target: Entry, premises: Entry[]) {
    if (moves > cap.maxSteps) return searchSupport(target, premises);
    if (premises.includes(target)) return true;
    const rank = rankAbove(premises);
    if (rank <= target.rank) return false;
    const raised = [target], ranks = [target.rank];
    target.rank = rank;
    for (const item of raised) for (const user of item.users) {
      if (++moves > cap.maxSteps) return searchSupport(target, premises);
      if (premises.includes(user)) {
        while (raised.length) raised.pop()!.rank = ranks.pop()!;
        return true;
      }
      if (user.rank > item.rank) continue;
      raised.push(user);
      ranks.push(user.rank);
      user.rank = item.rank + 1;
    }
    return false;
  }
  for (let round = 1; active.length; round++) {
    const next: Entry[] = [];
    function infer(t: OwlTriple, rule: OwlRule, premises: Entry[], schema: Entry[]) {
      tick();
      if (!named(t.s) || (t.p === type ? !named(t.o) || builtin(t.o) : builtin(t.p)) ||
        (!named(t.o) && !(rule === "subproperty" && t.o.startsWith('"')))) return;
      const signature = JSON.stringify([rule, premises.map(p => p.id), schema.map(a => a.id)]);
      let entry = all.get(key(t));
      if (entry && (entry.proofs.has(signature) || circular(entry, premises))) return;
      requireValue(round <= cap.maxDepth, "maxDepth exceeded");
      requireValue(++proofs <= cap.maxDerivations, "maxDerivations exceeded");
      references += key(t).length;
      for (const e of [...premises, ...schema]) references += key(e.t).length;
      requireValue(references <= 16_777_216, "proof reference budget exceeded");
      if (!entry) {
        entry = add(t, round);
        entry.rank = rankAbove(premises);
        next.push(entry);
      }
      entry.proofs.add(signature);
      for (const premise of premises) {
        entry.deps.add(premise);
        premise.users.add(entry);
      }
      entry.fact.derivations.push({
        rule, depth: round, premises: premises.map(e => ({ ...e.t })), schema: schema.map(e => ({ ...e.t })),
      });
    }
    const pending = new Set<PathRule>();
    for (const premise of active) {
      const { s, p, o } = premise.t;
      for (const path of touched.get(p) ?? []) { tick(); pending.add(path); }
      if (p === type) for (const { axiom, target } of classes.get(o) ?? [])
        infer({ s, p: type, o: target }, "subclass", [premise], [axiom]);
      for (const { rule, axiom, target } of unary.get(p) ?? []) {
        const t = rule === "domain" ? { s, p: type, o: target }
          : rule === "range" ? { s: o, p: type, o: target }
          : rule === "subproperty" ? { s, p: target, o }
          : { s: o, p: target, o: s };
        infer(t, rule, [premise], [axiom]);
      }
    }
    for (const { steps, rule, schema } of pending) {
      const premises: Entry[] = [];
      function visit(start: string, at: string, delta: boolean) {
        tick();
        if (premises.length === steps.length) {
          if (delta) infer({ s: start, p: schema[0].t.s, o: at }, rule, premises, schema);
          return;
        }
        const { reverse, predicate } = steps[premises.length];
        for (const e of (reverse ? backward : forward).get(predicate)?.get(at) ?? []) {
          tick();
          const to = reverse ? e.t.s : e.t.o;
          if (!named(to)) continue;
          premises.push(e);
          visit(start, to, delta || e.fact.depth === round - 1);
          premises.pop();
        }
      }
      const { reverse, predicate } = steps[0];
      for (const start of (reverse ? backward : forward).get(predicate)?.keys() ?? []) {
        tick();
        if (named(start)) visit(start, start, false);
      }
    }
    // No same-round reads. A fact is first reached at its minimum depth.
    next.forEach(record);
    active = next;
  }
  const warnings = new Set<string>();
  const supportedOwlPredicates = new Set([inverse,chain,owl+"versionInfo",owl+"priorVersion",owl+"backwardCompatibleWith",owl+"incompatibleWith",owl+"deprecated"]);
  const supportedOwlTypes = new Set(["Class","Ontology","ObjectProperty","DatatypeProperty","AnnotationProperty","NamedIndividual","TransitiveProperty","SymmetricProperty"].map(name => owl+name));
  for (const {s,p,o} of input.values()) {
    if (p.startsWith(owl) && !supportedOwlPredicates.has(p)) warnings.add("Unsupported OWL predicate: "+p);
    if (p === type && o.startsWith(owl) && !supportedOwlTypes.has(o)) warnings.add("Unsupported OWL declaration: "+o);
    if ([rdfs+"subClassOf", rdfs+"subPropertyOf", rdfs+"domain", rdfs+"range"].includes(p) && (!named(s) || !named(o))) {
      warnings.add("Unsupported anonymous schema expression: "+p);
    }
  }
  return { version: 1, graph, facts: sorted(all).map(e => e.fact),
    ...(warnings.size ? { profileWarnings:[...warnings].sort() } : {}) };
}

// Compare the complete JSON data shape. No candidate serialization or toJSON invocation.
function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const fields = Reflect.ownKeys(a);
  if (fields.length !== Reflect.ownKeys(b).length) return false;
  return fields.every(k => {
    const prop = Object.getOwnPropertyDescriptor(b, k);
    return !!prop && "value" in prop && same(Reflect.get(a, k), prop.value);
  });
}

/** Recompute from the exact asserted graph, including unrelated facts, and verify every proof. */
export function verifyOwlLineage(
  quads: Iterable<OwlProofQuad>, report: unknown, options?: OwlLineageOptions,
): boolean {
  try { return same(deriveOwlLineage(quads, options), report); }
  catch { return false; }
}

// Canonical blank labels can shift when a different part of a graph changes.
// For impact only, compare ordered structural evidence modulo local blank
// renaming. Keep multiplicity, sharing within a path, and all named terms.
// Replay above remains exact, including every original blank label.
function supports(fact: OwlLineageFact) {
  return fact.derivations.map(({ rule, depth, premises, schema }) => {
    const labels = new Map<string, number>();
    function term(v: string) {
      if (!v.startsWith("_:")) return v;
      if (!labels.has(v)) labels.set(v, labels.size);
      return labels.get(v)!;
    }
    const row = ({ s, p, o }: OwlTriple) => [term(s), p, term(o)];
    return JSON.stringify([rule, depth, premises.map(row), schema.map(row)]);
  }).sort();
}

/** Compare trusted reports. Replay imported reports against their original graphs first. */
export function compareOwlLineage(before: OwlLineage, after: OwlLineage): OwlImpact {
  const old = new Map(before.facts.map(f => [key(f), f]));
  const current = new Map(after.facts.map(f => [key(f), f]));
  const lost = before.facts.filter(f => !f.asserted && !current.has(key(f)));
  const gained = after.facts.filter(f => !f.asserted && !old.has(key(f)));
  const changed = new Set<string>(), dependents = new Map<string, string[]>();
  for (const [k, f] of current) {
    const prior = old.get(k);
    if (prior && (prior.asserted !== f.asserted || prior.depth !== f.depth ||
      !same(supports(prior), supports(f)))) changed.add(k);
    for (const proof of f.derivations)
      for (const t of proof.premises) append(dependents, key(t), k);
  }
  // Expanding this set also marks indirect dependents of a changed alternative.
  for (const k of changed) for (const child of dependents.get(k) ?? []) changed.add(child);
  return { lost, gained, changed: after.facts.filter(f => changed.has(key(f)) && old.has(key(f))) };
}
