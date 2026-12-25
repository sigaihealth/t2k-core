import { describe, expect, it } from "vitest";
import Ajv from "ajv";
import { compileOntologyPackSet } from "../compiler.js";
import {
  analyzeGraphGenerationCapabilities, compileGraphFunction, computeGraphEvaluationSuiteHash, evaluateGraphFunction,
  executeGraphFunction, generateGraphFunction, GRAPH_GENERATION_DISTINCT_INSTRUCTIONS, GRAPH_GENERATION_INSTRUCTIONS,
  GRAPH_GENERATION_REQUIRED_LINK_INSTRUCTIONS, GRAPH_SYNTHESIS_CAPABILITIES, graphGenerationInstructions,
  graphGenerationProgramSchema, type GraphFunctionDefinition, type GraphGenerationContract, type ReasoningGraphSnapshot,
} from "../reasoning.js";
import { ontology, makeFunction, makeGraph, makeSuite, refs } from "../../../../examples/harborlight-reasoning/fixtures.mjs";

const hash = compileOntologyPackSet(ontology).resolutionHash;
const compile = (definition: GraphFunctionDefinition) => compileGraphFunction({ definition, ontology });
/** The dispatch example: job -> routes -> crews -> eligible -> options. */
function definition(...required: string[]): GraphFunctionDefinition {
  const program = makeFunction(hash);
  for (const step of program.steps) if (required.includes(step.id)) step.required = true;
  return program;
}
function run(snapshot: ReasoningGraphSnapshot, program: GraphFunctionDefinition) {
  return executeGraphFunction({ compiled: compile(program), graph: snapshot, arguments: { jobId: "job-1" },
    context: { graphKey: snapshot.graphKey, asOf: snapshot.asOf } });
}
function graph(edit: (claims: any[]) => any[] | void = () => undefined): ReasoningGraphSnapshot {
  const snapshot = makeGraph(hash);
  snapshot.claims = edit(snapshot.claims) ?? snapshot.claims;
  return snapshot;
}
const without = (claimId: string) => graph((claims) => claims.filter((claim) => claim.claimId !== claimId));
const link = (claims: any[], claimId: string) => claims.find((claim) => claim.claimId === claimId);
const missing = (stepId: string, entityId: string, predicateRef: string) => ({
  code: "missing_required_link", message: "The function requires this link, but the entity has no current one.", stepId, entityId, predicateRef,
});

