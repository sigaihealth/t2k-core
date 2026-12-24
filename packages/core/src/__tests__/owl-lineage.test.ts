import { describe, expect, it } from "vitest";
import { semanticHash } from "../compiler.js";
import {
  compareOwlLineage, deriveOwlLineage, owlTriple, verifyOwlLineage,
  type OwlLineage, type OwlTriple,
} from "../owl-lineage.js";
import type { OwlProofQuad } from "../owl-proofs.js";

const rdf = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const owl = "http://www.w3.org/2002/07/owl#";
const rdfs = "http://www.w3.org/2000/01/rdf-schema#";
const type = rdf + "type", first = rdf + "first", rest = rdf + "rest", nil = rdf + "nil";
const inverse = owl + "inverseOf", chain = owl + "propertyChainAxiom";
const x = "urn:x", y = "urn:y", z = "urn:z", w = "urn:w", v = "urn:v";
const a = "urn:a", b = "urn:b", c = "urn:c", d = "urn:d", e = "urn:e";
const node = (value: string) => value.startsWith("_:")
  ? { termType: "BlankNode", value: value.slice(2) }
  : { termType: "NamedNode", value };
const q = (s: string, p: string, o: string): OwlProofQuad => ({
  subject: node(s), predicate: node(p), object: node(o),
});
const text = (s: string, p: string, value: string, language = "", datatype?: string) => ({
  ...q(s, p, x), object: { termType: "Literal", value, language, datatype: datatype ? node(datatype) : undefined },
});
function path(p: string, members: string[], prefix = "h") {
  const head = (i: number) => i === members.length ? nil : "_:" + prefix + i;
  return [q(p, chain, head(0)), ...members.flatMap((step, i) => [
    q(head(i), first, step), q(head(i), rest, head(i + 1)),
  ])];
}
function fact(report: OwlLineage, s: string, p: string, o: string) {
  return report.facts.find(f => f.s === s && f.p === p && f.o === o)!;
}
const rows = [
  q(y, a, x), q(y, b, z), q(z, c, w), q(w, d, v),
  q(e, inverse, a), ...path("urn:link", [e, b]), ...path("urn:dest", ["urn:link", c, d], "j"),
];

