// Synthetic, manually labeled review example. Output is the manifest, not its approval.
import { compileOntologyPackSet } from "../../packages/core/dist/compiler.js";
import { ontology, makeFunction, makeSuite } from "../harborlight-reasoning/fixtures.mjs";
const ns = "https://example.org/dispatch/";
const type = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const sub = "http://www.w3.org/2000/01/rdf-schema#subClassOf";
const iri = value => ({ termType: "NamedNode", value });
const row = (s, p, o) => ({ s: ns + s, p, o: ns + o });
const quad = ({ s, p, o }) => ({ subject: iri(s), predicate: iri(p), object: iri(o) });
const baseline = [row("ElectricalCrew", sub, "Crew"), row("Crew", sub, "Contractor"),
  row("crew-a", type, "ElectricalCrew")];
const replacement = [baseline[0], row("Crew", sub, "Worker"), baseline[2], row("crew-a", type, "Crew")];

const hash = compileOntologyPackSet(ontology).resolutionHash;
function side(rdf, changed) {
  const suite = makeSuite(hash);
  const all = new Map(suite.cases.map(item => [item.caseId, item]));
  suite.thresholds = { minimumCases: 3, minimumAccuracy: 1, minimumImprovement: 0 };
  suite.cases = [
    { ...all.get(changed ? "test-more_capacity" : "test-standard"), caseId: "capacity" },
    { ...all.get("test-missing_availability"), caseId: "missing" },
    { ...all.get("test-high_demand"), caseId: "high-demand" },
  ];
  return { rdf: rdf.map(quad), ontology, definition: makeFunction(hash), suite };
}
const manifest = {
  version: "t2k.semantic-ci.v1", reviewId: "synthetic-dispatch-1",
  before: side(baseline, false), after: side(replacement, true),
  expectedDelta: {
    assertedAdded: [row("Crew", sub, "Worker"), row("crew-a", type, "Crew")],
    assertedRemoved: [row("Crew", sub, "Contractor")],
    gained: [row("crew-a", type, "Worker")],
    lost: [row("crew-a", type, "Contractor")],
    changed: [row("crew-a", type, "Crew")],
  },
};
console.log(JSON.stringify(manifest, null, 2));
