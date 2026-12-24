import { describe, expect, it } from "vitest";
import { compileOwlProofs, verifyOwlProofs, type OwlProof, type OwlProofQuad } from "../owl-proofs.js";

const owl = "http://www.w3.org/2002/07/owl#";
const rdfs = "http://www.w3.org/2000/01/rdf-schema#";
const rdf = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const type = rdf + "type";
const first = rdf + "first", rest = rdf + "rest", nil = rdf + "nil";
const path = "urn:location", one = "urn:owns", two = "urn:at";
const x = "urn:owner", y = "urn:item", z = "urn:place";
const node = (value: string) => value.startsWith("_:")
  ? { termType: "BlankNode", value: value.slice(2) } : { termType: "NamedNode", value };
const q = (s: string, p: string, o: string): OwlProofQuad => ({
  subject: node(s), predicate: node(p), object: node(o),
});
const literal = (s: string, p: string, value: string): OwlProofQuad => ({
  ...q(s, p, x), object: { termType: "Literal", value },
});
function list(a = one, b = two, head = "_:h", tail = "_:t") {
  return [
    q(path, owl + "propertyChainAxiom", head),
    q(head, first, a), q(head, rest, tail),
    q(tail, first, b), q(tail, rest, nil),
  ];
}
const facts = [q(x, one, y), q(y, two, z)];
const proof = { s: x, p: path, o: z, a: one, b: two, via: y, rule: "propertyChainFF" };
const graph = [...list(), ...facts];

