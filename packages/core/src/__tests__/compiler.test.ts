import { describe, expect, it } from "vitest";

import {
  canonicalJson,
  compileOntologyPackSet,
  satisfiesOntologyVersionRange,
  semanticHash,
} from "../compiler.js";
import {
  parseOntologyPackManifest,
  validateOntologyPackManifest,
} from "../manifest.js";

function manifest(input: {
  ontologyId: string;
  ontologyVersion?: string;
  extends?: Array<{ ontologyId: string; version: string; required: boolean }>;
  contextDimensions?: Array<{
    id: string;
    description: string;
    requirement: string;
    allowedValues: string[];
    sourceRequired: boolean;
  }>;
}) {
  return {
    manifestType: "t2k.ontology-pack",
    manifestVersion: "1.0",
    ontologyVersion: input.ontologyVersion ?? "1.0.0",
    ontologyId: input.ontologyId,
    label: input.ontologyId,
    description: "Test ontology pack",
    packKind: "vertical",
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
    extends: input.extends ?? [],
    contextDimensions: input.contextDimensions ?? [],
    objectTypes: [
      {
        id: "business",
        label: "Business",
        family: "Operating entity",
        nodeKind: "operating-entity",
        identity: ["legal-name"],
        purpose: "Represents a business",
        properties: [
          {
            id: "legal-name",
            valueType: "string",
            required: true,
            description: "Legal name",
            authorityDomain: "identity",
            temporal: false,
          },
        ],
      },
    ],
  };
}

describe("ontology manifest", () => {
  it("normalizes optional collections and learning contracts", () => {
    const parsed = parseOntologyPackManifest(manifest({ ontologyId: "smb" }));

    expect(parsed?.ontologyId).toBe("smb");
    expect(parsed?.decisionTemplates).toEqual([]);
    expect(parsed?.objectTypes[0]?.nodeKind).toBe("operating-entity");
  });

  it("rejects malformed current manifests", () => {
    expect(parseOntologyPackManifest({ manifestType: "t2k.ontology-pack" })).toBeNull();
  });

  it("executes the published schema instead of coercing invalid semantics", () => {
    const invalid = {
      ...manifest({ ontologyId: "smb" }),
      status: "approved",
      objectTypes: [
        {
          ...manifest({ ontologyId: "smb" }).objectTypes[0],
          unexpectedMeaning: true,
        },
      ],
    };

    const validation = validateOntologyPackManifest(invalid);

    expect(validation.valid).toBe(false);
    expect(validation.errors.map((error) => error.path)).toEqual(
      expect.arrayContaining(["/status", "/objectTypes/0"])
    );
    expect(parseOntologyPackManifest(invalid)).toBeNull();
    expect(
      parseOntologyPackManifest(invalid, { allowLegacyT2kSchema: true })
    ).toMatchObject({ ontologyId: "smb", status: "approved" });
  });
});