describe("required links", () => {
  it("stops at a missing link that would otherwise leave a complete, empty answer", () => {
    const snapshot = makeGraph(hash, "empty_routes");
    expect(run(snapshot, definition())).toMatchObject({ status: "complete", value: [], issues: [] });
    expect(run(snapshot, definition("routes"))).toMatchObject({
      status: "needs_review", value: null, supportingClaimIds: [], derivations: [],
      issues: [missing("routes", "job-1", refs.jobRoute)],
    });
  });

  it("names every entity without the link, even when others lead to an answer", () => {
    expect(run(without("route-b.crew-b"), definition())).toMatchObject({ status: "complete", issues: [] });
    const result = run(graph((claims) => claims.filter((claim) => !["route-b.crew-b", "route-c.crew-c"].includes(claim.claimId))), definition("crews"));
    expect(result.status).toBe("needs_review");
    expect(result.value).toBeNull();
    expect(result.issues).toEqual([missing("crews", "route-b", refs.routeCrew), missing("crews", "route-c", refs.routeCrew)]);
  });

  it.each([
    ["retracted", (claim: any) => { claim.status = "retracted"; }],
    ["expired", (claim: any) => { claim.validUntil = "2026-09-05T11:59:59Z"; }],
    ["not yet valid", (claim: any) => { claim.validFrom = "2026-09-05T12:00:01Z"; }],
    ["observed later", (claim: any) => { claim.observedAt = "2026-09-05T12:00:01Z"; }],
  ])("does not count a link that is %s", (_label, edit) => {
    const result = run(graph((claims) => { edit(link(claims, "route-b.crew-b")); }), definition("crews"));
    expect(result.issues).toEqual([missing("crews", "route-b", refs.routeCrew)]);
    expect(result.evidence.map((entry) => entry.claimId)).toContain("route-b.crew-b");
  });

  it("does not count a link that an accepted negative claim rules out", () => {
    const result = run(graph((claims) => { link(claims, "route-b.crew-b").polarity = "negative"; }), definition("crews"));
    expect(result.issues).toEqual([missing("crews", "route-b", refs.routeCrew)]);
    expect(result.exclusions).toContainEqual(expect.objectContaining({ stepId: "crews", claimIds: ["route-b.crew-b"] }));
  });

  it.each([
    ["proposed", "missing_accepted_evidence", (claim: any) => { claim.status = "proposed"; }],
    ["disputed", "conflicting_evidence", (claim: any) => { claim.status = "disputed"; }],
    ["stale", "stale_evidence", (claim: any) => { claim.observedAt = "2026-09-04T12:00:00Z"; }],
    ["unsourced", "missing_locator", (claim: any) => { claim.evidence = []; }],
  ])("reports a %s link by its own problem and not as missing", (_label, code, edit) => {
    // Crew A passes the filter, so its unresolved link stays in the result.
    const passing = graph((claims) => { edit(link(claims, "route-a.crew-a")); });
    const required = run(passing, definition("routes", "crews"));
    expect(required.issues.map((issue) => issue.code)).toEqual([code]);
    expect(required.issues).toEqual(run(passing, definition()).issues);
    // Crew C fails the filter, which removes its row. The required link is still not established.
    const failing = graph((claims) => { edit(link(claims, "route-c.crew-c")); });
    expect(run(failing, definition())).toMatchObject({ status: "complete", issues: [] });
    expect(run(failing, definition("crews"))).toMatchObject({ status: "needs_review", value: null,
      issues: [{ code, stepId: "crews", entityId: "crew-c", predicateRef: refs.routeCrew }] });
  });

  it("reports every unresolved link of an entity without an established one", () => {
    const snapshot = graph((claims) => {
      link(claims, "route-a.crew-a").status = "proposed";
      claims.push({ ...structuredClone(link(claims, "route-a.crew-a")), claimId: "route-a.crew-b", objectId: "crew-b", status: "disputed" });
    });
    expect(run(snapshot, definition("crews")).issues.map((issue) => [issue.code, issue.entityId]))
      .toEqual([["conflicting_evidence", "crew-b"], ["missing_accepted_evidence", "crew-a"]]);
  });

  it("does not count a link that a second claim disputes", () => {
    const snapshot = graph((claims) => {
      claims.push({ ...structuredClone(link(claims, "route-c.crew-c")), claimId: "route-c.crew-c.second", status: "disputed" });
    });
    expect(run(snapshot, definition("crews"))).toMatchObject({ status: "needs_review",
      issues: [{ code: "conflicting_evidence", stepId: "crews", entityId: "crew-c" }] });
  });

  it.each([
    ["stale accepted denial", "conflicting_evidence", (claim: any) => { claim.polarity = "negative"; }],
    ["stale accepted assertion without a source", "missing_locator", (claim: any) => { claim.evidence = []; }],
  ])("does not silently establish a link alongside a current %s", (_label, code, edit) => {
    const snapshot = graph((claims) => {
      const other = { ...structuredClone(link(claims, "route-c.crew-c")), claimId: "route-c.crew-c.earlier", observedAt: "2026-09-04T12:00:00Z" };
      edit(other);
      claims.push(other);
    });
    // Crew C fails the filter after traversal. A current competing claim cannot
    // be silently ignored by a required step merely because its observation is old.
    expect(run(snapshot, definition())).toMatchObject({ status: "complete", issues: [] });
    expect(run(snapshot, definition("crews"))).toMatchObject({ status: "needs_review", value: null,
      issues: [{ code, stepId: "crews", entityId: "crew-c", predicateRef: refs.routeCrew }] });
  });

  it("ignores stale contrary claims once their validity window ends", () => {
    const snapshot = graph((claims) => {
      claims.push({ ...structuredClone(link(claims, "route-c.crew-c")), claimId: "route-c.crew-c.earlier",
        observedAt: "2026-09-04T12:00:00Z", validUntil: "2026-09-05T11:59:59Z", polarity: "negative" });
      claims.push({ ...structuredClone(link(claims, "route-c.crew-c")), claimId: "route-c.crew-c.unsourced",
        observedAt: "2026-09-04T12:00:00Z", validUntil: "2026-09-05T11:59:59Z", evidence: [] });
    });
    expect(run(snapshot, definition("crews"))).toMatchObject({ status: "complete", issues: [] });
  });

  it("also asks for the link of an entity that already has an open question", () => {
    // Without a crew, the row of route B would vanish together with the doubt about route B itself.
    const snapshot = graph((claims) => {
      link(claims, "job-1.route-b").status = "disputed";
      return claims.filter((claim) => claim.claimId !== "route-b.crew-b");
    });
    expect(run(snapshot, definition())).toMatchObject({ status: "complete", issues: [] });
    expect(run(snapshot, definition("crews")).issues).toEqual([missing("crews", "route-b", refs.routeCrew)]);
  });

  it("covers its own step only", () => {
    // Route B loses its crew in a step that requires nothing.
    expect(run(without("route-b.crew-b"), definition("routes"))).toMatchObject({ status: "complete", issues: [] });
    // Crew C exists but does not pass the filter that follows.
    expect(run(graph(), definition("routes", "crews"))).toMatchObject({ status: "complete", value: [{ crewId: "crew-a" }] });
  });

  it("is satisfied by one established link next to an unresolved one", () => {
    const snapshot = graph((claims) => {
      claims.push({ ...structuredClone(link(claims, "route-a.crew-a")), claimId: "route-a.crew-c", objectId: "crew-c", status: "proposed" });
    });
    expect(run(snapshot, definition("crews"))).toMatchObject({ status: "complete", issues: [] });
  });

  it("changes nothing but the function hash when every link exists", () => {
    const { binding, resultHash, ...plain } = run(graph(), definition());
    const { binding: requiredBinding, resultHash: requiredHash, ...required } = run(graph(), definition("routes", "crews"));
    expect(required).toEqual(plain);
    expect(requiredBinding).toEqual({ ...binding, functionHash: expect.not.stringMatching(binding.functionHash) });
    expect(requiredHash).not.toBe(resultHash);
  });

  it("follows an incoming link and asks nothing of a collection without entities", () => {
    const program = definition();
    program.inputs = {};
    program.steps = [
      { id: "crews", op: "lookup", typeRef: refs.crew, as: "crew" },
      { id: "routes", op: "traverse", from: "crews", source: "crew", relation: refs.routeCrew, direction: "incoming", as: "route", required: true },
      { id: "total", op: "aggregate", from: "routes", operation: "count" },
    ];
    program.return = "total"; program.output = { kind: "scalar", valueType: "number" };
    const count = (snapshot: ReasoningGraphSnapshot) => executeGraphFunction({ compiled: compile(program), graph: snapshot,
      arguments: {}, context: { graphKey: snapshot.graphKey, asOf: snapshot.asOf } });
    expect(count(graph())).toMatchObject({ status: "complete", value: 3 });
    // A count over the entities that happen to be linked would be too low without a warning.
    expect(count(without("route-b.crew-b"))).toMatchObject({ status: "needs_review", value: null,
      issues: [missing("routes", "crew-b", refs.routeCrew)] });
    const empty = graph((claims) => claims.filter((claim) => !claim.subjectId.startsWith("crew-") && claim.predicateRef !== refs.routeCrew));
    empty.entities = empty.entities.filter((entity) => entity.typeRef !== refs.crew);
    expect(count(empty)).toMatchObject({ status: "complete", value: 0 });
  });

  it("names the entity that the step starts from, not the one added last", () => {
    const program = definition();
    program.inputs = {};
    program.steps = [
      { id: "routes", op: "lookup", typeRef: refs.route, as: "route" },
      { id: "crews", op: "traverse", from: "routes", source: "route", relation: refs.routeCrew, direction: "outgoing", as: "crew" },
      { id: "jobs", op: "traverse", from: "crews", source: "route", relation: refs.jobRoute, direction: "incoming", as: "job", required: true },
      { id: "total", op: "aggregate", from: "jobs", operation: "count" },
    ];
    program.return = "total"; program.output = { kind: "scalar", valueType: "number" };
    const snapshot = without("job-1.route-b");
    expect(executeGraphFunction({ compiled: compile(program), graph: snapshot, arguments: {},
      context: { graphKey: snapshot.graphKey, asOf: snapshot.asOf } }).issues).toEqual([missing("jobs", "route-b", refs.jobRoute)]);
  });

  it("applies to the entities that earlier conditions leave over, and survives distinct", () => {
    const program = definition();
    program.inputs = {}; program.output = { kind: "rows", fields: { crewId: "string" } };
    program.steps = [
      { id: "crews", op: "lookup", typeRef: refs.crew, as: "crew" },
      { id: "available", op: "filter", from: "crews", all: [
        { left: { binding: "crew", property: refs.crew + ".available" }, operator: "eq", right: { literal: true } }] },
      { id: "routes", op: "traverse", from: "available", source: "crew", relation: refs.routeCrew, direction: "incoming", as: "route", required: true },
      { id: "unique", op: "distinct", from: "routes", binding: "crew" },
      { id: "options", op: "project", from: "unique", fields: { crewId: { entity: "crew" } } },
    ];
    const list = (snapshot: ReasoningGraphSnapshot) => executeGraphFunction({ compiled: compile(program), graph: snapshot,
      arguments: {}, context: { graphKey: snapshot.graphKey, asOf: snapshot.asOf } });
    // Crew C is not available, so its missing route does not matter. Crew B's does.
    expect(list(without("route-c.crew-c"))).toMatchObject({ status: "complete", value: [{ crewId: "crew-a" }, { crewId: "crew-b" }] });
    expect(list(without("route-b.crew-b")).issues).toEqual([missing("routes", "crew-b", refs.routeCrew)]);
  });

  it("accepts only required: true and keeps the hash of functions without it", () => {
    expect(compile(definition()).functionHash).toBe("0a77db8ca42b309e9d6f7cc0fe753eb43b9a9bd941cc27b3e9a6869f9955dc3e");
    for (const value of [false, null, 1, "true"]) {
      const program: any = definition(); program.steps[1].required = value;
      expect(() => compile(program), String(value)).toThrowError(expect.objectContaining({ code: "invalid_contract" }));
    }
    const lookup: any = definition(); lookup.steps[0].required = true;
    expect(() => compile(lookup)).toThrowError(expect.objectContaining({ code: "invalid_contract" }));
  });

  it("can be asserted in an evaluation suite", () => {
    const suite = makeSuite(hash);
    suite.cases.find((item: any) => item.caseId === "test-empty_routes").expected = { status: "needs_review", value: null,
      evidence: { supportingClaimIds: [], consideredClaimIds: [], exclusions: [], rows: [] } };
    const result = evaluateGraphFunction({ candidate: compile(definition("routes")), baseline: compile(definition()), suite,
      expectedSuiteHash: computeGraphEvaluationSuiteHash(suite) });
    expect(result.status).toBe("passed");
    expect(result.baseline!.failures.map((failure) => failure.caseId)).toEqual(["test-empty_routes"]);
  });
});