describe("bounded multi-round lineage", () => {
  it("retains immediate supports, the exact removable axiom and earlier links in order", () => {
    const r = deriveOwlLineage(rows);
    const reversed = fact(r, x, e, y), link = fact(r, x, "urn:link", z), end = fact(r, x, "urn:dest", v);
    expect(reversed.derivations).toEqual([{
      rule: "inverse", depth: 1, premises: [owlTriple(rows[0])], schema: [owlTriple(rows[4])],
    }]);
    expect(link.derivations).toEqual([{
      rule: "propertyChain", depth: 2, premises: [{ s: x, p: e, o: y }, owlTriple(rows[1])],
      schema: rows.slice(5, 10).map(owlTriple),
    }]);
    expect(end).toMatchObject({ depth: 3, asserted: false, derivations: [{
      depth: 3, rule: "propertyChain", schema: rows.slice(10).map(owlTriple),
      premises: [{ s: x, p: "urn:link", o: z }, owlTriple(rows[2]), owlTriple(rows[3])],
    }] });
    expect(fact(r, y, a, x)).toMatchObject({ asserted: true, depth: 0, derivations: [] });
    expect(fact(r, v, "urn:dest", x)).toBeUndefined();
    expect(deriveOwlLineage([...rows, ...rows].reverse())).toEqual(r);
    expect(verifyOwlLineage(rows, JSON.parse(JSON.stringify(r)))).toBe(true);
  });

  it("records an anonymous inverse expression, including its exact schema statement", () => {
    const expr = q("_:rev", inverse, a);
    const list = path(e, ["_:rev", b]);
    const r = deriveOwlLineage([...list, expr, q(y, a, x), q(y, b, z)]);
    const [proof] = fact(r, x, e, z).derivations;
    expect(proof.schema).toEqual([list[0], list[1], list[2], expr, list[3], list[4]].map(owlTriple));
    expect(proof.premises).toEqual([q(y, a, x), q(y, b, z)].map(owlTriple));
    expect(proof.depth).toBe(1);
  });

  it("follows subproperty and subclass inheritance with real domain and range witnesses", () => {
    const r = deriveOwlLineage([q(x, a, y), q(a, rdfs + "subPropertyOf", b), q(b, rdfs + "domain", c),
      q(b, rdfs + "range", d), q(c, rdfs + "subClassOf", e), q(e, rdfs + "subClassOf", c)]);
    expect(fact(r, x, b, y).derivations[0].rule).toBe("subproperty");
    expect(fact(r, y, type, d)).toMatchObject({ depth: 2, derivations: [{ rule: "range" }] });
    expect(fact(r, x, type, c).derivations).toHaveLength(1);
    expect(fact(r, x, type, e)).toMatchObject({ depth: 3, derivations: [{ rule: "subclass" }] });
  });

  it("propagates literal values through subproperties and domain without creating literal subjects", () => {
    const lang = text(x, a, 'a "quote"\n', "en"), typed = text(x, a, "7", "", "urn:unit");
    const r = deriveOwlLineage([lang, typed, q(a, rdfs + "subPropertyOf", b),
      q(b, rdfs + "domain", d), q(b, rdfs + "range", e)]);
    expect(owlTriple(lang).o).toBe(JSON.stringify(lang.object.value) + "@en");
    expect(owlTriple(typed).o).toBe('"7"^^<urn:unit>');
    expect(fact(r, x, type, d).derivations).toHaveLength(2);
    expect(r.facts.some(f => f.s.startsWith('"'))).toBe(false);
    expect(r.facts.find(f => f.p === type && f.o === e)).toBeUndefined();
  });

  it("keeps independent supports at different depths while rejecting a circular explanation", () => {
    const r = deriveOwlLineage([...rows, q(x, "urn:direct", z), q("urn:direct", rdfs + "subPropertyOf", "urn:link")]);
    const link = fact(r, x, "urn:link", z);
    expect(link.depth).toBe(1);
    expect(link.derivations.map(f => f.depth)).toEqual([1, 2]);
    expect(fact(r, x, "urn:dest", v).depth).toBe(2);
    const both = deriveOwlLineage([...rows, q(x, "urn:link", z)]);
    expect(fact(both, x, "urn:link", z)).toMatchObject({
      depth: 0, asserted: true, derivations: [{ depth: 2, rule: "propertyChain" }],
    });
  });

  it("terminates recursive paths, symmetry and transitivity with an acyclic proof DAG", () => {
    const input = [q(x, a, y), q(y, a, z), q(z, a, w), q(a, type, owl + "SymmetricProperty"),
      q(a, type, owl + "TransitiveProperty"), ...path(a, [a, a])];
    const r = deriveOwlLineage(input);
    expect(r.facts.filter(f => f.p === a)).toHaveLength(16);
    const visiting = new Set<OwlTriple>(), done = new Set<OwlTriple>();
    function visit(t: OwlTriple) {
      const f = fact(r, t.s, t.p, t.o);
      if (done.has(f)) return;
      expect(visiting.has(f)).toBe(false);
      visiting.add(f);
      for (const proof of f.derivations) proof.premises.forEach(visit);
      visiting.delete(f);
      done.add(f);
    }
    r.facts.forEach(visit);
    expect(fact(r, y, a, x).derivations.some(p => p.rule === "symmetric")).toBe(true);
    expect(fact(r, x, a, w).derivations.some(p => p.rule === "transitive")).toBe(true);
    expect(deriveOwlLineage(input.reverse())).toEqual(r);
  });
});