describe("ordered OWL proof plans", () => {
  it("requires the declared chain, explicit premises and the correct intermediate", () => {
    const { query, chains } = compileOwlProofs(graph);
    expect(chains).toEqual([{ p: path, a: one, b: two, rule: "propertyChainFF" }]);
    expect(query).toContain("<urn:location> owl:propertyChainAxiom ?head .");
    expect(query).toContain("?s <urn:owns> ?via .");
    expect(query).toContain("?via <urn:at> ?o .");
    expect(query).toContain("FILTER NOT EXISTS { ?s ?p ?o }");
    expect(query).toContain("LIMIT 2001");
    expect(verifyOwlProofs(graph, [proof])).toBe(true);
    for (const premise of graph) {
      expect(verifyOwlProofs(graph.filter(q => q !== premise), [proof])).toBe(false);
    }
    for (const field of ["s", "p", "o", "a", "b", "via", "rule"]) {
      expect(verifyOwlProofs(graph, [{ ...proof, [field]: "urn:unrelated" }])).toBe(false);
    }
    expect(verifyOwlProofs([...graph, q(x, path, z)], [proof])).toBe(false);
    expect(verifyOwlProofs(graph, [proof, proof])).toBe(false);
    expect(verifyOwlProofs([...list(two, one), ...facts], [proof])).toBe(false);
  });

  it("compiles from the axiom, never from a matching data pattern alone", () => {
    const noChain = graph.slice(1);
    expect(compileOwlProofs(noChain).chains).toEqual([]);
    expect(compileOwlProofs(noChain).query).not.toContain("propertyChain");
    const alternate = [q("urn:new", owl + "propertyChainAxiom", "_:h"), ...noChain];
    expect(verifyOwlProofs(alternate, [proof])).toBe(false);
    expect(verifyOwlProofs(alternate, [{ ...proof, p: "urn:new" }])).toBe(true);
  });

  it.each(["FF", "FR", "RF", "RR"])("binds actual asserted predicates in direction %s", directions => {
    const a = directions[0] === "R" ? "urn:ownerOf" : one;
    const b = directions[1] === "R" ? "urn:contains" : two;
    const schema = [
      ...list(), q(one, owl + "inverseOf", "urn:ownerOf"),
      q("urn:contains", owl + "inverseOf", two),
    ];
    const data = [a === one ? q(x, a, y) : q(y, a, x), b === two ? q(y, b, z) : q(z, b, y)];
    const row = { ...proof, a, b, rule: "propertyChain" + directions };
    const { query, chains } = compileOwlProofs([...schema, ...data]);
    expect(chains).toHaveLength(4);
    expect(chains).toContainEqual({ p: path, a, b, rule: row.rule });
    expect(query).toContain(`BIND("${row.rule}" AS ?rule)`);
    expect(verifyOwlProofs([...schema, ...data], [row])).toBe(true);
    if (directions !== "FF") {
      expect(verifyOwlProofs([...list(), ...data], [row])).toBe(false);
      expect(verifyOwlProofs([...schema, ...data], [{ ...row, rule: proof.rule }])).toBe(false);
    }
  });

  it("resolves anonymous inverse expressions without serializing blank-node IDs", () => {
    const data = [
      ...list("_:reverse", two, "_:id-untrusted", "_:t"), q("_:reverse", owl + "inverseOf", one),
      q(y, one, x), q(y, two, z),
    ];
    const plan = compileOwlProofs(data);
    expect(plan.chains).toEqual([{ p: path, a: one, b: two, rule: "propertyChainRF" }]);
    expect(plan.query).not.toContain("id-untrusted");
    expect(plan.query).toContain("FILTER(isBlank(?inverseA))");
    expect(verifyOwlProofs(data, [{ ...proof, rule: "propertyChainRF" }])).toBe(true);
    expect(() => compileOwlProofs([...data, q("_:reverse", owl + "inverseOf", two)])).toThrow();
  });

  it("preserves independent paths, removes duplicate declarations, orders plans deterministically", () => {
    const data = [
      ...graph, ...list(one, two, "_:second", "_:third"), ...list(two, one, "_:fourth", "_:fifth"),
      q(x, one, "urn:other"), q("urn:other", two, z),
    ];
    const plan = compileOwlProofs(data);
    expect(plan.chains).toHaveLength(2);
    expect(compileOwlProofs([...data].reverse())).toEqual(plan);
    expect(verifyOwlProofs(data, [proof, { ...proof, via: "urn:other" }])).toBe(true);
  });

  it("allows literals in unrelated lists but rejects cyclic, ambiguous, missing and unsupported paths", () => {
    expect(compileOwlProofs([...graph, literal("_:other", first, "label")])).toEqual(compileOwlProofs(graph));
    for (const data of [
      [...graph, literal("_:t", first, "label")], [...graph, q("_:h", first, two)],
      [...graph, q("_:t", rest, "_:h")], list().slice(0, 4),
      [...list().slice(0, 4), q("_:t", rest, "_:h")],
      [...list().slice(0, 4), q("_:t", rest, "_:last"), q("_:last", first, two), q("_:last", rest, nil)],
      [q(path, owl + "propertyChainAxiom", nil)],
      [q(path, owl + "propertyChainAxiom", "_:h"), q("_:h", first, one), q("_:h", rest, nil)],
      [q(path, owl + "propertyChainAxiom", "_:h"), q("_:h", first, one), q("_:h", rest, "_:h")],
      [literal(path, owl + "propertyChainAxiom", "broken")],
    ]) {
      expect(() => compileOwlProofs(data)).toThrow();
      expect(verifyOwlProofs(data, [proof])).toBe(false);
    }
  });

  it("keeps declaration, premises and absence checks in a single named graph", () => {
    const scope = "urn:revision:1";
    const named = graph.map(row => ({ ...row, graph: node(scope) }));
    const plan = compileOwlProofs(named);
    expect(plan).toEqual(compileOwlProofs(graph, scope));
    expect(plan.query).toMatch(/GRAPH <urn:revision:1> \{[\s\S]*propertyChainAxiom[\s\S]*FILTER NOT EXISTS/);
    expect(compileOwlProofs(graph).query).not.toContain("GRAPH");
    expect(() => compileOwlProofs(named, "urn:revision:2")).toThrow();
    expect(() => compileOwlProofs([...named, graph[0]])).toThrow();
    expect(verifyOwlProofs([...named, graph[0]], [proof])).toBe(false);
  });

  it("allows only absolute, bounded SPARQL IRI tokens and no query fragments", () => {
    for (const bad of ["", "relative", "urn:a\n", "urn:x> } SERVICE <urn:remote", "urn:a\\u003E",
      "urn:x\ud800", "urn:x" + "x".repeat(4096)]) {
      expect(() => compileOwlProofs(graph, bad)).toThrow();
      expect(() => compileOwlProofs(list(bad))).toThrow();
    }
    expect(compileOwlProofs([...graph, literal(x, one, "> } SERVICE <urn:remote")]).query)
      .toEqual(compileOwlProofs(graph).query);
  });

  it("bounds ontology expansion, graph size, generated query bytes and proof rows", () => {
    const alternatives = Array.from({ length: 128 }, (_, i) => q(one, owl + "inverseOf", "urn:p" + i));
    expect(() => compileOwlProofs([...graph, ...alternatives])).toThrow(/inverse/);
    expect(() => compileOwlProofs([...graph, ...alternatives.slice(0, 12), ...alternatives.slice(0, 12)
      .map(row => q(two, owl + "inverseOf", row.object.value))])).toThrow(/alternatives/);
    const long = Array.from({ length: 32 }, (_, i) => q(one, owl + "inverseOf", "urn:" + "界".repeat(1000) + i));
    expect(() => compileOwlProofs([...graph, ...long])).toThrow(/size/);
    expect(() => compileOwlProofs(Array(20001).fill(graph[0]))).toThrow();
    expect(verifyOwlProofs(graph, Array(2001).fill(proof))).toBe(false);
  });
});

describe("schema proof verification", () => {
  it("binds both endpoints of the reversed symmetric assertion", () => {
    const data = [q(one, type, owl + "SymmetricProperty"), q(x, one, y)];
    const { query } = compileOwlProofs(data);
    const branch = query.split("UNION").find(part => part.includes("owl:SymmetricProperty"));
    expect(branch).toContain("?a ?via ?b .");
    expect(branch).toContain("BIND(?b AS ?s)");
    expect(branch).toContain("BIND(?via AS ?p)");
    expect(branch).toContain("BIND(?a AS ?o)");
    expect(branch).toContain('BIND("symmetric" AS ?rule)');
    const reverse = { s: y, p: one, o: x, rule: "symmetric", a: x, b: y, via: one };
    expect(verifyOwlProofs(data, [reverse])).toBe(true);
    expect(verifyOwlProofs([...data, q(y, one, x)], [reverse])).toBe(false);
  });

  it("requires explicit witnesses for each rule, including literal domains and non-empty cyclic paths", () => {
    const data = [
      q(x, type, one), q(one, rdfs + "subClassOf", two), q(two, rdfs + "subClassOf", one),
      q(x, one, y), q(one, rdfs + "subPropertyOf", two), q(one, rdfs + "domain", z),
      q(one, rdfs + "range", z), q(two, owl + "inverseOf", one),
      q(one, type, owl + "SymmetricProperty"), q(one, type, owl + "TransitiveProperty"), q(y, one, z),
      literal(y, two, "urn:string"), q(two, rdfs + "domain", z),
    ];
    const rows: OwlProof[] = [
      { s: x, p: type, o: two, rule: "subclass", a: x, b: one, via: one },
      { s: x, p: type, o: z, rule: "domain", a: x, b: y, via: one },
      { s: y, p: type, o: z, rule: "domain", a: y, via: two },
      { s: y, p: type, o: z, rule: "range", a: x, b: y, via: one },
      { s: x, p: two, o: y, rule: "subproperty", a: x, b: y, via: one },
      { s: y, p: two, o: x, rule: "inverse", a: x, b: y, via: one },
      { s: y, p: one, o: x, rule: "symmetric", a: x, b: y, via: one },
      { s: x, p: one, o: z, rule: "transitive", a: x, b: z, via: y },
    ];
    expect(verifyOwlProofs(data, rows)).toBe(true);
    for (const row of rows) {
      for (const field of ["s", "p", "o", "a", "b", "via", "rule"]) {
        expect(verifyOwlProofs(data, [{ ...row, [field]: "urn:fake" }])).toBe(false);
      }
    }
    expect(verifyOwlProofs(data, [{ ...rows[0], o: owl + "Thing" }])).toBe(false);
    expect(verifyOwlProofs(data, [{ ...rows[2], b: "urn:string" }])).toBe(false);
    expect(verifyOwlProofs(data, [{ ...rows[0], via: two, b: two, o: one }])).toBe(false);
  });

  it("shares searches for a common ancestor and rejects excessive independent traversals", () => {
    const data: OwlProofQuad[] = [], rows: OwlProof[] = [];
    for (let i = 0; i < 4500; i++) {
      data.push(q("urn:c" + i, rdfs + "subClassOf", "urn:c" + (i + 1)));
      if (i < 1000) {
        const s = "urn:e" + i, via = "urn:c" + i;
        data.push(q(s, type, via));
        rows.push({ s, p: type, o: "urn:c4500", via, a: s, b: via, rule: "subclass" });
      }
    }
    expect(verifyOwlProofs(data, rows)).toBe(true);
    expect(verifyOwlProofs(data, rows.map((row, i) => ({ ...row, o: "urn:c" + (4500 - i) })))).toBe(false);
  });
});