describe("pack compiler", () => {
  it("allows drafts for authoring but resolves accepted packs only for deployment", () => {
    const accepted = manifest({ ontologyId: "core", ontologyVersion: "1.0.0" });
    const draft = {
      ...manifest({ ontologyId: "core", ontologyVersion: "2.0.0" }),
      status: "draft",
    };

    const authoring = compileOntologyPackSet({
      manifests: [accepted, draft],
      roots: [{ ontologyId: "core", version: "*" }],
      mode: "authoring",
    });
    const deployment = compileOntologyPackSet({
      manifests: [accepted, draft],
      roots: [{ ontologyId: "core", version: "*" }],
      mode: "deployment",
    });
    const backwardCompatibleDefault = compileOntologyPackSet({
      manifests: [accepted, draft],
      roots: [{ ontologyId: "core", version: "*" }],
    });

    expect(authoring).toMatchObject({
      status: "valid",
      mode: "authoring",
      packs: [expect.objectContaining({ ontologyVersion: "2.0.0" })],
    });
    expect(deployment).toMatchObject({
      status: "valid",
      mode: "deployment",
      packs: [expect.objectContaining({ ontologyVersion: "1.0.0" })],
    });
    expect(authoring.resolutionHash).not.toBe(deployment.resolutionHash);
    expect(backwardCompatibleDefault.resolutionHash).toBe(
      authoring.resolutionHash
    );
  });

  it("fails deployment when only an unaccepted compatible pack exists", () => {
    const result = compileOntologyPackSet({
      manifests: [
        {
          ...manifest({ ontologyId: "core", ontologyVersion: "2.0.0" }),
          status: "draft",
        },
      ],
      roots: [{ ontologyId: "core", version: "^2.0.0" }],
      mode: "deployment",
    });

    expect(result.status).toBe("invalid");
    expect(result.packs).toEqual([]);
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "unaccepted_root_pack", level: "error" }),
      ])
    );
  });

  it("fails closed when JavaScript callers bypass the compilation-mode union", () => {
    const accepted = manifest({
      ontologyId: "core",
      ontologyVersion: "1.0.0",
    });
    const draft = {
      ...manifest({ ontologyId: "core", ontologyVersion: "2.0.0" }),
      status: "draft",
    };
    const result = compileOntologyPackSet({
      manifests: [accepted, draft],
      roots: [{ ontologyId: "core", version: "*" }],
      mode: "preview",
    } as unknown as Parameters<typeof compileOntologyPackSet>[0]);

    expect(result).toMatchObject({
      status: "invalid",
      mode: "deployment",
      packs: [expect.objectContaining({ ontologyVersion: "1.0.0" })],
      diagnostics: expect.arrayContaining([
        expect.objectContaining({
          code: "invalid_compilation_mode",
          level: "error",
        }),
      ]),
    });
    expect(result.packs).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ontologyVersion: "2.0.0" }),
      ])
    );
  });

  it("resolves dependency order and produces deterministic hashes", () => {
    const core = manifest({ ontologyId: "core", ontologyVersion: "1.2.0" });
    const smb = manifest({
      ontologyId: "smb",
      extends: [{ ontologyId: "core", version: "^1.0.0", required: true }],
    });
    const input = {
      manifests: [smb, core],
      roots: [{ ontologyId: "smb", version: "1.0.0" }],
    };

    const first = compileOntologyPackSet(input);
    const second = compileOntologyPackSet(input);

    expect(first.status).toBe("valid");
    expect(first.packs.map((pack) => pack.ontologyId)).toEqual(["core", "smb"]);
    expect(first.resolutionHash).toBe(second.resolutionHash);
    expect(first.definitions.length).toBeGreaterThan(2);
  });

  it("backtracks compatible dependency requirements to a single version", () => {
    const core1=manifest({ontologyId:"core",ontologyVersion:"1.0.0"});
    const core2=manifest({ontologyId:"core",ontologyVersion:"1.9.0"});
    const alpha=manifest({ontologyId:"alpha",extends:[{ontologyId:"core",version:"^1.0.0",required:true}]});
    const beta=manifest({ontologyId:"beta",extends:[{ontologyId:"core",version:"1.0.0",required:true}]});
    const input={manifests:[core2,beta,alpha,core1],roots:[{ontologyId:"alpha",version:"*"},{ontologyId:"beta",version:"*"}]};
    const result=compileOntologyPackSet(input);
    expect(result.status).toBe("valid");
    expect(result.packs.filter(p=>p.ontologyId==="core").map(p=>p.ontologyVersion)).toEqual(["1.0.0"]);
    expect(compileOntologyPackSet({...input,roots:[...input.roots].reverse(),manifests:[...input.manifests].reverse()}).resolutionHash).toBe(result.resolutionHash);
    const incompatible=compileOntologyPackSet({...input,roots:[...input.roots,{ontologyId:"core",version:"1.9.0"}]});
    expect(incompatible.status).not.toBe("valid");
    expect(incompatible.diagnostics).toContainEqual(expect.objectContaining({code:"incompatible_dependency_constraints"}));
  });
  it("resolves a valid 60-pack DAG with 285 links without treating edge count as call depth", () => {
    const ids=Array.from({length:60},(_,i)=>`pack-${String(i).padStart(2,"0")}`);
    const packs=ids.map((ontologyId,i)=>manifest({ontologyId,extends:
      ids.slice(Math.max(0,i-5),i).map(id=>({ontologyId:id,version:"1.0.0",required:true}))}));
    expect(packs.reduce((n,p)=>n+p.extends.length,0)).toBe(285);
    const input={manifests:packs,roots:[{ontologyId:ids[59]!,version:"1.0.0"}]};
    const result=compileOntologyPackSet(input);
    expect(result.status,result.diagnostics.map(d=>d.message).join("\n")).toBe("valid");
    expect(result.packs.map(p=>p.ontologyId)).toEqual(ids);
    expect(compileOntologyPackSet({...input,manifests:[...packs].reverse()}).resolutionHash).toBe(result.resolutionHash);
    const cycle={...packs[0]!,extends:[{ontologyId:ids[59]!,version:"1.0.0",required:true}]};
    expect(compileOntologyPackSet({...input,manifests:[cycle,...packs.slice(1)]}).status).toBe("invalid");
  });
  it("canonicalizes equivalent manifest and root ordering", () => {
    const alpha = manifest({ ontologyId: "alpha" });
    const beta = manifest({ ontologyId: "beta" });
    const first = compileOntologyPackSet({
      manifests: [alpha, beta],
      roots: [
        { ontologyId: "beta", version: "1.0.0" },
        { ontologyId: "alpha", version: "1.0.0" },
      ],
    });
    const second = compileOntologyPackSet({
      manifests: [beta, alpha],
      roots: [
        { ontologyId: "alpha", version: "1.0.0" },
        { ontologyId: "beta", version: "1.0.0" },
      ],
    });

    expect(first.resolutionHash).toBe(second.resolutionHash);
    expect(first.packs).toEqual(second.packs);
    expect(first.roots).toEqual(second.roots);
  });

  it("grandfathers only explicitly marked persisted manifests", () => {
    const legacy = {
      ...manifest({ ontologyId: "legacy" }),
      status: "approved",
    };
    const strict = compileOntologyPackSet({
      manifests: [legacy],
      roots: [{ ontologyId: "legacy", version: "1.0.0" }],
    });
    const grandfathered = compileOntologyPackSet({
      manifests: [legacy],
      legacyManifestIndexes: [0],
      roots: [{ ontologyId: "legacy", version: "1.0.0" }],
    });

    expect(strict.status).toBe("invalid");
    expect(grandfathered.status).toBe("valid");
  });

  it("fails closed when required context is absent", () => {
    const result = compileOntologyPackSet({
      manifests: [
        manifest({
          ontologyId: "smb",
          contextDimensions: [
            {
              id: "jurisdiction",
              description: "Operating jurisdiction",
              requirement: "required",
              allowedValues: ["US-CA"],
              sourceRequired: true,
            },
          ],
        }),
      ],
      roots: [{ ontologyId: "smb", version: "1.0.0" }],
    });

    expect(result.status).toBe("invalid");
    expect(result.diagnostics.map((item) => item.code)).toContain(
      "missing_required_context"
    );
  });

  it("keeps specialized object types substitutable with their parents", () => {
    const base = manifest({ ontologyId: "smb" });
    const result = compileOntologyPackSet({
      manifests: [
        {
          ...base,
          objectTypes: [
            ...base.objectTypes,
            {
              id: "branch",
              label: "Branch",
              family: "Operating entity",
              nodeKind: "operating-entity",
              identity: ["branch-id"],
              purpose: "A specialized business branch.",
              specializes: "business",
              properties: [
                {
                  ...base.objectTypes[0].properties[0],
                  valueType: "number",
                  required: false,
                },
              ],
            },
          ],
        },
      ],
      roots: [{ ontologyId: "smb", version: "1.0.0" }],
    });

    expect(result.status).toBe("invalid");
    expect(result.diagnostics.map((item) => item.code)).toEqual(
      expect.arrayContaining([
        "incompatible_property_override",
        "weakened_required_property",
      ])
    );
  });
});