describe("the cost of long transitive chains", () => {
  const n = (i: number) => "urn:n" + String(i).padStart(3, "0"), sub = rdfs + "subPropertyOf";
  const links = (count: number, at = (i: number) => i) => [q(a, type, owl + "TransitiveProperty"),
    ...Array.from({ length: count }, (_, i) => q(n(at(i)), a, n(at(i + 1))))];

  it.each([
    ["in order", (i: number) => i],
    ["reversed", (i: number) => 66 - i],
    ["scattered", (i: number) => i * 30 % 67],
  ])("keeps every way to combine 66 links, with identifiers %s", (_, at) => {
    const report = deriveOwlLineage(links(66, at));
    expect(report.facts).toHaveLength(1 + 66 * 67 / 2);
    expect(fact(report, n(at(0)), a, n(at(66))).derivations).toHaveLength(65);
    expect(verifyOwlLineage(links(66, at), report)).toBe(true);
    expect(() => deriveOwlLineage(links(67))).toThrow(/maxDerivations exceeded/);
  });

  it("reports exactly what the previous engine reported, within the steps that it needed", () => {
    const mesh = [...links(6), q(n(6), a, n(0)), q(n(2), b, n(5)), q(b, sub, a),
      q(a, owl + "inverseOf", c), q(c, type, owl + "SymmetricProperty"), ...path(b, [a, c])];
    // One fact gains support in every round while many conclusions rest on it,
    // so ranking takes more steps than searching all support did.
    const step = (i: number) => "urn:s" + String(i).padStart(2, "0"), top = "urn:t", symmetric = owl + "SymmetricProperty";
    const fan = [q(x, step(0), y), q(step(12), sub, step(0)), q(step(5), type, symmetric), q("urn:u0", type, symmetric),
      ...Array.from({ length: 12 }, (_, i) => [q(step(i), sub, step(i + 1)), q(step(i), sub, top)]).flat(),
      ...Array.from({ length: 24 }, (_, i) => q(top, sub, "urn:u" + i))];
    // Smallest sufficient maxSteps and report hash, both from the published Core 0.12.0-rc.1.
    for (const [input, maxSteps, hash] of [
      [links(21), 834_403, "bd5da487056c5dba63a686a671563c293d032714128d6a7f9b3c12ef455ea98f"],
      [mesh, 102_818, "ef9f78f431c0987d3f506c0c7261cb59c08ce434cd715281f7d1bbecec6fb859"],
      [fan, 657, "f0a5838b5726f3c2f7cb6aa4d5bd0c1972d3936a14d73b182e4f3616e9378a2a"],
    ] as const) expect(semanticHash(deriveOwlLineage(input, { maxSteps }))).toBe(hash);
  });
});

describe("counterfactual impact and replay", () => {
  it("reports lost links, surviving alternatives, changed upstream support and gains", () => {
    const extra = [q(x, "urn:direct", z), q("urn:direct", rdfs + "subPropertyOf", "urn:link")];
    const before = deriveOwlLineage([...rows, ...extra]);
    const after = deriveOwlLineage([...rows.filter(item => item !== rows[5]), ...extra]);
    const delta = compareOwlLineage(before, after);
    expect(delta.lost).toEqual([]);
    expect(delta.gained).toEqual([]);
    expect(delta.changed.map(t => t.p).sort()).toEqual(["urn:dest", "urn:link"]);
    const noSource = deriveOwlLineage(rows.slice(1));
    expect(compareOwlLineage(before, noSource).lost.map(t => t.p).sort()).toEqual(["urn:dest", e, "urn:link"]);
    expect(compareOwlLineage(noSource, before).gained).toEqual(compareOwlLineage(before, noSource).lost);
  });

  it("distinguishes a former assertion still supported from a lost conclusion", () => {
    const before = deriveOwlLineage([...rows, q(x, "urn:link", z)]);
    const after = deriveOwlLineage(rows);
    const impact = compareOwlLineage(before, after);
    expect(impact.lost).toEqual([]);
    expect(impact.changed).toContainEqual(fact(after, x, "urn:link", z));
    expect(compareOwlLineage(before, before)).toEqual({ lost: [], gained: [], changed: [] });
  });

  it("compares ordered list structures modulo local blank renaming, but replays exact graph labels", () => {
    const source = (prefix: string) => [q(y, a, x), q(y, b, z), q("_:" + prefix, inverse, a),
      ...path(e, ["_:" + prefix, b], prefix)];
    const old = deriveOwlLineage(source("l"));
    const changed = [...source("r"), q("_:unrelated", first, v)];
    expect(compareOwlLineage(old, deriveOwlLineage(changed))).toEqual({ lost: [], gained: [], changed: [] });
    expect(verifyOwlLineage(source("r"), old)).toBe(false);
    const two = deriveOwlLineage([...source("l"), ...source("r")]);
    expect(compareOwlLineage(old, two).changed).toEqual([fact(two, x, e, z)]);
  });

  it("rejects missing, forged, extra and reordered evidence including literal metadata", () => {
    const input = [...rows, text(x, d, "metadata", "en")];
    const r = deriveOwlLineage(input);
    expect(verifyOwlLineage([...rows, text(x, d, "metadata", "fr")], r)).toBe(false);
    expect(verifyOwlLineage(input.map(t => ({ ...t, graph: node("urn:other") })), r)).toBe(false);
    expect(verifyOwlLineage(input, { ...r, extra: true })).toBe(false);
    expect(verifyOwlLineage(input, { ...r, toJSON: () => r })).toBe(false);
    for (const mutate of [
      (f: OwlLineage["facts"][number]) => f.derivations.pop(),
      (f: OwlLineage["facts"][number]) => f.derivations[0].premises.reverse(),
      (f: OwlLineage["facts"][number]) => f.derivations[0].schema.pop(),
      (f: OwlLineage["facts"][number]) => { f.depth++; },
    ]) {
      const edited = structuredClone(r);
      mutate(fact(edited, x, "urn:link", z));
      expect(verifyOwlLineage(input, edited)).toBe(false);
    }
  });
});

