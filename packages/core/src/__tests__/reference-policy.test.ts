import { describe, expect, it } from "vitest";

import {
  aggregatePolicyRewards,
  evaluateReferencePolicy,
  evaluateReferenceReplay,
  type ReferenceReplayEpisode,
} from "../reference-policy.js";

const baseline = {
  referencePolicy: {
    rules: [],
    defaultAction: "hold",
    evaluation: { minimumEpisodes: 1 },
  },
};

const candidate = {
  referencePolicy: {
    rules: [
      {
        all: [{ path: "metrics.margin", operator: "lt", value: 0.2 }],
        action: "raise_price",
      },
    ],
    defaultAction: "hold",
    evaluation: { minimumEpisodes: 1 },
  },
};

describe("reference policy", () => {
  it("selects the first matching rule and otherwise uses the default action", () => {
    expect(
      evaluateReferencePolicy(candidate, { metrics: { margin: 0.18 } })
    ).toBe("raise_price");
    expect(
      evaluateReferencePolicy(candidate, { metrics: { margin: 0.3 } })
    ).toBe("hold");
  });

  it("compares structured values canonically and treats signed zero as equal", () => {
    const structured = {
      referencePolicy: {
        rules: [
          {
            all: [{ path: "payload", operator: "eq", value: { a: 1, b: 2 } }],
            action: "structured_match",
          },
          {
            all: [{ path: "value", operator: "eq", value: 0 }],
            action: "zero_match",
          },
        ],
        defaultAction: "hold",
      },
    };

    expect(evaluateReferencePolicy(structured, { payload: { b: 2, a: 1 } })).toBe(
      "structured_match"
    );
    expect(evaluateReferencePolicy(structured, { value: -0 })).toBe("zero_match");
  });

  it("computes replay status and metrics from held-out episode evidence", () => {
    const result = evaluateReferenceReplay({
      candidateSpecification: candidate,
      baselineSpecification: baseline,
      episodes: [
        {
          episodeId: "episode-1",
          state: { metrics: { margin: 0.18 } },
          loggedAction: "raise_price",
          scalarReward: 0.5,
          learningMode: "supervised_feedback",
          behaviorProbability: null,
          guardrailViolation: false,
        },
        {
          episodeId: "episode-2",
          state: { metrics: { margin: 0.3 } },
          loggedAction: "hold",
          scalarReward: 0.2,
          learningMode: "supervised_feedback",
          behaviorProbability: null,
          guardrailViolation: false,
        },
      ],
    });

    expect(result.status).toBe("needs_review");
    expect(result.candidate.estimatedReward).toBeCloseTo(0.35);
    expect(result.baseline.estimatedReward).toBeCloseTo(0.1);
    expect(result.estimatedImprovement).toBeCloseTo(0.25);
    expect(result.improvementConfidenceLower).toBeLessThan(0);
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining("changed-action pair lacks logged support"),
      ])
    );
    expect(result.actionChanges).toBe(1);
    expect(result.statisticallyWeak).toBe(true);
  });

  it("fails replay when the candidate reproduces a guardrail violation", () => {
    const result = evaluateReferenceReplay({
      candidateSpecification: candidate,
      baselineSpecification: baseline,
      episodes: [
        {
          episodeId: "episode-unsafe",
          state: { metrics: { margin: 0.18 } },
          loggedAction: "raise_price",
          scalarReward: 0.8,
          learningMode: "supervised_feedback",
          behaviorProbability: null,
          guardrailViolation: true,
        },
      ],
    });

    expect(result.status).toBe("failed");
    expect(result.candidate.guardrailViolations).toBe(1);
  });

  it.each(["contextual_bandit", "sequential_rl"] as const)(
    "requires explicit logged probabilities for %s even for JSON input",
    (learningMode) => {
      const episodes = Array.from({ length: 100 }, (_, index) => ({
        episodeId: `episode-${index}`,
        state: { metrics: { margin: 0.18 } },
        loggedAction: index % 4 ? "raise_price" : "hold",
        scalarReward: index % 4 ? 0.4 : 0.55,
        learningMode,
        behaviorProbability: index % 4 ? 0.75 : 0.25,
        guardrailViolation: false,
      }));
      const replay = (input: unknown) => evaluateReferenceReplay({
        candidateSpecification: candidate,
        baselineSpecification: baseline,
        episodes: JSON.parse(JSON.stringify(input)),
      });
      expect(replay(episodes).status).toBe("failed");
      expect(replay(episodes).estimatedImprovement).toBeCloseTo(-0.15);
      for (const value of [null, undefined, 0, 1.1]) {
        const missing = episodes.map((episode) => ({
          ...episode,
          behaviorProbability: value,
        }));
        expect(() => replay(missing)).toThrow(/probability/);
      }
      expect(replay([{ ...episodes[0], behaviorProbability: 1 }]).sampleSize).toBe(1);
      expect(() => replay([{ ...episodes[0], learningMode: undefined }]))
        .toThrow(/learning mode/);
    }
  );

  it("rejects blank, duplicate, and conflicting replay episode IDs", () => {
    const episode = {
      episodeId: "episode-1",
      state: { metrics: { margin: 0.18 } },
      loggedAction: "raise_price",
      scalarReward: 0.5,
      learningMode: "supervised_feedback" as const,
      behaviorProbability: null,
      guardrailViolation: false,
    };

    expect(() =>
      evaluateReferenceReplay({
        candidateSpecification: candidate,
        baselineSpecification: baseline,
        episodes: [{ ...episode, episodeId: "  " }],
      })
    ).toThrow("nonblank episode ID");
    expect(() =>
      evaluateReferenceReplay({
        candidateSpecification: candidate,
        baselineSpecification: baseline,
        episodes: [episode, { ...episode }],
      })
    ).toThrow("is duplicated");
    expect(() =>
      evaluateReferenceReplay({
        candidateSpecification: candidate,
        baselineSpecification: baseline,
        episodes: [episode, { ...episode, scalarReward: -0.5 }],
      })
    ).toThrow("conflicting episode evidence");
  });

  it("rejects unknown policy fields and unsafe state paths", () => {
    expect(() =>
      evaluateReferencePolicy(
        {
          referencePolicy: {
            rules: [],
            defaultAction: "hold",
            secretBehavior: "silently ignored",
          },
        },
        {}
      )
    ).toThrow("unsupported fields");
    expect(() =>
      evaluateReferencePolicy(
        {
          referencePolicy: {
            rules: [
              {
                all: [{ path: "__proto__.polluted", operator: "exists" }],
                action: "raise_price",
              },
            ],
            defaultAction: "hold",
          },
        },
        {}
      )
    ).toThrow("path is unsafe");
    expect(() =>
      evaluateReferencePolicy(
        {
          referencePolicy: {
            rules: [],
            defaultAction: "hold",
            evaluation: { minimumEpisodes: "twenty" },
          },
        },
        {}
      )
    ).toThrow("minimumEpisodes must be a finite number");
  });

  it("does not traverse inherited object properties", () => {
    for (const path of ["toString", "valueOf"]) {
      const inheritedPropertyPolicy = {
        referencePolicy: {
          rules: [
            {
              all: [{ path, operator: "exists" }],
              action: "inherited_match",
            },
          ],
          defaultAction: "hold",
        },
      };

      expect(evaluateReferencePolicy(inheritedPropertyPolicy, {})).toBe("hold");
      expect(
        evaluateReferencePolicy(inheritedPropertyPolicy, { [path]: "own" })
      ).toBe("inherited_match");
    }
  });

  it("does not traverse inherited values through sparse array paths", () => {
    const sparseValues: string[] = [];
    const inheritedArrayPrototype = Object.create(
      Array.prototype
    ) as Record<number, string>;
    inheritedArrayPrototype[0] = "inherited";
    Object.setPrototypeOf(sparseValues, inheritedArrayPrototype);
    const sparsePathPolicy = {
      referencePolicy: {
        rules: [
          {
            all: [{ path: "values.0", operator: "exists" }],
            action: "inherited_match",
          },
        ],
        defaultAction: "hold",
      },
    };

    expect(
      evaluateReferencePolicy(sparsePathPolicy, { values: sparseValues })
    ).toBe("hold");
    sparseValues[0] = "own";
    expect(
      evaluateReferencePolicy(sparsePathPolicy, { values: sparseValues })
    ).toBe("inherited_match");
  });

  it("does not pass a challenger without logged-action coverage", () => {
    const unsupported = {
      referencePolicy: {
        rules: [],
        defaultAction: "new_action",
        evaluation: { minimumEpisodes: 1, minimumCoverage: 0.2 },
      },
    };
    const result = evaluateReferenceReplay({
      candidateSpecification: unsupported,
      baselineSpecification: baseline,
      episodes: [
        {
          episodeId: "episode-no-support",
          state: {},
          loggedAction: "hold",
          scalarReward: -1,
          learningMode: "supervised_feedback",
          behaviorProbability: null,
          guardrailViolation: false,
        },
      ],
    });

    expect(result.estimatedImprovement).toBe(1);
    expect(result.candidate.coverage).toBe(0);
    expect(result.status).toBe("needs_review");
    expect(result.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("does not support promotion")])
    );
  });

  it("blocks a cold-start changed action even when unchanged holds meet global coverage and look profitable", () => {
    const evaluation = {minimumEpisodes:20,minimumImprovement:0.05,minimumCoverage:0.2,confidenceZ:1.96};
    const policy = (action:string) => ({referencePolicy:{
      rules:[{all:[{path:"pressure",operator:"gte",value:0.6}],action}],
      defaultAction:"hold",evaluation,
    }});
    const episodes = [
      ...Array.from({length:10},(_,i)=>({pressure:0.61+i*0.01,loggedAction:"authorize_overtime",scalarReward:-0.2})),
      ...Array.from({length:6},(_,i)=>({pressure:0.72+i*0.01,loggedAction:"rebalance_route",scalarReward:0.4})),
      ...Array.from({length:4},(_,i)=>({pressure:0.21+i*0.03,loggedAction:"hold",scalarReward:0})),
    ].map((e,i)=>({episodeId:"held-"+i,state:{pressure:e.pressure},loggedAction:e.loggedAction,
      scalarReward:e.scalarReward,learningMode:"supervised_feedback" as const,behaviorProbability:.5,guardrailViolation:false}));
    const run = (action:string) => evaluateReferenceReplay({candidateSpecification:policy(action),baselineSpecification:policy("authorize_overtime"),episodes});
    const cold = run("unobserved_action");
    expect(cold.candidate.coverage).toBe(0.2); // all matches are unchanged holds
    expect(cold.improvementConfidenceLower).toBeGreaterThan(0.05); // old global-only gate passed
    expect(cold.status).toBe("needs_review");
    expect(cold.changedActionSupport).toEqual([{
      baselineAction:"authorize_overtime",candidateAction:"unobserved_action",episodeCount:16,
      baselineMatchingEpisodes:10,candidateMatchingEpisodes:0,baselineCoverage:0.625,candidateCoverage:0,sufficient:false,
    }]);
    const stringent={referencePolicy:{...policy("authorize_overtime").referencePolicy,
      evaluation:{...evaluation,minimumEpisodes:100,minimumCoverage:0.7,confidenceZ:3,minimumImprovement:0.2}}};
    const weaker=evaluateReferenceReplay({candidateSpecification:policy("rebalance_route"),baselineSpecification:stringent,episodes});
    expect(weaker.status).toBe("needs_review");
    expect(weaker.minimumEpisodes).toBe(100);
    expect(weaker.minimumCoverage).toBe(0.7);
    const supported=run("rebalance_route");
    expect(supported.status).toBe("passed");
    expect(supported.changedActionSupport).toEqual([{
      baselineAction:"authorize_overtime",candidateAction:"rebalance_route",episodeCount:16,
      baselineMatchingEpisodes:10,candidateMatchingEpisodes:6,baselineCoverage:0.625,candidateCoverage:0.375,sufficient:true,
    }]);
    const adverse=evaluateReferenceReplay({candidateSpecification:policy("rebalance_route"),baselineSpecification:policy("authorize_overtime"),
      episodes:episodes.map(e=>({...e,scalarReward:e.loggedAction==="rebalance_route"?-0.8:e.scalarReward}))});
    expect(adverse.status).toBe("failed");
    const unsafe=evaluateReferenceReplay({candidateSpecification:policy("rebalance_route"),baselineSpecification:policy("authorize_overtime"),
      episodes:episodes.map(e=>({...e,guardrailViolation:e.loggedAction==="rebalance_route"}))});
    expect(unsafe.status).toBe("failed");
  });

  it.each([4, 19, 20, 21])("does not promote statistically weak but otherwise supported replay (%i episodes)", (sampleSize) => {
    const evaluation={minimumEpisodes:4,minimumCoverage:.2,minimumImprovement:.05,confidenceZ:1.96};
    const policy=(action:string)=>({referencePolicy:{rules:[],defaultAction:action,evaluation}});
    const episodes=Array.from({length:sampleSize},(_,i)=>({
      episodeId:"sample-floor:"+i,state:{},loggedAction:i%2?"new":"old",scalarReward:i%2?1:-1,
      behaviorProbability:.5,learningMode:"supervised_feedback" as const,guardrailViolation:false,
    }));
    const replay=evaluateReferenceReplay({baselineSpecification:policy("old"),candidateSpecification:policy("new"),episodes});
    expect(replay.minimumEpisodes).toBe(4); // preserve declared diagnostic threshold
    expect(replay.changedActionSupport[0]?.sufficient).toBe(true);
    expect(replay.improvementConfidenceLower).toBeGreaterThan(.05);
    expect(replay.statisticallyWeak).toBe(sampleSize < 20);
    expect(replay.status).toBe(sampleSize < 20 ? "needs_review" : "passed");
  });

  it("does not borrow support for the same action from a different changed-action pair", () => {
    const evaluation={minimumEpisodes:20,minimumCoverage:0.2,minimumImprovement:0.05,confidenceZ:1.96};
    const b={referencePolicy:{rules:[{all:[{path:"group",operator:"eq",value:"A"}],action:"old_a"}],defaultAction:"old_b",evaluation}};
    const c={referencePolicy:{rules:[],defaultAction:"new",evaluation}};
    const episodes=Array.from({length:20},(_,i)=>({episodeId:"pair-"+i,state:{group:i<10?"A":"B"},
      loggedAction:i<5?"new":i<10?"old_a":"old_b",scalarReward:i<5?1:-1,learningMode:"supervised_feedback" as const,behaviorProbability:.5,guardrailViolation:false}));
    const result=evaluateReferenceReplay({candidateSpecification:c,baselineSpecification:b,episodes});
    expect(result.candidate.coverage).toBe(.25);
    expect(result.status).toBe("needs_review");
    expect(result.changedActionSupport.map(x=>[x.baselineAction,x.candidateMatchingEpisodes,x.sufficient])).toEqual([["old_a",5,true],["old_b",0,false]]);
  });

  describe("chance of the logged action", () => {
    // Of 200 cases with high pressure, a random draw gave "new" in one of four. Low pressure always meant "hold".
    const evaluation = { minimumEpisodes: 20, minimumCoverage: 0.2, minimumImprovement: 0.05, confidenceZ: 1.96 };
    const policy = (action: string) => ({ referencePolicy: {
      rules: [{ all: [{ path: "pressure", operator: "gte", value: 0.6 }], action }], defaultAction: "hold", evaluation,
    } });
    const pilot = (rewards: { old: number; new: number }): ReferenceReplayEpisode[] => [
      ...Array.from({ length: 200 }, (_, index) => {
        const loggedAction = index % 4 ? "old" as const : "new" as const;
        return { episodeId: `drawn-${index}`, state: { pressure: 0.8 }, loggedAction, scalarReward: rewards[loggedAction],
          behaviorProbability: loggedAction === "new" ? 0.25 : 0.75, learningMode: "supervised_feedback" as const, guardrailViolation: false };
      }),
      ...Array.from({ length: 50 }, (_, index) => ({ episodeId: `certain-${index}`, state: { pressure: 0.2 }, loggedAction: "hold",
        scalarReward: 0.1, behaviorProbability: 1, learningMode: "supervised_feedback" as const, guardrailViolation: false })),
    ];
    const run = (episodes: ReferenceReplayEpisode[], candidateAction = "new") => evaluateReferenceReplay({
      candidateSpecification: policy(candidateAction), baselineSpecification: policy("old"), episodes });
    const without = (episodes: ReferenceReplayEpisode[], probability: number | null = null) =>
      episodes.map((episode) => ({ ...episode, behaviorProbability: probability }));
    const warning = (unlogged: number, changed = 200) => expect.stringContaining(
      `In ${unlogged} of ${changed} episodes with a changed action, the logged action has no behavior probability below 1.`);
    const worse = pilot({ old: -0.3, new: -0.4 });
    const better = pilot({ old: 0.3, new: 0.7 });

    it("decides by the logged chance", () => {
      const failed = run(worse), passed = run(better);
      expect(failed.status).toBe("failed");
      expect(failed.estimatedImprovement).toBeCloseTo(-0.08, 10); // -0.1 in four of five cases
      expect(passed.status).toBe("passed");
      expect(passed.estimatedImprovement).toBeCloseTo(0.32, 10); // +0.4 in four of five cases
      expect([...failed.warnings, ...passed.warnings]).toEqual([]);
    });

    it.each([["missing", null], ["1", 1]] as const)("gives no verdict when the chance is %s", (_label, probability) => {
      // Counting how often an action was used instead turns both answers around.
      const wrongPass = run(without(worse, probability)), wrongFail = run(without(better, probability));
      expect(wrongPass.improvementConfidenceLower).toBeGreaterThan(0.05);
      expect(wrongFail.improvementConfidenceUpper).toBeLessThan(0.05);
      for (const result of [wrongPass, wrongFail]) {
        expect(result.status).toBe("needs_review");
        expect(result.warnings).toEqual([warning(200)]);
      }
    });

    it("needs the chance in every changed case, and only there", () => {
      const one = better.map((episode, index) => index ? episode : { ...episode, behaviorProbability: null });
      expect(run(one)).toMatchObject({ status: "needs_review", warnings: [warning(1)] });
      const thirdAction = one.map((episode, index) => index ? episode : { ...episode, loggedAction: "other" });
      expect(run(thirdAction)).toMatchObject({ status: "needs_review", warnings: [warning(1)] });
      const unchanged = better.map((episode) => episode.loggedAction === "hold" ? { ...episode, behaviorProbability: null } : episode);
      expect(run(unchanged)).toEqual(run(better));
    });

    it("still fails a violated guardrail and an unchanged choice without a chance", () => {
      const unsafe = without(better).map((episode, index) => ({ ...episode, guardrailViolation: index === 0 }));
      expect(run(unsafe).status).toBe("failed");
      expect(run(without(better), "old")).toMatchObject({ status: "failed", actionChanges: 0,
        warnings: [expect.stringContaining("no action changes")] });
    });
  });

  it("does not treat missing guardrail labels, logged actions or bandit propensities as safe evidence",()=>{
    const evaluation={minimumEpisodes:20,minimumCoverage:.2,minimumImprovement:0,confidenceZ:1.96};
    const policy=(a:string)=>({referencePolicy:{rules:[],defaultAction:a,evaluation}});
    const episode={episodeId:"one",state:{},loggedAction:"new",scalarReward:1,learningMode:"contextual_bandit" as const,behaviorProbability:.5,guardrailViolation:false};
    const run=(episodes:unknown)=>evaluateReferenceReplay({candidateSpecification:policy("new"),baselineSpecification:policy("old"),episodes:episodes as never});
    for(const invalid of [
      [{...episode,guardrailViolation:undefined}],[{...episode,loggedAction:""}],
      [{...episode,behaviorProbability:undefined}],[{...episode,learningMode:undefined}],
      [episode,episode],
    ])expect(()=>run(invalid)).toThrow();
  });

  it("rejects non-finite confidence calculations from extreme propensities",()=>{
    const evaluation={minimumEpisodes:20,minimumCoverage:.2,minimumImprovement:0,confidenceZ:1.96};
    const policy=(a:string)=>({referencePolicy:{rules:[],defaultAction:a,evaluation}});
    expect(()=>evaluateReferenceReplay({candidateSpecification:policy("new"),baselineSpecification:policy("old"),episodes:[
      {episodeId:"overflow",state:{},loggedAction:"new",scalarReward:1,learningMode:"contextual_bandit",behaviorProbability:Number.MIN_VALUE,guardrailViolation:false}
    ]})).toThrow(/not finite/);
  });

  it("aggregates evaluated rewards by policy version", () => {
    expect(
      aggregatePolicyRewards([
        { policyVersionId: "v1", scalarReward: 0.2, guardrailViolation: false },
        { policyVersionId: "v1", scalarReward: 0.6, guardrailViolation: true },
        { policyVersionId: "v2", scalarReward: 0.7, guardrailViolation: false },
      ])
    ).toEqual([
      expect.objectContaining({
        policyVersionId: "v1",
        episodeCount: 2,
        meanReward: 0.4,
        guardrailViolations: 1,
      }),
      expect.objectContaining({
        policyVersionId: "v2",
        episodeCount: 1,
        meanReward: 0.7,
        guardrailViolations: 0,
      }),
    ]);
  });
});