describe("semantic utilities", () => {
  it("canonicalizes object key order", () => {
    expect(canonicalJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
    expect(canonicalJson({ "ä": 2, z: 1 })).toBe('{"z":1,"ä":2}');
    expect(semanticHash({ b: 2, a: 1 })).toBe(semanticHash({ a: 1, b: 2 }));
  });

  it("supports exact, comparator, tilde, and caret ranges", () => {
    expect(satisfiesOntologyVersionRange("1.4.2", "^1.2.0")).toBe(true);
    expect(satisfiesOntologyVersionRange("2.0.0", "^1.2.0")).toBe(false);
    expect(satisfiesOntologyVersionRange("1.4.2", "~1.4.0")).toBe(true);
    expect(satisfiesOntologyVersionRange("1.4.2", ">=1.0.0 <2.0.0")).toBe(true);
    expect(satisfiesOntologyVersionRange("1.4.2-beta.10", "^1.0.0")).toBe(false);
    expect(
      satisfiesOntologyVersionRange("1.4.2-beta.10", ">=1.4.2-beta.2 <1.4.2")
    ).toBe(true);
  });

  it("names a range it cannot read instead of calling the pack missing", () => {
    const compile = (version: string, required = true, packs = ["base"]) =>
      compileOntologyPackSet({
        manifests: [
          ...packs.map((ontologyId) => manifest({ ontologyId, ontologyVersion: "1.4.0" })),
          manifest({ ontologyId: "top", extends: [{ ontologyId: "base", version, required }] }),
        ],
        roots: [{ ontologyId: "top", version: "*" }],
      });
    const found = (result: ReturnType<typeof compile>) =>
      [result.status, ...result.diagnostics.map((item) => `${item.level} ${item.code}`)];

    for (const range of ["1.4.0", "1.4", "=1.4.0", "^1.0.0", "^1.4", "~1.4.0", ">=1.0.0 <2.0.0", " * ", "latest"]) {
      expect([range, ...found(compile(range))]).toEqual([range, "valid"]);
    }
    for (const range of [
      "^1", "~1", "1", "v1.4.0", "1.x", "1.4.x", ">= 1.0.0", ">=1", ">=1.0.0 <2", "1.0.0 <2.0.0", "1.0.0 - 2.0.0",
      "^1.0.0 || ^2.0.0", "^01.0.0", "1.4.0-", "nonsense",
    ]) {
      expect(satisfiesOntologyVersionRange("1.4.0", range)).toBe(false);
      expect([range, ...found(compile(range))]).toEqual([range, "invalid", "error unsupported_version_range"]);
      // An optional dependency still only warns, and the packs that resolve are the same.
      const optional = compile(range, false);
      expect(found(optional)).toEqual(["valid", "warning unsupported_version_range"]);
      expect(optional.packs.map((pack) => pack.ontologyId)).toEqual(["top"]);
    }
    expect(compile("^1").diagnostics[0]).toMatchObject({
      ontologyId: "base",
      message: expect.stringContaining("top@1.0.0 requires base at ^1, but this form of version range is not supported."),
    });
    expect(found(compile("^2.0.0"))).toEqual(["invalid", "error missing_dependency"]);
    expect(found(compile("^2.0.0", false))).toEqual(["valid", "warning missing_optional_dependency"]);
    expect(found(compile("^1.0.0", true, []))).toEqual(["invalid", "error missing_dependency"]);

    const root = compileOntologyPackSet({
      manifests: [manifest({ ontologyId: "base" })],
      roots: [{ ontologyId: "base", version: "1.x" }],
      mode: "deployment",
    });
    expect(root.diagnostics).toMatchObject([
      { level: "error", code: "unsupported_version_range", message: expect.stringContaining("Root resolution requires base at 1.x") },
    ]);
  });
});

describe("governed declarations and resolution", () => {
  const roots = [{ ontologyId: "clinic", version: "*" }];
  const region = {
    id: "jurisdiction", description: "Region",
    requirement: "required", allowedValues: ["WA", "OR"], sourceRequired: true,
  };
  const scoped = manifest({ ontologyId: "clinic", contextDimensions: [region] });
  const pack = manifest({ ontologyId: "clinic" });
  const compile = (manifests: unknown[], contextValues: Record<string, unknown> = {}) =>
    compileOntologyPackSet({ manifests, roots, mode: "deployment", contextValues });

  it("uses legacy migration only when manifestType is absent", () => {
    const { manifestType, ...legacy } = pack;
    expect(parseOntologyPackManifest(legacy)?.dialect).toBe("transferos-legacy");
    expect(compile([legacy]).status).toBe("valid");
    for (const invalid of [null, 0, false, "   ", undefined, " " + manifestType]) {
      const value = { ...pack, manifestType: invalid };
      expect(parseOntologyPackManifest(value)).toBeNull();
      expect(parseOntologyPackManifest(value, { allowLegacyT2kSchema: true })).toBeNull();
      expect(compile([value]).status).toBe("invalid");
    }
    expect(compile([{ ...pack, manifestVersion: "2.0" }]).status).toBe("invalid");
  });

  it("rejects a required guardrail before trimming can discard it", () => {
    const dimension = {
      measureRef: "delay", label: "Delay", direction: "minimize",
      weight: 1, required: true, guardrail: false, unit: "minutes",
      observationWindow: "1d", aggregation: "latest",
      baselineMethod: "explicit", attributionMethod: "direct",
    };
    const withGuardrail = (measureRef: string) => ({
      ...pack,
      decisionTemplates: [{
        id: "schedule", question: "Schedule?", decisionType: "assignment",
        requiredContext: [], requiredFacts: [], objective: "Minimize delay",
        successMeasure: "delay", alternatives: [], criteria: [], policies: [],
        authority: "scheduler", riskLevel: "L1", outcomeMeasures: ["delay"],
        learningContract: {
          mode: "supervised_feedback", stateSchema: {}, actionSchema: {},
          observationSchedule: ["1d"], terminalConditions: [],
          explorationPolicy: {}, safetyConstraints: [], promotionCriteria: {},
          rewardSpec: [dimension, { ...dimension, measureRef, guardrail: true }],
        },
      }],
    });
    const valid = withGuardrail("queue");
    expect(compile([valid]).status).toBe("valid");
    expect(parseOntologyPackManifest(valid)?.decisionTemplates[0].learningContract.rewardSpec)
      .toEqual([dimension, { ...dimension, measureRef: "queue", guardrail: true }]);
    expect(compile([withGuardrail(" delay ")]).status).toBe("invalid");
    const malformed = withGuardrail(" \t ");
    expect(validateOntologyPackManifest(malformed).errors[0].path)
      .toBe("/decisionTemplates/0/learningContract/rewardSpec/1/measureRef");
    expect(parseOntologyPackManifest(malformed)).toBeNull();
    expect(parseOntologyPackManifest(malformed, { allowLegacyT2kSchema: true })).toBeNull();
    expect(compile([malformed])).toMatchObject({ status: "invalid", definitions: [] });
  });

  it("retains the failing declaration path for blank dependencies and constraints", () => {
    for (const [overrides, path] of [
      [{ extends: [{ ontologyId: "missing", required: true, version: " " }] }, "extends.0.version"],
      [{ contextDimensions: [{ ...region, description: " " }] }, "contextDimensions.0.description"],
      [{ contextDimensions: [{ ...region, allowedValues: [" "] }] }, "contextDimensions.0.allowedValues.0"],
    ] as const) {
      const result = compile([{ ...pack, ...overrides }]);
      expect(result.status).toBe("invalid");
      expect(result.diagnostics[0].path).toBe("manifests.0." + path);
    }
  });

  it("requires a known, allowed value and validates every supplied reference", () => {
    const known = { value: "WA", sourceRefs: ["record:1"] };
    expect(compile([scoped], { jurisdiction: known }).status).toBe("valid");
    for (const sourceRefs of [[], [null], [" "], ["record:1", null], Array(1)]) {
      expect(compile([scoped], { jurisdiction: { ...known, sourceRefs } }).status).toBe("invalid");
    }
    for (const value of [undefined, null, " ", "CA", ["WA"], { id: "WA" }, 1]) {
      expect(compile([scoped], { jurisdiction: { ...known, value, state: "known" } }).status)
        .toBe("invalid");
    }
    for (const state of ["verified", "unknown", "withheld", "not_applicable", null]) {
      expect(compile([scoped], { jurisdiction: { ...known, state } }).status).toBe("invalid");
    }
    expect(compile([scoped], { jurisdiction: known, "clinic:jurisdiction": null }).status)
      .toBe("invalid");
  });

  it("retains distinct optional context states without using them to satisfy required facts", () => {
    const optional = { ...pack, contextDimensions: [{ ...region, requirement: "optional" }] };
    for (const state of ["unknown", "withheld", "not_applicable"]) {
      expect(compile([optional], { jurisdiction: { state } }).status).toBe("valid");
      expect(compile([scoped], { jurisdiction: { state } }).status).toBe("invalid");
      expect(compile([optional], { jurisdiction: { state, value: "CA" } }).status).toBe("invalid");
    }
  });

  it("compares constraints across packs independently of provenance and allowed value order", () => {
    const compare = (allowedValues: string[]) => compileOntologyPackSet({
      manifests: [scoped, manifest({
        ontologyId: "intake", contextDimensions: [{ ...region, allowedValues }],
      })],
      roots: [...roots, { ontologyId: "intake", version: "*" }],
      contextValues: { jurisdiction: { value: "WA", sourceRefs: ["doc:1"] } },
    });
    expect(compare(["OR", "WA"]).diagnostics).toEqual([]);
    expect(compare(["WA"]).diagnostics.map((d) => d.code)).toContain("context_requirement_conflict");
  });

  it("rejects duplicate resolved relationships without changing an individual relation key", () => {
    const relation = {
      from: "business", to: "business", property: "parent", cardinality: "many_to_one",
    };
    const alias = {
      ...relation, from: "clinic:business", to: "clinic:business", cardinality: "one_to_many",
    };
    for (const pair of [[relation, alias], [alias, relation]]) {
      const result = compile([{ ...pack, structuralRelationships: pair }]);
      expect(result.status).toBe("invalid");
      expect(result.diagnostics[0].code).toBe("duplicate_definition");
    }
    expect(compile([{ ...pack, structuralRelationships: [relation] }]).definitions
      .map((item) => item.definitionKey)).toContain("clinic:relation:business:parent:business");
  });

  it("rejects ambiguous version spellings and compares large numeric identifiers exactly", () => {
    for (const ontologyVersion of ["01.0.0", "1.01.0", "1.0.01", "1.0.0-beta.01", "1.0.0-beta..2"]) {
      const other = { ...pack, ontologyVersion };
      expect(compile([pack, other]).status).toBe("invalid");
      expect(compile([other, pack]).status).toBe("invalid");
      expect(satisfiesOntologyVersionRange(ontologyVersion, "*")).toBe(false);
    }
    const a = { ...pack, ontologyVersion: "1.0.9007199254740992" };
    const b = { ...pack, ontologyVersion: "1.0.9007199254740993" };
    expect(compile([a, b]).packs[0].ontologyVersion).toBe(b.ontologyVersion);
    expect(compile([a, b]).resolutionHash).toBe(compile([b, a]).resolutionHash);
    expect(satisfiesOntologyVersionRange("1.0.0-beta.9007199254740993", ">1.0.0-beta.9007199254740992")).toBe(true);
    expect(satisfiesOntologyVersionRange("0.1.3", "^0.1.0")).toBe(true);
    expect(satisfiesOntologyVersionRange("0.0.3", "^0.0.1")).toBe(false);
  });
});
