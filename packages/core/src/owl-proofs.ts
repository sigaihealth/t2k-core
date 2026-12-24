/** Browser-safe, bounded proof retrieval over a single asserted RDF 1.1 graph. */
type Term = { readonly termType: string; readonly value: string };
export interface OwlProofQuad {
  readonly subject: Term;
  readonly predicate: Term;
  readonly object: Term;
  readonly graph?: Term;
}

type Direction = "F" | "R";
type ChainRule = `propertyChain${Direction}${Direction}`;
/** a and b are the actual asserted predicates, in traversal order. R traverses backwards. */
export interface OwlProofChain { p: string; a: string; b: string; rule: ChainRule }
export interface OwlProof {
  s: string; p: string; o: string; rule: string; a?: string; b?: string; via?: string;
}

const rdf = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const rdfs = "http://www.w3.org/2000/01/rdf-schema#";
const owl = "http://www.w3.org/2002/07/owl#";
const type = rdf + "type";
const builtin = "^http://www[.]w3[.]org/(1999/02/22-rdf-syntax-ns|2000/01/rdf-schema|2001/XMLSchema|2002/07/owl)#";
const reserved = new RegExp(builtin);
const maxQuery = 262_144;

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

// Only absolute IRIs are rendered into SPARQL, always as IRIREF tokens. Never
// interpolate literal contents, blank node identifiers, or serialized RDF.
function iri(value: string) {
  check(typeof value === "string" && value.length <= 4096 && /^[a-z][a-z0-9+.-]*:/i.test(value)
    && !/[\u0000-\u0020\u007f-\u009f<>"{}|^\\`\ud800-\udfff]/u.test(value), "Invalid or oversized proof IRI.");
  return value;
}

function resource(term: Term) {
  if (term.termType === "NamedNode") return iri(term.value);
  check(term.termType === "BlankNode" && typeof term.value === "string" && term.value.length > 0 &&
    term.value.length <= 4096, "Expected RDF resource.");
  return "_:" + term.value;
}

type Edges = Map<string, Set<string>>;
function add(map: Edges, key: string, value: string) {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key)!.add(value);
}
function reverse(edges: Edges) {
  const result: Edges = new Map();
  for (const [s, targets] of edges) for (const o of targets) add(result, o, s);
  return result;
}

function indexGraph(quads: Iterable<OwlProofQuad>) {
  const edges = new Map<string, Edges>(), literals: Edges = new Map(), inverses: Edges = new Map();
  let scope: string | undefined, size = 0;
  for (const quad of quads) {
    check(++size <= 20_000, "Proof graph exceeds 20,000 statements.");
    const scopeIri = !quad.graph || quad.graph.termType === "DefaultGraph" ? "" : resource(quad.graph);
    scope ??= scopeIri;
    check(scope === scopeIri && !scope.startsWith("_:"), "Expected one RDF graph.");
    const s = resource(quad.subject);
    check(quad.predicate.termType === "NamedNode", "Expected RDF predicate.");
    const p = iri(quad.predicate.value);
    if (quad.object.termType === "Literal") {
      // Ordinary RDF lists can contain literals. Validate only list cells used
      // in a property chain, where every member must be a property expression.
      check(p !== owl + "propertyChainAxiom" && p !== owl + "inverseOf",
        "Expected a resource in the OWL declaration.");
      add(literals, p, s);
      continue;
    }
    const o = resource(quad.object);
    if (!edges.has(p)) edges.set(p, new Map());
    add(edges.get(p)!, s, o);
    if (p === owl + "inverseOf" && !s.startsWith("_:") && !o.startsWith("_:")) {
      add(inverses, s, o);
      add(inverses, o, s);
    }
  }
  return { edges, literals, inverses, scope };
}
type GraphIndex = ReturnType<typeof indexGraph>;

function only(graph: GraphIndex, node: string, property: string) {
  const values = graph.edges.get(property)?.get(node);
  check(values?.size === 1 && !graph.literals.get(property)?.has(node),
    "Expected one value per OWL list link or inverse expression.");
  return values.values().next().value!;
}

type Step = { predicate: string; direction: Direction; member: string; guard: string };
function alternatives(graph: GraphIndex, member: string, variable: string): Step[] {
  if (member.startsWith("_:")) {
    const predicate = iri(only(graph, member, owl + "inverseOf"));
    return [{ predicate, direction: "R", member: variable,
      guard: `${variable} owl:inverseOf <${predicate}> . FILTER(isBlank(${variable}))` }];
  }
  const options: Step[] = [{ predicate: member, direction: "F", member: `<${member}>`, guard: "" }];
  for (const predicate of graph.inverses.get(member) ?? []) {
    check(options.length < 128, "Too many OWL inverse alternatives.");
    options.push({ predicate, direction: "R", member: `<${member}>`,
      guard: `<${member}> (owl:inverseOf|^owl:inverseOf) <${predicate}> .` });
  }
  return options;
}

function chainKey({ p, a, b, rule }: OwlProofChain) {
  return JSON.stringify([p, a, b, rule]);
}

// Resolve exactly two ordered list cells. Longer, cyclic and ambiguous lists
// are outside this profile. Never approximate them with a shorter property path.
function chainProgram(graph: GraphIndex) {
  const byKey = new Map<string, OwlProofChain>(), branches = new Set<string>();
  let expansions = 0, length = 0;
  for (const [p, heads] of graph.edges.get(owl + "propertyChainAxiom") ?? []) {
    iri(p);
    for (const head of heads) {
      check(head !== rdf + "nil", "Empty OWL chain.");
      const tail = only(graph, head, rdf + "rest");
      check(tail !== rdf + "nil" && head !== tail && only(graph, tail, rdf + "rest") === rdf + "nil",
        "Only two-step OWL property chains are supported.");
      const left = alternatives(graph, only(graph, head, rdf + "first"), "?inverseA");
      const right = alternatives(graph, only(graph, tail, rdf + "first"), "?inverseB");
      for (const first of left) for (const second of right) {
        check(++expansions <= 128, "Too many OWL chain alternatives.");
        const a = first.predicate, b = second.predicate;
        const rule: ChainRule = `propertyChain${first.direction}${second.direction}`;
        const chain = { p, a, b, rule };
        byKey.set(chainKey(chain), chain);
        // Recheck the ontology in the same active graph as the two asserted
        // premises. A query compiled for a stale declaration cannot fire.
        const branch = `{
    <${p}> owl:propertyChainAxiom ?head .
    ?head rdf:first ${first.member} ; rdf:rest ?tail .
    ?tail rdf:first ${second.member} ; rdf:rest rdf:nil .
    ${first.guard} ${second.guard}
    ${first.direction === "F" ? `?s <${a}> ?via` : `?via <${a}> ?s`} .
    ${second.direction === "F" ? `?via <${b}> ?o` : `?o <${b}> ?via`} .
    BIND(<${p}> AS ?p) BIND(<${a}> AS ?a) BIND(<${b}> AS ?b) BIND("${rule}" AS ?rule)
  }`;
        length += branch.length;
        check(length <= maxQuery, "OWL proof query exceeds size limit.");
        branches.add(branch);
      }
    }
  }
  return { byKey, branches };
}

// Each branch reads schema and facts in the enclosing graph. These are
// evidence queries over explicit triples, not a recursive materialization.
const schemaBranches = [
  `{ ?a a ?via . ?via rdfs:subClassOf+ ?o .
    BIND(?a AS ?s) BIND(rdf:type AS ?p) BIND(?via AS ?b) BIND("subclass" AS ?rule) }`,
  `{ ?via rdfs:domain ?o . ?a ?via ?b .
    BIND(?a AS ?s) BIND(rdf:type AS ?p) BIND("domain" AS ?rule) }`,
  `{ ?via rdfs:domain ?o . ?a ?via ?value . FILTER(isLiteral(?value))
    BIND(?a AS ?s) BIND(rdf:type AS ?p) BIND("domain" AS ?rule) }`,
  `{ ?via rdfs:range ?o . ?a ?via ?s .
    BIND(?s AS ?b) BIND(rdf:type AS ?p) BIND("range" AS ?rule) }`,
  `{ ?a ?via ?b . ?via rdfs:subPropertyOf+ ?p .
    BIND(?a AS ?s) BIND(?b AS ?o) BIND("subproperty" AS ?rule) }`,
  `{ ?via (owl:inverseOf|^owl:inverseOf) ?p . ?a ?via ?b .
    BIND(?b AS ?s) BIND(?a AS ?o) BIND("inverse" AS ?rule) }`,
  `{ ?via a owl:SymmetricProperty . ?a ?via ?b .
    BIND(?b AS ?s) BIND(?via AS ?p) BIND(?a AS ?o) BIND("symmetric" AS ?rule) }`,
  `{ ?p a owl:TransitiveProperty . ?a ?p ?via . ?via ?p ?b .
    BIND(?a AS ?s) BIND(?b AS ?o) BIND("transitive" AS ?rule) }`,
];

/** Compile one graph into a deterministic SELECT. Run with implicit facts disabled.
 * The 2,001st result signals truncation. Do not silently claim completeness. */
export function compileOwlProofs(quads: Iterable<OwlProofQuad>, location?: string) {
  const graph = indexGraph(quads);
  const scope = location === undefined ? graph.scope : iri(location);
  check(!graph.scope || graph.scope === scope, "Proof scope differs from the input named graph.");
  const { byKey, branches } = chainProgram(graph);
  const query = `PREFIX rdf: <${rdf}>
PREFIX rdfs: <${rdfs}>
PREFIX owl: <${owl}>
SELECT DISTINCT ?s ?p ?o ?rule ?a ?b ?via WHERE {
  ${scope ? "GRAPH <" + scope + "> {" : ""}
  ${[...schemaBranches, ...[...branches].sort()].join(" UNION ")}
  FILTER(isIRI(?s) && isIRI(?p) && isIRI(?o) && isIRI(?via))
  FILTER((!BOUND(?a) || isIRI(?a)) && (!BOUND(?b) || isIRI(?b)))
  FILTER(!REGEX(STR(IF(?p = rdf:type, ?o, ?p)), "${builtin}"))
  FILTER NOT EXISTS { ?s ?p ?o }
  ${scope ? "}" : ""}
} LIMIT 2001`;
  check(new TextEncoder().encode(query).length <= maxQuery, "OWL proof query exceeds size limit.");
  return { query, chains: [...byKey.keys()].sort().map(key => byKey.get(key)!) };
}

/** Independently validate each supplied proof against the explicit graph.
 * Soundness only. Applications must check completeness separately. */
export function verifyOwlProofs(quads: Iterable<OwlProofQuad>, proofs: readonly OwlProof[]): boolean {
  try {
    if (!Array.isArray(proofs) || proofs.length > 2000) return false;
    const graph = indexGraph(quads);
    const { byKey } = chainProgram(graph);
    const has = (s: string, p: string, o: string) => graph.edges.get(p)?.get(s)?.has(o) === true;
    const classes: Edges = new Map(), properties: Edges = new Map();
    const seen = new Set<string>();
    for (const { s, p, o, a, b, via, rule } of proofs as readonly OwlProof[]) {
      if (!via || typeof rule !== "string" || rule.length > 32) return false;
      for (const value of [s, p, o, via]) iri(value);
      if (a !== undefined) iri(a);
      if (b !== undefined) iri(b);
      const key = JSON.stringify([s, p, o, a, b, via, rule]);
      if (seen.has(key) || has(s, p, o) || reserved.test(p === type ? o : p)) return false;
      seen.add(key);
      switch (rule) {
        case "subclass":
          if (p !== type || a !== s || b !== via || !has(s, type, via)) return false;
          add(classes, via, o);
          break;
        case "subproperty":
          if (a !== s || b !== o || !has(s, via, o)) return false;
          add(properties, via, p);
          break;
        case "domain":
          if (a !== s || p !== type || !has(via, rdfs + "domain", o) ||
            !(b ? has(s, via, b) : graph.literals.get(via)?.has(s))) return false;
          break;
        case "range":
          if (!a || b !== s || p !== type || !has(via, rdfs + "range", o) || !has(a, via, s)) return false;
          break;
        case "inverse":
          if (a !== o || b !== s || !has(o, via, s) || !graph.inverses.get(via)?.has(p)) return false;
          break;
        case "symmetric":
          if (via !== p || a !== o || b !== s || !has(o, p, s) || !has(p, type, owl + "SymmetricProperty")) return false;
          break;
        case "transitive":
          if (a !== s || b !== o || !has(s, p, via) || !has(via, p, o) || !has(p, type, owl + "TransitiveProperty")) return false;
          break;
        default:
          if (!a || !b || !byKey.has(JSON.stringify([p, a, b, rule]))) return false;
          if (!(rule.at(-2) === "F" ? has(s, a, via) : has(via, a, s))) return false;
          if (!(rule.at(-1) === "F" ? has(via, b, o) : has(o, b, via))) return false;
      }
    }
    let budget = 1_000_000;
    for (const [relation, requests] of [[rdfs + "subClassOf", classes], [rdfs + "subPropertyOf", properties]] as const) {
      if (!requests.size) continue;
      const direct = graph.edges.get(relation);
      if (!direct) return false;
      // Many facts can share one distant ancestor. In that case a single
      // backward walk checks them all within the same finite traversal budget.
      const backwards = reverse(requests);
      const invert = backwards.size < requests.size;
      const edges = invert ? reverse(direct) : direct;
      for (const [start, goals] of invert ? backwards : requests) {
        const queue = new Set([start]);
        for (const here of queue) {
          for (const next of edges.get(here) ?? []) {
            if (--budget < 0) return false;
            goals.delete(next);
            queue.add(next);
          }
          if (!goals.size) break;
        }
        if (goals.size) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}