describe("fail-closed profile limits", () => {
  it("refuses malformed, cyclic, ambiguous or unsupported chain declarations", () => {
    const good = path(c, [a, b]);
    for (const input of [
      path(c, []), path(c, [a]), path(c, Array(9).fill(a)), good.slice(0, -1),
      [...good.slice(0, -1), q("_:h1", rest, "_:h0")], [...good, text("_:h0", first, "literal")],
      [...good, q("_:h0", rest, nil)], [...good, q(nil, first, x)], path(c, ["_:expr", a]),
      [...path(c, ["_:expr", a]), q("_:expr", inverse, a), q("_:expr", inverse, b)],
    ]) expect(() => deriveOwlLineage(input)).toThrow(/OWL lineage/);
    expect(() => deriveOwlLineage([...good, text("_:other", first, "a")])).not.toThrow();
  });

  it("warns about unsupported OWL operators without inventing inferences", () => {
    const input=[q(x,owl+"sameAs",y),q(y,a,z),q(a,type,owl+"FunctionalProperty")];
    const report=deriveOwlLineage(input);
    expect(report.profileWarnings).toEqual([
      "Unsupported OWL declaration: "+owl+"FunctionalProperty",
      "Unsupported OWL predicate: "+owl+"sameAs",
    ]);
    expect(fact(report,x,a,z)).toBeUndefined();
    expect(verifyOwlLineage(input,report)).toBe(true);
    expect(verifyOwlLineage(input,{...report,profileWarnings:[]})).toBe(false);
  });
  it("rejects mixed graphs, malformed terms, unsafe option values and all budget overruns", () => {
    expect(() => deriveOwlLineage([q(x, a, y), { ...q(y, a, z), graph: node(a) }])).toThrow(/one graph/);
    expect(() => deriveOwlLineage([q(x, "_:predicate", z)])).toThrow(/IRI/);
    expect(() => deriveOwlLineage([q("relative", a, z)])).toThrow(/IRI/);
    expect(() => deriveOwlLineage([text(x, inverse, "bad")])).toThrow(/literal/);
    expect(() => deriveOwlLineage([text(x, b, "too long".repeat(9000))])).toThrow(/literal/);
    expect(() => deriveOwlLineage(rows, { maxDepth: Infinity })).toThrow(/invalid/);
    expect(() => deriveOwlLineage(rows, { maxFacts: 50_000 })).toThrow(/invalid/);
    for (const options of [{ maxDepth: 2 }, { maxFacts: rows.length }, { maxSteps: 1 }, { maxDerivations: 2 }]) {
      expect(() => deriveOwlLineage(rows, options)).toThrow(/exceeded/);
      expect(verifyOwlLineage(rows, deriveOwlLineage(rows), options)).toBe(false);
    }
    expect(() => deriveOwlLineage(Array(20_001).fill(q(x, a, y)))).toThrow(/20,000/);
  });
});
