import { describe, expect, it } from "vitest";

import {
  evaluateReferenceReward,
  ReferenceRewardError,
} from "../reference-reward.js";
import type { RewardDimensionSpec } from "../types.js";

const completionRate: RewardDimensionSpec = {
  measureRef: "service.on_time_completion_rate",
  label: "On-time completion rate",
  direction: "maximize",
  weight: 1,
  required: true,
  guardrail: false,
  unit: "ratio",
  observationWindow: "7d",
  aggregation: "latest",
  baselineMethod: "explicit",
  attributionMethod: "human_review",
};

describe("reference reward evaluation", () => {
  it.each(["latest", "average", "sum", "maximum", "minimum"] as const)(
    "rejects mismatched units before %s aggregation of observations and baselines",
    (aggregation) => {
      const first = {
        measureRef: completionRate.measureRef,
        observedValue: 0.8,
        baselineValue: 0.4,
        unit: "ratio",
        observationWindow: "7d",
        observedAt: "2026-07-17T00:00:00Z",
      };
      const evaluate = (unit: string | null, declared: string | undefined = "ratio") =>
        evaluateReferenceReward({
          rewardSpec: [{ ...completionRate, aggregation, unit: declared }],
          observations: [
            { ...first, unit },
            { ...first, observedAt: "2026-07-18T00:00:00Z" },
          ],
        });
      expect(evaluate("ratio").lifecycleStatus).toBe("complete");
      expect(evaluate(null).lifecycleStatus).toBe("complete");
      expect(() => evaluate("percent")).toThrow(/unit/);
      expect(() => evaluate(" ")).toThrow(/unit/);
      expect(() => evaluate("ratio", " ")).toThrow(/unit/);
      expect(() => evaluateReferenceReward({
        rewardSpec: [{ ...completionRate, unit: undefined }],
        observations: [first],
      })).toThrow(/unit/);
    }
  );

  it("computes directional reward from observations and a baseline", () => {
    const result = evaluateReferenceReward({
      rewardSpec: [completionRate],
      observations: [
        {
          measureRef: completionRate.measureRef,
          observedValue: 0.8,
          baselineValue: 0.4,
          observationWindow: "7d",
          observedAt: "2026-07-18T00:00:00.000Z",
        },
      ],
    });

    expect(result.lifecycleStatus).toBe("complete");
    expect(result.scalarReward).toBe(1);
    expect(result.evaluationReward).toBe(1);
    expect(result.dimensions[0]).toMatchObject({
      score: 1,
      weightedScore: 1,
      guardrailViolated: false,
      complete: true,
    });
  });

  it("keeps an out-of-range guardrail categorical even if normalized score underflows to zero", () => {
    const range={...completionRate,direction:"range" as const,guardrail:true,minimum:0,maximum:Number.MAX_VALUE,baselineMethod:"none" as const};
    const result=evaluateReferenceReward({rewardSpec:[range],observations:[{
      measureRef:range.measureRef,observedValue:-Number.MIN_VALUE,baselineValue:null,observationWindow:"7d",observedAt:"2026-07-18T00:00:00Z"
    }]});
    expect(Math.abs(result.dimensions[0]!.score!)).toBe(0);
    expect(result.dimensions[0]?.guardrailViolated).toBe(true);
    expect(result.lifecycleStatus).toBe("guardrail_violation");
    expect(result.scalarReward).toBeNull();
    expect(result.evaluationReward).toBe(-1);
  });
  it("rejects overflow rather than returning complete non-finite reward",()=>{
    const aggregated={...completionRate,aggregation:"sum" as const};
    const observation={measureRef:aggregated.measureRef,observedValue:Number.MAX_VALUE,baselineValue:1,observationWindow:"7d",observedAt:"2026-07-18T00:00:00Z"};
    expect(()=>evaluateReferenceReward({rewardSpec:[aggregated],observations:[observation,{...observation,observedAt:"2026-07-19T00:00:00Z"}]})).toThrow(/non-finite aggregated/);
  });
  it("blocks scalarization when a guardrail fails", () => {
    const result = evaluateReferenceReward({
      rewardSpec: [
        completionRate,
        {
          measureRef: "service.customer_impact",
          label: "Customer impact",
          direction: "range",
          weight: 1,
          required: true,
          guardrail: true,
          minimum: 0,
          maximum: 0.1,
          observationWindow: "7d",
          aggregation: "latest",
          baselineMethod: "none",
          attributionMethod: "direct",
        },
      ],
      observations: [
        {
          measureRef: completionRate.measureRef,
          observedValue: 0.8,
          baselineValue: 0.4,
          observationWindow: "7d",
          observedAt: "2026-07-18T00:00:00.000Z",
        },
        {
          measureRef: "service.customer_impact",
          observedValue: 0.2,
          baselineValue: null,
          observationWindow: "7d",
          observedAt: "2026-07-18T00:00:00.000Z",
        },
      ],
    });

    expect(result.lifecycleStatus).toBe("guardrail_violation");
    expect(result.scalarReward).toBeNull();
    expect(result.evaluationReward).toBe(-1);
    expect(result.dimensions[1]?.guardrailViolated).toBe(true);
  });

  it("keeps missing required observations incomplete", () => {
    const result = evaluateReferenceReward({
      rewardSpec: [completionRate],
      observations: [],
    });

    expect(result.lifecycleStatus).toBe("incomplete");
    expect(result.scalarReward).toBeNull();
    expect(result.evaluationReward).toBeNull();
    expect(result.dimensions[0]?.complete).toBe(false);
  });

  it("rejects ambiguous duplicate dimensions", () => {
    expect(() =>
      evaluateReferenceReward({
        rewardSpec: [completionRate, completionRate],
        observations: [],
      })
    ).toThrow(ReferenceRewardError);
  });

  it("aggregates observations and baselines with the same method", () => {
    const result = evaluateReferenceReward({
      rewardSpec: [{ ...completionRate, aggregation: "average" }],
      observations: [
        {
          measureRef: completionRate.measureRef,
          observedValue: 0.6,
          baselineValue: 0.4,
          observationWindow: "7d",
          observedAt: "2026-07-17T00:00:00.000Z",
        },
        {
          measureRef: completionRate.measureRef,
          observedValue: 1,
          baselineValue: 0.6,
          observationWindow: "7d",
          observedAt: "2026-07-18T00:00:00.000Z",
        },
      ],
    });

    expect(result.dimensions[0]).toMatchObject({
      observedValue: 0.8,
      baselineValue: 0.5,
    });
    expect(result.dimensions[0]?.score).toBeCloseTo(0.6);
  });

  it("rejects conflicting latest ties independent of input order", () => {
    const observations = [
      {
        measureRef: completionRate.measureRef,
        observedValue: 0.6,
        baselineValue: 0.4,
        observationWindow: "7d",
        observedAt: "2026-07-18T00:00:00.000Z",
      },
      {
        measureRef: completionRate.measureRef,
        observedValue: 0.9,
        baselineValue: 0.4,
        observationWindow: "7d",
        observedAt: "2026-07-18T00:00:00.000Z",
      },
    ];

    for (const ordered of [observations, [...observations].reverse()]) {
      expect(() =>
        evaluateReferenceReward({ rewardSpec: [completionRate], observations: ordered })
      ).toThrow("conflicting latest observations");
    }
  });

  it("rejects mixed-type observations and baselines for numeric aggregation", () => {
    const average = { ...completionRate, aggregation: "average" as const };
    const numericObservation = {
      measureRef: completionRate.measureRef,
      observedValue: 0.6,
      baselineValue: 0.4,
      observationWindow: "7d",
      observedAt: "2026-07-17T00:00:00.000Z",
    };

    expect(() =>
      evaluateReferenceReward({
        rewardSpec: [average],
        observations: [
          numericObservation,
          {
            ...numericObservation,
            observedValue: "unknown",
            observedAt: "2026-07-18T00:00:00.000Z",
          },
        ],
      })
    ).toThrow("only finite numeric observations");
    expect(() =>
      evaluateReferenceReward({
        rewardSpec: [average],
        observations: [
          numericObservation,
          {
            ...numericObservation,
            baselineValue: null,
            observedAt: "2026-07-18T00:00:00.000Z",
          },
        ],
      })
    ).toThrow("baselines to be all finite numbers or all null");
  });

  it("requires method-specific evidence in strict mode without breaking legacy mode", () => {
    const observation = {
      measureRef: completionRate.measureRef,
      observedValue: 0.8,
      baselineValue: 0.4,
      observationWindow: "7d",
      observedAt: "2026-07-18T00:00:00.000Z",
    };
    const strictMissing = evaluateReferenceReward({
      rewardSpec: [completionRate],
      observations: [observation],
      evidenceMode: "strict",
    });
    const strictComplete = evaluateReferenceReward({
      rewardSpec: [completionRate],
      observations: [
        {
          ...observation,
          provenance: { humanReviewRef: "review:2026-07-18" },
        },
      ],
      evidenceMode: "strict",
    });

    expect(strictMissing).toMatchObject({
      lifecycleStatus: "incomplete",
      dimensions: [
        expect.objectContaining({
          complete: false,
          explanation: expect.stringContaining("human_review attribution"),
        }),
      ],
    });
    expect(strictComplete.lifecycleStatus).toBe("complete");
    expect(
      evaluateReferenceReward({
        rewardSpec: [completionRate],
        observations: [observation],
      }).lifecycleStatus
    ).toBe("complete");
  });

  it("rejects observations with invalid timestamps", () => {
    expect(() =>
      evaluateReferenceReward({
        rewardSpec: [completionRate],
        observations: [
          {
            measureRef: completionRate.measureRef,
            observedValue: 0.8,
            baselineValue: 0.4,
            observationWindow: "7d",
            observedAt: "not-a-date",
          },
        ],
      })
    ).toThrow(ReferenceRewardError);
  });

  it("rejects impossible dates and timestamps without an explicit offset", () => {
    for (const observedAt of [
      "2026-02-30T00:00:00Z",
      "2026-08-30T00:00:00",
    ]) {
      expect(() =>
        evaluateReferenceReward({
          rewardSpec: [completionRate],
          observations: [
            {
              measureRef: completionRate.measureRef,
              observedValue: 0.8,
              baselineValue: 0.4,
              observationWindow: "7d",
              observedAt,
            },
          ],
        })
      ).toThrow(/explicit UTC offset/);
    }
  });

  it("selects the same latest explicit timestamp in different host timezones", () => {
    const previousTimezone = process.env.TZ;
    const evaluate = () =>
      evaluateReferenceReward({
        rewardSpec: [completionRate],
        observations: [
          {
            measureRef: completionRate.measureRef,
            observedValue: 0.5,
            baselineValue: 1,
            observationWindow: "7d",
            observedAt: "2026-08-30T00:30:00-07:00",
          },
          {
            measureRef: completionRate.measureRef,
            observedValue: 1.5,
            baselineValue: 1,
            observationWindow: "7d",
            observedAt: "2026-08-30T06:00:00Z",
          },
        ],
      });
    try {
      process.env.TZ = "UTC";
      const utc = evaluate();
      process.env.TZ = "America/Los_Angeles";
      const pacific = evaluate();
      expect(utc).toEqual(pacific);
      expect(utc.dimensions[0]?.observedValue).toBe(0.5);
    } finally {
      if (previousTimezone === undefined) delete process.env.TZ;
      else process.env.TZ = previousTimezone;
    }
  });

  it("rejects malformed runtime reward contracts", () => {
    expect(() =>
      evaluateReferenceReward({
        rewardSpec: [
          {
            ...completionRate,
            direction: "sideways",
          } as unknown as RewardDimensionSpec,
        ],
        observations: [],
      })
    ).toThrow("direction is unsupported");
  });
});
