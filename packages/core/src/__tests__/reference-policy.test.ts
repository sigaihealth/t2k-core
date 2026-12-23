import { describe, expect, it } from "vitest";

import {
  aggregatePolicyRewards,
  evaluateReferencePolicy,
  evaluateReferenceReplay,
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
        expect.stringContaining("paired improvement interval"),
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