describe("generation of required links", () => {
  function contract(capabilities: string[]): GraphGenerationContract {
    const { steps: _steps, return: _returned, ...template } = definition();
    return { ontology, template, task: "Return the feasible options. A job without a candidate route needs review.", maximumAttempts: 2,
      requirements: { capabilities, definitionRefs: [], identityConstants: [], ordering: "canonical", multiplicity: "preserve" },
      trainingCases: [{ caseId: "development", graph: graph(), arguments: { jobId: "job-1" }, expected: {
        status: "complete", value: [{ jobId: "job-1", routeId: "route-a", crewId: "crew-a", capacityHours: 4 }],
        evidence: { supportingClaimIds: [], consideredClaimIds: [], exclusions: [], rows: [] },
      }, forbiddenRows: [] }],
    };
  }
  const program = (...required: string[]) => { const { steps, return: returned } = definition(...required); return { steps, return: returned }; };

  it("offers the option and its instructions only when the reviewed contract declares it", () => {
    expect(GRAPH_SYNTHESIS_CAPABILITIES).toContain("required_link");
    const declared = contract(["required_link"]), plain = contract([]);
    expect(analyzeGraphGenerationCapabilities(declared)).toEqual([]);
    const validate = new Ajv({ strict: true }).compile(graphGenerationProgramSchema(declared));
    expect(validate(program("routes")), JSON.stringify(validate.errors)).toBe(true);
    expect(validate(program())).toBe(true);
    const refused: any = program("routes"); refused.steps[1].required = false;
    expect(validate(refused)).toBe(false);
    expect(new Ajv({ strict: true }).compile(graphGenerationProgramSchema(plain))(program("routes"))).toBe(false);
    expect(graphGenerationInstructions(plain.requirements)).toBe(GRAPH_GENERATION_INSTRUCTIONS);
    expect(graphGenerationInstructions(declared.requirements)).toBe(GRAPH_GENERATION_INSTRUCTIONS + "\n" + GRAPH_GENERATION_REQUIRED_LINK_INSTRUCTIONS);
    expect(graphGenerationInstructions({ ...declared.requirements!, capabilities: ["distinct", "required_link"], multiplicity: "distinct" }))
      .toBe([GRAPH_GENERATION_INSTRUCTIONS, GRAPH_GENERATION_DISTINCT_INSTRUCTIONS, GRAPH_GENERATION_REQUIRED_LINK_INSTRUCTIONS].join("\n"));
  });

  it("asks for a repair when the declared option is unused, although the development cases pass", async () => {
    const result = await generateGraphFunction(contract(["required_link"]), async (request) => {
      if (request.attempt === 1) return program();
      expect(request.diagnostics?.samples).toContainEqual(expect.objectContaining({ code: "required_link_mismatch", action: "repair_program" }));
      return program("routes");
    });
    expect(result.attempts.map((attempt) => attempt.status)).toEqual(["training_failed", "ready"]);
    expect(result.attempts[0].training!.passedCases).toBe(1);
    expect(result.definition).toEqual(definition("routes"));
  });

  it("asks for a repair when a provider uses the option without a declaration", async () => {
    const result = await generateGraphFunction(contract([]), async (request) => {
      if (request.attempt === 1) return program("routes");
      expect(request.diagnostics?.samples).toContainEqual(expect.objectContaining({ code: "required_link_mismatch", action: "repair_program" }));
      return program();
    });
    expect(result.attempts.map((attempt) => attempt.status)).toEqual(["training_failed", "ready"]);
    expect(result.definition).toEqual(definition());
  });
});
