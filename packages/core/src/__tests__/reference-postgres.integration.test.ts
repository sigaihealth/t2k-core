import { Pool, types } from "pg";
import { semanticHash } from "../compiler.js";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  computeReferenceReconciliationExecutionReceiptDigest,
  computeReferenceReconciliationProposalHash,
  PostgresReferenceLifecycle,
  ReferenceLifecycleConflictError,
  ReferenceLifecycleValidationError,
  type ReferenceLifecycleActor,
  type ReferencePolicyVersionRecord,
} from "../reference-postgres.js";
import type { DecisionLearningContract, RewardDimensionSpec } from "../types.js";

const databaseUrl = process.env.T2K_TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe.sequential : describe.skip;

const proposer: ReferenceLifecycleActor = {
  actorType: "agent",
  actorId: "agent:policy-builder",
};
const reviewer: ReferenceLifecycleActor = {
  actorType: "human",
  actorId: "human:reviewer",
};
const evaluator: ReferenceLifecycleActor = {
  actorType: "human",
  actorId: "human:evaluator",
};
const promoter: ReferenceLifecycleActor = {
  actorType: "human",
  actorId: "human:promoter",
};
const rollbackReviewer: ReferenceLifecycleActor = {
  actorType: "human",
  actorId: "human:rollback-reviewer",
};
const reactivationReviewer: ReferenceLifecycleActor = {
  actorType: "human",
  actorId: "human:reactivation-reviewer",
};
const rewardEngine: ReferenceLifecycleActor = {
  actorType: "system",
  actorId: "system:reward-engine",
};

const rewardSpec: RewardDimensionSpec[] = [
  {
    measureRef: "harborlight.on_time_completion_rate",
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
  },
  {
    measureRef: "harborlight.crew_load_ratio",
    label: "Crew load ratio",
    direction: "range",
    weight: 1,
    required: false,
    guardrail: true,
    unit: "ratio",
    minimum: 0,
    maximum: 0.8,
    observationWindow: "7d",
    aggregation: "latest",
    baselineMethod: "none",
    attributionMethod: "direct",
  },
];

const learningContract: DecisionLearningContract = {
  mode: "supervised_feedback",
  stateSchema: { type: "object", required: ["facts.0.objectValue"] },
  actionSchema: {
    type: "string",
    enum: ["hold", "authorize_overtime", "rebalance_route"],
  },
  rewardSpec,
  observationSchedule: ["7d"],
  terminalConditions: ["observation_complete"],
  explorationPolicy: { mode: "randomized_pilot", probabilityPerAction: 0.5 },
  safetyConstraints: ["reversible_external_effect"],
  promotionCriteria: {
    minimumEpisodes: 20,
    minimumImprovement: 0.05,
    minimumCoverage: 0.2,
  },
};

const evaluation = {
  minimumEpisodes: 20,
  minimumImprovement: 0.05,
  confidenceZ: 1.96,
  minimumCoverage: 0.2,
};

// Under high pressure the pilot follows a random draw that the state records.
// The policies that replay compares must not read that draw.
const behaviorSpecification = {
  referencePolicy: {
    rules: ["authorize_overtime", "rebalance_route"].map((action) => ({
      all: [
        { path: "facts.0.objectValue", operator: "gte", value: 0.6 },
        { path: "pilotDraw", operator: "eq", value: action },
      ],
      action,
    })),
    defaultAction: "hold",
    evaluation,
  },
};

const baselineSpecification = {
  referencePolicy: {
    rules: [
      {
        all: [{ path: "facts.0.objectValue", operator: "gte", value: 0.6 }],
        action: "authorize_overtime",
      },
    ],
    defaultAction: "hold",
    evaluation,
  },
};

const candidateSpecification = {
  referencePolicy: {
    rules: [
      {
        all: [{ path: "facts.0.objectValue", operator: "gte", value: 0.6 }],
        action: "rebalance_route",
      },
    ],
    defaultAction: "hold",
    evaluation,
  },
};

interface EpisodeFixture {
  cohort: "training" | "holdout" | "unlogged";
  queuePressure: number;
  expectedAction: "hold" | "authorize_overtime" | "rebalance_route";
  observedRate: number;
  baselineRate: number;
}

const behaviorFixtures: EpisodeFixture[] = [
  { cohort: "training", queuePressure: 0.82, expectedAction: "rebalance_route", observedRate: 0.72, baselineRate: 0.4 },
  { cohort: "training", queuePressure: 0.74, expectedAction: "rebalance_route", observedRate: 0.68, baselineRate: 0.4 },
  ...Array.from({ length: 6 }, (_, index) => ({
    cohort: "holdout" as const,
    queuePressure: 0.72 + index * 0.01,
    expectedAction: "rebalance_route" as const,
    observedRate: 0.8,
    baselineRate: 0.4,
  })),
  ...Array.from({ length: 10 }, (_, index) => ({
    cohort: "holdout" as const,
    queuePressure: 0.61 + index * 0.01,
    expectedAction: "authorize_overtime" as const,
    observedRate: 0.2,
    baselineRate: 0.4,
  })),
];

const baselineFixtures: EpisodeFixture[] = [
  { cohort: "training", queuePressure: 0.31, expectedAction: "hold", observedRate: 0.4, baselineRate: 0.4 },
  { cohort: "training", queuePressure: 0.22, expectedAction: "hold", observedRate: 0.42, baselineRate: 0.4 },
  ...Array.from({ length: 4 }, (_, index) => ({
    cohort: "holdout" as const,
    queuePressure: 0.21 + index * 0.03,
    expectedAction: "hold" as const,
    observedRate: 0.4,
    baselineRate: 0.4,
  })),
];

describePostgres("Postgres reference lifecycle", () => {
  let pool: Pool;
  let lifecycle: PostgresReferenceLifecycle;
  let baselineVersion: ReferencePolicyVersionRecord;
  const trainingEpisodeIds: string[] = [];
  const holdoutEpisodeIds: string[] = [];

  async function expectAcceptanceActivationIndexes() {
    const result = await pool.query<{
      index_name: string;
      is_unique: boolean;
      predicate: string | null;
    }>(
      `SELECT index_relations.relname AS index_name,
              indexes.indisunique AS is_unique,
              pg_get_expr(indexes.indpred, indexes.indrelid) AS predicate
       FROM pg_index AS indexes
       INNER JOIN pg_class AS index_relations
         ON index_relations.oid = indexes.indexrelid
       INNER JOIN pg_class AS table_relations
         ON table_relations.oid = indexes.indrelid
       INNER JOIN pg_namespace AS namespaces
         ON namespaces.oid = table_relations.relnamespace
       WHERE namespaces.nspname = 't2k_reference'
         AND table_relations.relname = 'reconciliation_activations'
         AND index_relations.relname = ANY($1::text[])
       ORDER BY index_relations.relname`,
      [[
        "t2k_reference_reconciliation_acceptance_proposal_uq",
        "t2k_reference_reconciliation_acceptance_revision_uq",
      ]]
    );
    expect(result.rows).toEqual([
      {
        index_name: "t2k_reference_reconciliation_acceptance_proposal_uq",
        is_unique: true,
        predicate: "(activation_type = 'acceptance'::text)",
      },
      {
        index_name: "t2k_reference_reconciliation_acceptance_revision_uq",
        is_unique: true,
        predicate: "(activation_type = 'acceptance'::text)",
      },
    ]);
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl, max: 5 });
    await pool.query("DROP SCHEMA IF EXISTS t2k_reference CASCADE");
    await pool.query("CREATE SCHEMA t2k_reference");
    await pool.query(
      `CREATE TABLE t2k_reference.schema_migrations (
         version INTEGER PRIMARY KEY,
         applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
       )`
    );
    await pool.query(
      "INSERT INTO t2k_reference.schema_migrations(version) VALUES (1)"
    );
    lifecycle = new PostgresReferenceLifecycle({ pool });
    expect(await Promise.all([lifecycle.migrate(), lifecycle.migrate()])).toEqual([
      3, 3,
    ]);
    expect(
      (
        await pool.query<{ version: number }>(
          "SELECT version FROM t2k_reference.schema_migrations ORDER BY version"
        )
      ).rows.map(({ version }) => version)
    ).toEqual([1, 3]);
    await expectAcceptanceActivationIndexes();
    expect(await lifecycle.migrate()).toBe(3);
    await expectAcceptanceActivationIndexes();
  });

  afterAll(async () => {
    await pool?.end();
  });

  async function createVersion(
    version: string,
    specification: typeof behaviorSpecification | typeof candidateSpecification,
    parentVersionId?: string
  ) {
    const proposed = await lifecycle.createPolicyVersion(
      "harborlight-dispatch",
      {
        policyVersion: version,
        learningMode: "supervised_feedback",
        specification,
        rewardSpec,
        parentVersionId,
        rationale: `Synthetic reference policy ${version}.`,
      },
      proposer
    );
    await expect(
      lifecycle.acceptPolicyVersion(
        "harborlight-dispatch",
        version,
        "Self-review must fail.",
        { actorType: "human", actorId: proposer.actorId }
      )
    ).rejects.toBeInstanceOf(ReferenceLifecycleConflictError);
    return lifecycle.acceptPolicyVersion(
      "harborlight-dispatch",
      version,
      "An independent human accepted the deterministic rule set.",
      reviewer
    );
  }

  async function persistEpisode(fixture: EpisodeFixture, index: number) {
    const key = `${fixture.cohort}-${String(index + 1).padStart(2, "0")}`;
    const drawn = fixture.cohort !== "unlogged" && fixture.queuePressure >= 0.6;
    const context = await lifecycle.createDecisionContext(
      {
        contextKey: `context:${key}`,
        question: "How should Harborlight respond to dispatch pressure?",
        decisionType: "operations.dispatch_overflow",
        stateSnapshot: {
          facts: [{ objectValue: fixture.queuePressure }],
          ...(drawn ? { pilotDraw: fixture.expectedAction } : {}),
        },
        objective: { maximize: "harborlight.on_time_completion_rate" },
        constraints: ["Actions must be reversible."],
        requiredAuthority: { role: "dispatch_owner" },
        learningContract,
      },
      proposer
    );
    const recommendation = await lifecycle.recommend(
      context.contextKey,
      {
        recommendationKey: `recommendation:${key}`,
        ...(drawn ? { behaviorProbability: 0.5 } : {}),
        rationale: "Execute the frozen behavior policy over the accepted state.",
      },
      proposer
    );
    expect(recommendation.proposedAction).toBe(fixture.expectedAction);
    if (index === 0) {
      await expect(
        lifecycle.authorizeRecommendation(
          recommendation.id,
          { rationale: "Self-authorization must fail." },
          { actorType: "human", actorId: proposer.actorId }
        )
      ).rejects.toBeInstanceOf(ReferenceLifecycleConflictError);
    }
    const authorization = await lifecycle.authorizeRecommendation(
      recommendation.id,
      { rationale: "The dispatch owner authorizes this reversible synthetic action." },
      reviewer
    );
    if (index === 0) {
      await expect(lifecycle.openEpisode({
        episodeKey: `episode:invalid:${key}`, contextKey: context.contextKey,
        authorizedDecisionId: authorization.id, externalEffect:false,
      },proposer)).rejects.toBeInstanceOf(ReferenceLifecycleValidationError);
      await expect(lifecycle.authorizeRecommendation("not-a-uuid", {rationale:"Invalid id"}, reviewer))
        .rejects.toBeInstanceOf(ReferenceLifecycleValidationError);
    }
    const episode = await lifecycle.openEpisode(
      {
        episodeKey: `episode:${key}`,
        contextKey: context.contextKey,
        authorizedDecisionId: authorization.id,
        externalEffect: true,
      },
      proposer
    );
    expect(episode.policyVersionId).toBe(context.policyVersionId);
    if (index === 0) {
      await expect(
        lifecycle.recordExecutionReceipt(
          episode.id,
          {
            receiptKey: `receipt:invalid:${key}`,
            idempotencyKey: `idempotency:invalid:${key}`,
            connectorRef: "synthetic.harborlight.dispatch",
            outcome: "succeeded",
            requestHash: `request:invalid:${key}`,
            responseHash: `response:invalid:${key}`,
            reconciliationStatus: "reconciled",
          },
          proposer
        )
      ).rejects.toBeInstanceOf(ReferenceLifecycleValidationError);
      for (const receivedAt of [
        "2026-02-01T00:00:00",
        "2026-02-30T00:00:00Z",
      ]) {
        await expect(
          lifecycle.recordExecutionReceipt(
            episode.id,
            {
              receiptKey: `receipt:invalid-time:${receivedAt}:${key}`,
              idempotencyKey: `idempotency:invalid-time:${receivedAt}:${key}`,
              connectorRef: "synthetic.harborlight.dispatch",
              outcome: "succeeded",
              requestHash: `request:invalid-time:${key}`,
              responseHash: `response:invalid-time:${key}`,
              rollbackContract: { operation: "restore_prior_dispatch_plan" },
              reconciliationStatus: "reconciled",
              receivedAt,
            },
            proposer
          )
        ).rejects.toBeInstanceOf(ReferenceLifecycleValidationError);
      }
    }
    const receiptInput = {
      receiptKey: `receipt:${key}`,
      idempotencyKey: `idempotency:${key}`,
      connectorRef: "synthetic.harborlight.dispatch",
      externalTransactionId: `dispatch-${key}`,
      outcome: "succeeded" as const,
      requestHash: `request:${key}`,
      responseHash: `response:${key}`,
      response: { applied: true },
      rollbackContract: { operation: "restore_prior_dispatch_plan" },
      reconciliationStatus: "reconciled" as const,
    };
    const receipt = await lifecycle.recordExecutionReceipt(
      episode.id,
      receiptInput,
      proposer
    );
    if (index === 0) {
      const retries = await Promise.all([
        lifecycle.recordExecutionReceipt(episode.id, receiptInput, proposer),
        lifecycle.recordExecutionReceipt(episode.id, receiptInput, proposer),
      ]);
      expect(retries.map((retry) => retry.id)).toEqual([receipt.id, receipt.id]);
      await expect(
        lifecycle.recordExecutionReceipt(
          episode.id,
          { ...receiptInput, responseHash: `different-response:${key}` },
          proposer
        )
      ).rejects.toBeInstanceOf(ReferenceLifecycleConflictError);
      await expect(
        lifecycle.recordObservation(
          episode.id,
          {
            measureRef: rewardSpec[0]!.measureRef,
            observedValue: fixture.observedRate,
            observationWindow: "7d",
            sourceRefs: [`fixture://harborlight/${key}`],
            observedAt: "2026-02-01T00:00:00",
          },
          proposer
        )
      ).rejects.toBeInstanceOf(ReferenceLifecycleValidationError);
      await expect(
        lifecycle.recordObservation(
          episode.id,
          {
            measureRef: rewardSpec[0]!.measureRef,
            observedValue: fixture.observedRate,
            observationWindow: "7d",
            sourceRefs: [`fixture://harborlight/${key}`],
            observedAt: "2026-02-30T00:00:00Z",
          },
          proposer
        )
      ).rejects.toBeInstanceOf(ReferenceLifecycleValidationError);
    }
    const observationInput = {
      measureRef: rewardSpec[0]!.measureRef,
      observedValue: fixture.observedRate,
      baselineValue: fixture.baselineRate,
      unit: "ratio",
      observationWindow: "7d",
      sourceRefs: [`fixture://harborlight/${key}`],
      provenance: { cohort: fixture.cohort, synthetic: true },
      attributionConfidence: 1,
      observedAt: new Date(Date.UTC(2026, 1, index + 1)).toISOString(),
    };
    const observation = await lifecycle.recordObservation(
      episode.id,
      observationInput,
      proposer
    );
    if (index === 0) {
      const retries = await Promise.all([
        lifecycle.recordObservation(episode.id, observationInput, proposer),
        lifecycle.recordObservation(episode.id, observationInput, proposer),
      ]);
      expect(retries.map((retry) => retry.id)).toEqual([
        observation.id,
        observation.id,
      ]);
      expect(
        (
          await pool.query<{ count: string }>(
            `SELECT COUNT(*) AS count
             FROM t2k_reference.episode_observations
             WHERE decision_episode_id = $1 AND measure_ref = $2`,
            [episode.id, observationInput.measureRef]
          )
        ).rows[0]?.count
      ).toBe("1");
    }
    const assessment = await lifecycle.assessReward(
      episode.id,
      {
        assessmentKey: `assessment:${key}`,
        attribution: { method: "deterministic_synthetic_fixture" },
      },
      rewardEngine
    );
    expect(assessment.lifecycleStatus).toBe("complete");
    if (index === 0) {
      const pendingInput = { ...receiptInput, receiptKey:"pending:" + key, idempotencyKey:"pending:" + key,
        outcome:"unknown" as const, reconciliationStatus:"pending" as const };
      const pending = await lifecycle.recordExecutionReceipt(episode.id,pendingInput,proposer);
      await expect(lifecycle.closeEpisode(episode.id,"Not yet",reviewer)).rejects.toThrow(/Every connector receipt/);
      const settlement = {outcome:"succeeded" as const,evidence:{source:"fixture://settlement",observed:true},rationale:"Observed terminal outcome."};
      await expect(lifecycle.settleExecutionReceipt(pending.id,settlement,{actorType:"human",actorId:proposer.actorId.toUpperCase()}))
        .rejects.toBeInstanceOf(ReferenceLifecycleConflictError);
      const settled = await lifecycle.settleExecutionReceipt(pending.id,settlement,reviewer);
      expect(settled).toMatchObject({receiptId:pending.id,outcome:"succeeded"});
      expect(await lifecycle.settleExecutionReceipt(pending.id,settlement,reviewer)).toEqual(settled);
      expect(await lifecycle.getExecutionReceiptSettlement(pending.id)).toEqual(settled);
      await expect(lifecycle.settleExecutionReceipt(pending.id,{...settlement,outcome:"failed"},reviewer)).rejects.toBeInstanceOf(ReferenceLifecycleConflictError);
      expect((await lifecycle.recordExecutionReceipt(episode.id,pendingInput,proposer)).reconciliationStatus).toBe("pending");
    }
    await lifecycle.closeEpisode(
      episode.id,
      "Receipt reconciliation and the seven-day observation are complete.",
      reviewer
    );
    if (index === 0) {
      expect(
        (await lifecycle.recordExecutionReceipt(episode.id, receiptInput, proposer)).id
      ).toBe(receipt.id);
      expect(
        (await lifecycle.recordObservation(episode.id, observationInput, proposer)).id
      ).toBe(observation.id);
    }
    if (fixture.cohort === "training") trainingEpisodeIds.push(episode.id);
    if (fixture.cohort === "holdout") holdoutEpisodeIds.push(episode.id);
    return { episodeId: episode.id, authorizationId: authorization.id, recommendationId: recommendation.id };
  }

  it("serializes migration and refuses a future schema version", async () => {
    expect(
      (
        await pool.query<{ is_nullable: string }>(
          `SELECT is_nullable
           FROM information_schema.columns
           WHERE table_schema = 't2k_reference'
             AND table_name = 'reward_assessments'
             AND column_name = 'observation_set_hash'`
        )
      ).rows
    ).toEqual([{ is_nullable: "YES" }]);

    await pool.query(
      "INSERT INTO t2k_reference.schema_migrations(version) VALUES (4)"
    );
    try {
      await expect(lifecycle.migrate()).rejects.toBeInstanceOf(
        ReferenceLifecycleConflictError
      );
    } finally {
      await pool.query(
        "DELETE FROM t2k_reference.schema_migrations WHERE version = 4"
      );
    }
    expect(await lifecycle.migrate()).toBe(3);

    await pool.query(
      "DROP INDEX t2k_reference.t2k_reference_reconciliation_acceptance_proposal_uq"
    );
    await pool.query(
      `CREATE INDEX t2k_reference_reconciliation_acceptance_proposal_uq
       ON t2k_reference.reconciliation_activations(source_proposal_id)`
    );
    await pool.query(
      "DELETE FROM t2k_reference.schema_migrations WHERE version = 3"
    );
    await expect(lifecycle.migrate()).rejects.toThrow(
      "missing required indexes"
    );
    expect(
      (
        await pool.query(
          "SELECT 1 FROM t2k_reference.schema_migrations WHERE version = 3"
        )
      ).rowCount
    ).toBe(0);
    await pool.query(
      "DROP INDEX t2k_reference.t2k_reference_reconciliation_acceptance_proposal_uq"
    );
    expect(await lifecycle.migrate()).toBe(3);
    await expectAcceptanceActivationIndexes();

    await pool.query(
      `ALTER TABLE t2k_reference.reward_assessments
       ALTER COLUMN observation_set_hash SET NOT NULL`
    );
    expect(await lifecycle.migrate()).toBe(3);
    expect(
      (
        await pool.query<{ is_nullable: string }>(
          `SELECT is_nullable
           FROM information_schema.columns
           WHERE table_schema = 't2k_reference'
             AND table_name = 'reward_assessments'
             AND column_name = 'observation_set_hash'`
        )
      ).rows
    ).toEqual([{ is_nullable: "YES" }]);

    await pool.query(
      "DROP INDEX t2k_reference.t2k_reference_reconciliation_acceptance_revision_uq"
    );
    expect(await lifecycle.migrate()).toBe(3);
    await expectAcceptanceActivationIndexes();

    await pool.query(
      "ALTER TABLE t2k_reference.reward_assessments DROP COLUMN observation_set_hash"
    );
    expect(await lifecycle.migrate()).toBe(3);
    expect(
      (
        await pool.query<{ is_nullable: string }>(
          `SELECT is_nullable
           FROM information_schema.columns
           WHERE table_schema = 't2k_reference'
             AND table_name = 'reward_assessments'
             AND column_name = 'observation_set_hash'`
        )
      ).rows
    ).toEqual([{ is_nullable: "YES" }]);
  });

  it("persists the complete governed loop through promotion and rollback", async () => {
    await lifecycle.createPolicy(
      {
        policyKey: "harborlight-dispatch",
        label: "Harborlight dispatch policy",
        decisionType: "operations.dispatch_overflow",
      },
      proposer
    );

    const behaviorVersion = await createVersion("0.9.0", behaviorSpecification);
    await lifecycle.deployPolicyVersion(
      "harborlight-dispatch",
      behaviorVersion.policyVersion,
      reviewer
    );
    await expect(
      lifecycle.createDecisionContext(
        {
          contextKey: "context:invalid-state-contract",
          question: "Invalid state contract",
          decisionType: "operations.dispatch_overflow",
          stateSnapshot: { facts: [] },
          objective: { maximize: "harborlight.on_time_completion_rate" },
          learningContract,
        },
        proposer
      )
    ).rejects.toThrow("missing required path");
    await expect(
      lifecycle.createDecisionContext(
        {
          contextKey: "context:inherited-state-contract",
          question: "Inherited state must not satisfy the contract",
          decisionType: "operations.dispatch_overflow",
          stateSnapshot: {},
          objective: { maximize: "harborlight.on_time_completion_rate" },
          learningContract: {
            ...learningContract,
            stateSchema: { type: "object", required: ["constructor"] },
          },
        },
        proposer
      )
    ).rejects.toThrow("missing required path constructor");
    const sparseFacts: Array<{ objectValue: number }> = [];
    sparseFacts.length = 1;
    const inheritedArrayPrototype = Object.create(Array.prototype);
    inheritedArrayPrototype[0] = { objectValue: 0.8 };
    Object.setPrototypeOf(sparseFacts, inheritedArrayPrototype);
    await expect(
      lifecycle.createDecisionContext(
        {
          contextKey: "context:sparse-state-contract",
          question: "Sparse inherited state must not satisfy the contract",
          decisionType: "operations.dispatch_overflow",
          stateSnapshot: { facts: sparseFacts },
          objective: { maximize: "harborlight.on_time_completion_rate" },
          learningContract,
        },
        proposer
      )
    ).rejects.toThrow("missing required path facts.0.objectValue");
    await expect(
      lifecycle.createDecisionContext(
        {
          contextKey: "context:invalid-reward-contract",
          question: "Invalid reward contract",
          decisionType: "operations.dispatch_overflow",
          stateSnapshot: { facts: [{ objectValue: 0.8 }] },
          objective: { maximize: "harborlight.on_time_completion_rate" },
          learningContract: {
            ...learningContract,
            rewardSpec: [{ ...rewardSpec[0]!, weight: 2 }, rewardSpec[1]!],
          },
        },
        proposer
      )
    ).rejects.toThrow("rewardSpec must match");
    await expect(
      lifecycle.createDecisionContext(
        {
          contextKey: "context:invalid-action-contract",
          question: "Invalid action contract",
          decisionType: "operations.dispatch_overflow",
          stateSnapshot: { facts: [{ objectValue: 0.8 }] },
          objective: { maximize: "harborlight.on_time_completion_rate" },
          learningContract: {
            ...learningContract,
            actionSchema: { type: "string", enum: ["hold"] },
          },
        },
        proposer
      )
    ).rejects.toThrow("outside the learning contract");
    for (const [index, fixture] of behaviorFixtures.entries()) {
      await persistEpisode(fixture, index);
    }

    baselineVersion = await createVersion(
      "1.0.0",
      baselineSpecification,
      behaviorVersion.id
    );
    await lifecycle.deployPolicyVersion(
      "harborlight-dispatch",
      baselineVersion.policyVersion,
      reviewer
    );
    for (const [index, fixture] of baselineFixtures.entries()) {
      await persistEpisode(fixture, behaviorFixtures.length + index);
    }

    expect(trainingEpisodeIds).toHaveLength(4);
    expect(holdoutEpisodeIds).toHaveLength(20);
    expect(trainingEpisodeIds.some((id) => holdoutEpisodeIds.includes(id))).toBe(
      false
    );

    await expect(
      lifecycle.createCandidate(
        {
          candidateKey: "candidate:weakened-evaluation",
          policyKey: "harborlight-dispatch",
          sourcePolicyVersionId: baselineVersion.id,
          proposedPolicyVersion: "1.0.1",
          proposedSpecification: {
            referencePolicy: {
              ...candidateSpecification.referencePolicy,
              evaluation: { ...evaluation, minimumEpisodes: 1 },
            },
          },
          trainingEpisodeIds,
          rationale: "A proposer must not lower its own evidence threshold.",
        },
        proposer
      )
    ).rejects.toThrow("cannot weaken source gates");
    await expect(
      lifecycle.createCandidate(
        {
          candidateKey: "candidate:non-increasing-version",
          policyKey: "harborlight-dispatch",
          sourcePolicyVersionId: baselineVersion.id,
          proposedPolicyVersion: "0.9.9",
          proposedSpecification: candidateSpecification,
          trainingEpisodeIds,
          rationale: "A candidate must advance its source version.",
        },
        proposer
      )
    ).rejects.toThrow("greater than its source version");
    await expect(
      lifecycle.createCandidate(
        {
          candidateKey: "candidate:changed-reward",
          policyKey: "harborlight-dispatch",
          sourcePolicyVersionId: baselineVersion.id,
          proposedPolicyVersion: "1.0.2",
          proposedSpecification: candidateSpecification,
          proposedRewardSpec: [
            { ...rewardSpec[0]!, weight: 2 },
            rewardSpec[1]!,
          ],
          trainingEpisodeIds,
          rationale: "Historical rewards cannot validate a new reward contract.",
        },
        proposer
      )
    ).rejects.toThrow("changed rewardSpec");

    const candidate = await lifecycle.createCandidate(
      {
        candidateKey: "candidate:harborlight-dispatch:1.1.0",
        policyKey: "harborlight-dispatch",
        sourcePolicyVersionId: baselineVersion.id,
        proposedPolicyVersion: "1.1.0",
        proposedSpecification: candidateSpecification,
        trainingEpisodeIds,
        rationale: "Training evidence supports route rebalancing under pressure.",
      },
      proposer
    );

    await expect(
      lifecycle.evaluateCandidate(
        candidate.id,
        {
          evaluationKey: "replay:self-review",
          holdoutEpisodeIds,
        },
        { actorType: "human", actorId: proposer.actorId }
      )
    ).rejects.toBeInstanceOf(ReferenceLifecycleConflictError);
    await expect(
      lifecycle.evaluateCandidate(
        candidate.id,
        {
          evaluationKey: "replay:overlap",
          holdoutEpisodeIds: [trainingEpisodeIds[0]!, ...holdoutEpisodeIds],
        },
        evaluator
      )
    ).rejects.toBeInstanceOf(ReferenceLifecycleValidationError);

    const replay = await lifecycle.evaluateCandidate(
      candidate.id,
      {
        evaluationKey: "replay:harborlight-dispatch:1.1.0",
        holdoutEpisodeIds,
        evidenceRefs: ["fixture://harborlight/holdout-v1"],
      },
      evaluator
    );
    expect(replay.lifecycleStatus).toBe("passed");
    expect(replay.metrics).toMatchObject({
      method: "inverse_propensity_score",
      sampleSize: 20,
      statisticallyWeak: false,
      actionChanges: 16,
      candidate: { matchingEpisodes: 10, coverage: 0.5, guardrailViolations: 0 },
      baseline: { matchingEpisodes: 14, coverage: 0.7, guardrailViolations: 0 },
    });
    expect(replay.metrics.estimatedImprovement).toBeCloseTo(1.1, 8);
    expect(replay.metrics.improvementConfidenceLower).toBeCloseTo(0.785, 3);

    await expect(
      lifecycle.promoteCandidate(
        candidate.id,
        { reviewRationale: "Evaluator cannot promote." },
        evaluator
      )
    ).rejects.toBeInstanceOf(ReferenceLifecycleConflictError);

    const promoted = await lifecycle.promoteCandidate(
      candidate.id,
      {
        reviewRationale:
          "Independent replay passed with support and a positive confidence bound.",
        deploy: true,
      },
      promoter
    );
    expect(promoted.policyVersion.policyVersion).toBe("1.1.0");
    expect(
      (await lifecycle.getActivePolicy("operations.dispatch_overflow"))?.version.id
    ).toBe(promoted.policyVersion.id);

    await expect(
      lifecycle.rollbackPromotion(
        promoted.promotion.id,
        "The promoter cannot review their own rollback.",
        promoter
      )
    ).rejects.toBeInstanceOf(ReferenceLifecycleConflictError);
    const rollback = await lifecycle.rollbackPromotion(
      promoted.promotion.id,
      "Restore the exact parent after the synthetic rollback exercise.",
      rollbackReviewer
    );
    expect(rollback.lifecycleStatus).toBe("rolled_back");
    expect(
      (await lifecycle.getActivePolicy("operations.dispatch_overflow"))?.version.id
    ).toBe(baselineVersion.id);

    const snapshot = await lifecycle.snapshot();
    expect(snapshot.schemaVersion).toBe(3);
    expect(snapshot.episodes).toHaveLength(24);
    expect(snapshot.eventChain).toMatchObject({ valid: true, invalidSequence: null });
    expect(snapshot.rewardAggregates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ episodeCount: 18, guardrailViolations: 0 }),
        expect.objectContaining({ episodeCount: 6, guardrailViolations: 0 }),
      ])
    );

    expect(snapshot.rewardEvidenceSummaries).toEqual(expect.arrayContaining([
      expect.objectContaining({episodeCount:18, observedRewardCount:18, guardrailViolationCount:0,unknownOutcomeCount:0,confidenceInterval:null}),
      expect.objectContaining({episodeCount:6, observedRewardCount:6, guardrailViolationCount:0,unknownOutcomeCount:0,confidenceInterval:null}),
    ]));

    await expect(
      pool.query(
        "UPDATE t2k_reference.lifecycle_events SET payload = '{}'::jsonb WHERE sequence = 1"
      )
    ).rejects.toThrow("append-only");
  }, 120_000);

  it("reads snapshots and event verification through one repeatable-read client", async () => {
    const queries: string[] = [];
    let connectCount = 0;
    let directQueryCount = 0;
    let releaseCount = 0;
    const trackingPool = {
      connect: async () => {
        connectCount += 1;
        const client = await pool.connect();
        return {
          query: (text: string, values?: unknown[]) => {
            queries.push(text);
            return client.query(text, values);
          },
          release: () => {
            releaseCount += 1;
            client.release();
          },
        };
      },
      query: async () => {
        directQueryCount += 1;
        throw new Error("snapshot bypassed its repeatable-read client");
      },
    } as unknown as Pool;
    const trackedLifecycle = new PostgresReferenceLifecycle({
      pool: trackingPool,
    });

    const snapshot = await trackedLifecycle.snapshot();

    expect(snapshot.eventChain.valid).toBe(true);
    expect(connectCount).toBe(1);
    expect(releaseCount).toBe(1);
    expect(directQueryCount).toBe(0);
    expect(queries[0]).toBe(
      "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"
    );
    expect(queries.at(-1)).toBe("COMMIT");
    expect(
      queries.filter((query) => query.includes("lifecycle_events"))
    ).toHaveLength(1);
  });

  it("persists governed reconciliation lineage and exact rollback", async () => {
    const receiptResult = await pool.query<{ id: string }>(
      `SELECT id
       FROM t2k_reference.execution_receipts
       ORDER BY received_at, id
       LIMIT 1`
    );
    const receiptId = receiptResult.rows[0]?.id;
    expect(receiptId).toBeDefined();
    const alternateReceiptId = receiptId!.replaceAll("-", "").toUpperCase();

    const objectType = "operational_entity";
    const objectKey = "harborlight:dispatch-load";
    const requiredReviewerRole = "canonical_data_steward";
    const mutationRaceContent = {
      entityId: "harborlight:mutation-race",
      classification: "original",
    };
    const mutationRaceEvidence = {
      summary: "Original evidence snapshot.",
      source: { state: "original" },
    };
    const mutationRaceBody = {
      proposalKey: "reconciliation:harborlight:mutation-race:v1",
      objectType,
      objectKey: "harborlight:mutation-race",
      baseRevisionId: null,
      proposedContent: mutationRaceContent,
      evidence: mutationRaceEvidence,
      executionReceiptIds: [] as string[],
      requiredReviewerRole,
      rationale: "Prove immutable capture before the first asynchronous wait.",
    };
    const mutationRaceHash =
      computeReferenceReconciliationProposalHash(mutationRaceBody);
    const heldClients = await Promise.all(
      Array.from({ length: 5 }, () => pool.connect())
    );
    const mutationRacePromise = lifecycle.createReconciliationProposal(
      {
        ...mutationRaceBody,
        idempotencyKey: "reconciliation-proposal:mutation-race:v1",
        proposalHash: mutationRaceHash,
      },
      proposer
    );
    mutationRaceContent.classification = "mutated-after-call";
    mutationRaceEvidence.summary = "Mutated after call.";
    mutationRaceEvidence.source.state = "mutated-after-call";
    for (const client of heldClients) client.release();
    const mutationRaceProposal = await mutationRacePromise;
    expect(mutationRaceProposal.proposedContent).toMatchObject({
      classification: "original",
    });
    expect(mutationRaceProposal.evidence).toEqual({
      summary: "Original evidence snapshot.",
      source: { state: "original" },
    });

    const changedConcurrentBodies = [
      {
        ...mutationRaceBody,
        proposalKey: "reconciliation:harborlight:concurrent:a",
        objectKey: "harborlight:concurrent:a",
        rationale: "Concurrent body A.",
      },
      {
        ...mutationRaceBody,
        proposalKey: "reconciliation:harborlight:concurrent:b",
        objectKey: "harborlight:concurrent:b",
        rationale: "Concurrent body B.",
      },
    ];
    const changedConcurrentResults = await Promise.allSettled(
      changedConcurrentBodies.map((body) =>
        lifecycle.createReconciliationProposal(
          {
            ...body,
            idempotencyKey: "reconciliation-proposal:changed-concurrent",
            proposalHash: computeReferenceReconciliationProposalHash(body),
          },
          proposer
        )
      )
    );
    expect(
      changedConcurrentResults.filter(({ status }) => status === "fulfilled")
    ).toHaveLength(1);
    const changedConcurrentRejection = changedConcurrentResults.find(
      ({ status }) => status === "rejected"
    );
    expect(changedConcurrentRejection?.status).toBe("rejected");
    if (changedConcurrentRejection?.status === "rejected") {
      expect(changedConcurrentRejection.reason).toBeInstanceOf(
        ReferenceLifecycleConflictError
      );
    }

    const firstContent = {
      entityId: "harborlight:dispatch-load",
      classification: "constrained",
      crewLoadRatio: 0.74,
    };
    const firstProposalBody = {
      proposalKey: "reconciliation:harborlight:dispatch-load:v1",
      objectType,
      objectKey,
      baseRevisionId: null,
      proposedContent: firstContent,
      evidence: {
        summary: "Normalize the observed dispatch-load entity.",
        sourceKind: "execution_receipt",
      },
      executionReceiptIds: [alternateReceiptId],
      requiredReviewerRole,
      rationale: "Create a canonical entity from persisted execution evidence.",
    };
    const firstProposalHash =
      computeReferenceReconciliationProposalHash(firstProposalBody);

    await expect(
      lifecycle.createReconciliationProposal(
        {
          ...firstProposalBody,
          idempotencyKey: "reconciliation-proposal:harborlight:v1:bad-hash",
          proposalHash: "0".repeat(64),
        },
        proposer
      )
    ).rejects.toBeInstanceOf(ReferenceLifecycleValidationError);

    const [firstProposal, firstProposalRetry] = await Promise.all([
      lifecycle.createReconciliationProposal(
        {
          ...firstProposalBody,
          idempotencyKey: "reconciliation-proposal:harborlight:v1",
          proposalHash: firstProposalHash,
        },
        proposer
      ),
      lifecycle.createReconciliationProposal(
        {
          ...firstProposalBody,
          idempotencyKey: "reconciliation-proposal:harborlight:v1",
          proposalHash: firstProposalHash,
        },
        proposer
      ),
    ]);
    expect(firstProposalRetry.id).toBe(firstProposal.id);
    expect(firstProposal.executionReceiptIds).toEqual([receiptId]);
    expect(firstProposal.executionReceipts).toHaveLength(1);
    expect(firstProposal.executionReceipts[0]?.receiptId).toBe(receiptId);
    expect(firstProposal.executionReceipts[0]?.receiptSnapshot).toMatchObject({
      id: receiptId,
      receipt_key: expect.any(String),
      decision_episode_id: expect.any(String),
      received_at: expect.any(String),
    });
    expect(firstProposal.executionReceipts[0]?.receiptDigest).toBe(
      computeReferenceReconciliationExecutionReceiptDigest(
        firstProposal.executionReceipts[0]!.receiptSnapshot
      )
    );
    await expect(
      lifecycle.createReconciliationProposal(
        {
          ...firstProposalBody,
          idempotencyKey: "reconciliation-proposal:harborlight:v1",
          proposalHash: firstProposalHash,
        },
        evaluator
      )
    ).rejects.toBeInstanceOf(ReferenceLifecycleConflictError);

    await expect(
      lifecycle.acceptReconciliationProposal(
        firstProposal.id,
        {
          objectType,
          objectKey,
          expectedProposalHash: firstProposalHash,
          dispositionId: "00000000-0000-4000-8000-000000000001",
          expectedActiveRevisionId: null,
          acceptedByRole: "canonical_operator",
          rationale: "Acceptance must not bypass review.",
          idempotencyKey: "reconciliation-accept:harborlight:v1:unreviewed",
        },
        promoter
      )
    ).rejects.toBeInstanceOf(ReferenceLifecycleConflictError);

    await expect(
      lifecycle.reviewReconciliationProposal(
        firstProposal.id,
        {
          objectType,
          objectKey,
          expectedProposalHash: firstProposalHash,
          expectedDispositionVersion: 0,
          decision: "approved",
          reviewerRole: requiredReviewerRole,
          rationale: "The proposer cannot approve their own proposal.",
          idempotencyKey: "reconciliation-review:harborlight:v1:self",
        },
        { actorType: "human", actorId: proposer.actorId }
      )
    ).rejects.toBeInstanceOf(ReferenceLifecycleConflictError);

    await expect(
      lifecycle.reviewReconciliationProposal(
        firstProposal.id,
        {
          objectType,
          objectKey: "harborlight:different-object",
          expectedProposalHash: firstProposalHash,
          expectedDispositionVersion: 0,
          decision: "approved",
          reviewerRole: requiredReviewerRole,
          rationale: "The object identity must match.",
          idempotencyKey: "reconciliation-review:harborlight:v1:mismatch",
        },
        reviewer
      )
    ).rejects.toBeInstanceOf(ReferenceLifecycleConflictError);

    await expect(
      lifecycle.reviewReconciliationProposal(
        firstProposal.id,
        {
          objectType,
          objectKey,
          expectedProposalHash: firstProposalHash,
          expectedDispositionVersion: 0,
          decision: "approved",
          reviewerRole: "unqualified_reviewer",
          rationale: "The required reviewer role must match exactly.",
          idempotencyKey: "reconciliation-review:harborlight:v1:wrong-role",
        },
        reviewer
      )
    ).rejects.toBeInstanceOf(ReferenceLifecycleValidationError);

    const firstReviewInput = {
      objectType,
      objectKey,
      expectedProposalHash: firstProposalHash,
      expectedDispositionVersion: 0,
      decision: "approved" as const,
      reviewerRole: requiredReviewerRole,
      rationale: "The receipt supports the proposed normalized entity.",
      idempotencyKey: "reconciliation-review:harborlight:v1",
    };
    const [firstDisposition, firstDispositionRetry] = await Promise.all([
      lifecycle.reviewReconciliationProposal(
        firstProposal.id,
        firstReviewInput,
        reviewer
      ),
      lifecycle.reviewReconciliationProposal(
        firstProposal.id,
        firstReviewInput,
        reviewer
      ),
    ]);
    expect(firstDispositionRetry.id).toBe(firstDisposition.id);
    await expect(
      lifecycle.reviewReconciliationProposal(
        firstProposal.id,
        { ...firstReviewInput, expectedDispositionVersion: 1 },
        reviewer
      )
    ).rejects.toBeInstanceOf(ReferenceLifecycleConflictError);

    await expect(
      lifecycle.reviewReconciliationProposal(
        firstProposal.id,
        {
          objectType,
          objectKey,
          expectedProposalHash: firstProposalHash,
          expectedDispositionVersion: 0,
          decision: "rejected",
          reviewerRole: requiredReviewerRole,
          rationale: "A concurrent second disposition must fail.",
          idempotencyKey: "reconciliation-review:harborlight:v1:stale",
        },
        evaluator
      )
    ).rejects.toBeInstanceOf(ReferenceLifecycleConflictError);

    await expect(
      lifecycle.acceptReconciliationProposal(
        firstProposal.id,
        {
          objectType,
          objectKey: "harborlight:different-object",
          expectedProposalHash: firstProposalHash,
          dispositionId: firstDisposition.id,
          expectedActiveRevisionId: null,
          acceptedByRole: "canonical_operator",
          rationale: "The object identity must match.",
          idempotencyKey: "reconciliation-accept:harborlight:v1:mismatch",
        },
        promoter
      )
    ).rejects.toBeInstanceOf(ReferenceLifecycleConflictError);

    await expect(
      lifecycle.acceptReconciliationProposal(
        firstProposal.id,
        {
          objectType,
          objectKey,
          expectedProposalHash: firstProposalHash,
          dispositionId: firstDisposition.id,
          expectedActiveRevisionId: null,
          acceptedByRole: "canonical_operator",
          rationale: "Review and activation require distinct human actors.",
          idempotencyKey: "reconciliation-accept:harborlight:v1:reviewer",
        },
        reviewer
      )
    ).rejects.toBeInstanceOf(ReferenceLifecycleConflictError);

    const firstAcceptanceInput = {
      objectType,
      objectKey,
      expectedProposalHash: firstProposalHash,
      dispositionId: firstDisposition.id,
      expectedActiveRevisionId: null,
      acceptedByRole: "canonical_operator",
      rationale: "Activate the independently approved first revision.",
      idempotencyKey: "reconciliation-accept:harborlight:v1",
    };
    const [firstAcceptance, firstAcceptanceRetry] = await Promise.all([
      lifecycle.acceptReconciliationProposal(
        firstProposal.id,
        firstAcceptanceInput,
        promoter
      ),
      lifecycle.acceptReconciliationProposal(
        firstProposal.id,
        firstAcceptanceInput,
        promoter
      ),
    ]);
    expect(firstAcceptanceRetry.revision.id).toBe(firstAcceptance.revision.id);
    for (const changedRequest of [
      {
        expectedProposalHash: "f".repeat(64),
        dispositionId: firstDisposition.id,
        expectedActiveRevisionId: null,
        rationale: "Activate the independently approved first revision.",
      },
      {
        expectedProposalHash: firstProposalHash,
        dispositionId: "00000000-0000-4000-8000-000000000002",
        expectedActiveRevisionId: null,
        rationale: "Activate the independently approved first revision.",
      },
      {
        expectedProposalHash: firstProposalHash,
        dispositionId: firstDisposition.id,
        expectedActiveRevisionId: firstAcceptance.revision.id,
        rationale: "Activate the independently approved first revision.",
      },
      {
        expectedProposalHash: firstProposalHash,
        dispositionId: firstDisposition.id,
        expectedActiveRevisionId: null,
        rationale: "Changed rationale must not replay as success.",
      },
    ]) {
      await expect(
        lifecycle.acceptReconciliationProposal(
          firstProposal.id,
          {
            objectType,
            objectKey,
            ...changedRequest,
            acceptedByRole: "canonical_operator",
            idempotencyKey: "reconciliation-accept:harborlight:v1",
          },
          promoter
        )
      ).rejects.toBeInstanceOf(ReferenceLifecycleConflictError);
    }
    expect(firstAcceptance.revision).toMatchObject({
      revisionNumber: 1,
      parentRevisionId: null,
      proposalId: firstProposal.id,
      approvalDispositionId: firstDisposition.id,
      content: firstContent,
    });

    const duplicateContentBody = {
      ...firstProposalBody,
      proposalKey: "reconciliation:harborlight:dispatch-load:duplicate",
      baseRevisionId: `{${firstAcceptance.revision.id.toUpperCase()}}`,
    };
    await expect(
      lifecycle.createReconciliationProposal(
        {
          ...duplicateContentBody,
          idempotencyKey: "reconciliation-proposal:harborlight:duplicate",
          proposalHash:
            computeReferenceReconciliationProposalHash(duplicateContentBody),
        },
        proposer
      )
    ).rejects.toBeInstanceOf(ReferenceLifecycleConflictError);

    const secondContent = {
      ...firstContent,
      classification: "balanced",
      crewLoadRatio: 0.62,
    };
    const secondProposalBody = {
      proposalKey: "reconciliation:harborlight:dispatch-load:v2",
      objectType,
      objectKey,
      baseRevisionId: firstAcceptance.revision.id.replaceAll("-", ""),
      proposedContent: secondContent,
      evidence: {
        summary: "A later receipt-backed observation changes the classification.",
        sourceKind: "execution_receipt",
      },
      executionReceiptIds: [receiptId!],
      requiredReviewerRole,
      rationale: "Record a new canonical revision without merging history.",
    };
    const secondProposalHash =
      computeReferenceReconciliationProposalHash(secondProposalBody);
    const secondProposal = await lifecycle.createReconciliationProposal(
      {
        ...secondProposalBody,
        idempotencyKey: "reconciliation-proposal:harborlight:v2",
        proposalHash: secondProposalHash,
      },
      proposer
    );
    expect(secondProposal.baseRevisionId).toBe(firstAcceptance.revision.id);
    const secondDisposition = await lifecycle.reviewReconciliationProposal(
      secondProposal.id,
      {
        objectType,
        objectKey,
        expectedProposalHash: secondProposalHash,
        expectedDispositionVersion: 0,
        decision: "approved",
        reviewerRole: requiredReviewerRole,
        rationale: "The changed canonical content is supported and explicit.",
        idempotencyKey: "reconciliation-review:harborlight:v2",
      },
      evaluator
    );

    await expect(
      lifecycle.acceptReconciliationProposal(
        secondProposal.id,
        {
          objectType,
          objectKey,
          expectedProposalHash: secondProposalHash,
          dispositionId: firstDisposition.id,
          expectedActiveRevisionId: firstAcceptance.revision.id,
          acceptedByRole: "canonical_operator",
          rationale: "A disposition from another proposal must fail.",
          idempotencyKey: "reconciliation-accept:harborlight:v2:wrong-disposition",
        },
        promoter
      )
    ).rejects.toBeInstanceOf(ReferenceLifecycleConflictError);

    await expect(
      lifecycle.acceptReconciliationProposal(
        secondProposal.id,
        {
          objectType,
          objectKey,
          expectedProposalHash: secondProposalHash,
          dispositionId: secondDisposition.id,
          expectedActiveRevisionId: null,
          acceptedByRole: "canonical_operator",
          rationale: "A stale active-revision expectation must fail.",
          idempotencyKey: "reconciliation-accept:harborlight:v2:stale",
        },
        promoter
      )
    ).rejects.toBeInstanceOf(ReferenceLifecycleConflictError);

    const secondAcceptance = await lifecycle.acceptReconciliationProposal(
      secondProposal.id,
      {
        objectType,
        objectKey,
        expectedProposalHash: secondProposalHash,
        dispositionId: secondDisposition.id,
        expectedActiveRevisionId: firstAcceptance.revision.id,
        acceptedByRole: "canonical_operator",
        rationale: "Activate the independently approved second revision.",
        idempotencyKey: "reconciliation-accept:harborlight:v2",
      },
      promoter
    );
    expect(secondAcceptance.revision).toMatchObject({
      revisionNumber: 2,
      parentRevisionId: firstAcceptance.revision.id,
      proposalId: secondProposal.id,
      approvalDispositionId: secondDisposition.id,
      content: secondContent,
    });

    await expect(
      lifecycle.rollbackReconciliationRevision(
        {
          objectType,
          objectKey,
          targetRevisionId: firstAcceptance.revision.id,
          expectedActiveRevisionId: secondAcceptance.revision.id,
          activatedByRole: "canonical_rollback_reviewer",
          rationale: "The accepting actor cannot approve the rollback.",
          idempotencyKey: "reconciliation-rollback:harborlight:self",
        },
        promoter
      )
    ).rejects.toBeInstanceOf(ReferenceLifecycleConflictError);

    for (const separatedActor of [
      { actorType: "human", actorId: proposer.actorId } as const,
      evaluator,
    ]) {
      await expect(
        lifecycle.rollbackReconciliationRevision(
          {
            objectType,
            objectKey,
            targetRevisionId: firstAcceptance.revision.id,
            expectedActiveRevisionId: secondAcceptance.revision.id,
            activatedByRole: "canonical_rollback_reviewer",
            rationale: "Proposal and review actors cannot perform rollback.",
            idempotencyKey: `reconciliation-rollback:separation:${separatedActor.actorId}`,
          },
          separatedActor
        )
      ).rejects.toBeInstanceOf(ReferenceLifecycleConflictError);
    }

    const rollbackInput = {
      objectType,
      objectKey,
      targetRevisionId: firstAcceptance.revision.id,
      expectedActiveRevisionId: secondAcceptance.revision.id,
      activatedByRole: "canonical_rollback_reviewer",
      rationale: "Restore the exact prior revision and retain both revisions.",
      idempotencyKey: "reconciliation-rollback:harborlight:v2-to-v1",
    };
    const [rollback, rollbackRetry] = await Promise.all([
      lifecycle.rollbackReconciliationRevision(rollbackInput, rollbackReviewer),
      lifecycle.rollbackReconciliationRevision(rollbackInput, rollbackReviewer),
    ]);
    expect(rollbackRetry.activation.id).toBe(rollback.activation.id);
    await expect(
      lifecycle.rollbackReconciliationRevision(
        {
          objectType,
          objectKey,
          targetRevisionId: firstAcceptance.revision.id,
          expectedActiveRevisionId: firstAcceptance.revision.id,
          activatedByRole: "canonical_rollback_reviewer",
          rationale: "Restore the exact prior revision and retain both revisions.",
          idempotencyKey: "reconciliation-rollback:harborlight:v2-to-v1",
        },
        rollbackReviewer
      )
    ).rejects.toBeInstanceOf(ReferenceLifecycleConflictError);
    await expect(
      lifecycle.rollbackReconciliationRevision(
        {
          objectType,
          objectKey,
          targetRevisionId: firstAcceptance.revision.id,
          expectedActiveRevisionId: secondAcceptance.revision.id,
          activatedByRole: "canonical_rollback_reviewer",
          rationale: "Changed rationale must not replay as success.",
          idempotencyKey: "reconciliation-rollback:harborlight:v2-to-v1",
        },
        rollbackReviewer
      )
    ).rejects.toBeInstanceOf(ReferenceLifecycleConflictError);
    expect(rollback.revision).toMatchObject({
      id: firstAcceptance.revision.id,
      content: firstContent,
    });

    await expect(
      lifecycle.rollbackReconciliationRevision(
        {
          objectType,
          objectKey,
          targetRevisionId: firstAcceptance.revision.id,
          expectedActiveRevisionId: secondAcceptance.revision.id,
          activatedByRole: "canonical_rollback_reviewer",
          rationale: "The active revision has already changed.",
          idempotencyKey: "reconciliation-rollback:harborlight:stale",
        },
        evaluator
      )
    ).rejects.toBeInstanceOf(ReferenceLifecycleConflictError);

    await expect(
      lifecycle.reactivateReconciliationRevision(
        {
          objectType,
          objectKey,
          targetRevisionId: secondAcceptance.revision.id,
          expectedActiveRevisionId: firstAcceptance.revision.id,
          activatedByRole: "canonical_reactivation_reviewer",
          rationale: "The latest rollback actor cannot undo their own activation.",
          idempotencyKey: "reconciliation-reactivate:harborlight:self",
        },
        rollbackReviewer
      )
    ).rejects.toBeInstanceOf(ReferenceLifecycleConflictError);
    const reactivationInput = {
      objectType,
      objectKey,
      targetRevisionId: secondAcceptance.revision.id,
      expectedActiveRevisionId: firstAcceptance.revision.id,
      activatedByRole: "canonical_reactivation_reviewer",
      rationale: "Reactivate the exact existing second revision after rollback.",
      idempotencyKey: "reconciliation-reactivate:harborlight:v2",
    };
    const [reactivation, reactivationRetry] = await Promise.all([
      lifecycle.reactivateReconciliationRevision(
        reactivationInput,
        reactivationReviewer
      ),
      lifecycle.reactivateReconciliationRevision(
        reactivationInput,
        reactivationReviewer
      ),
    ]);
    expect(reactivationRetry.activation.id).toBe(reactivation.activation.id);
    expect(reactivation.revision.id).toBe(secondAcceptance.revision.id);
    await expect(
      lifecycle.reactivateReconciliationRevision(
        {
          ...reactivationInput,
          rationale: "Changed reactivation request must conflict.",
        },
        reactivationReviewer
      )
    ).rejects.toBeInstanceOf(ReferenceLifecycleConflictError);

    const unrelatedProposalBody = {
      proposalKey: "reconciliation:harborlight:unrelated-load:v1",
      objectType,
      objectKey: "harborlight:unrelated-load",
      baseRevisionId: null,
      proposedContent: { entityId: "harborlight:unrelated-load", value: 0.2 },
      evidence: { summary: "Separate canonical object for identity testing." },
      executionReceiptIds: [receiptId!],
      requiredReviewerRole,
      rationale: "Persist an independently governed canonical object.",
    };
    const unrelatedProposalHash =
      computeReferenceReconciliationProposalHash(unrelatedProposalBody);
    const unrelatedProposal = await lifecycle.createReconciliationProposal(
      {
        ...unrelatedProposalBody,
        idempotencyKey: "reconciliation-proposal:harborlight:unrelated:v1",
        proposalHash: unrelatedProposalHash,
      },
      proposer
    );
    const unrelatedDisposition =
      await lifecycle.reviewReconciliationProposal(
        unrelatedProposal.id,
        {
          objectType,
          objectKey: unrelatedProposalBody.objectKey,
          expectedProposalHash: unrelatedProposalHash,
          expectedDispositionVersion: 0,
          decision: "approved",
          reviewerRole: requiredReviewerRole,
          rationale: "The unrelated object has its own evidence and identity.",
          idempotencyKey: "reconciliation-review:harborlight:unrelated:v1",
        },
        evaluator
      );
    const unrelatedAcceptance =
      await lifecycle.acceptReconciliationProposal(
        unrelatedProposal.id,
        {
          objectType,
          objectKey: unrelatedProposalBody.objectKey,
          expectedProposalHash: unrelatedProposalHash,
          dispositionId: unrelatedDisposition.id,
          expectedActiveRevisionId: null,
          acceptedByRole: "canonical_operator",
          rationale: "Activate only the unrelated canonical object.",
          idempotencyKey: "reconciliation-accept:harborlight:unrelated:v1",
        },
        promoter
      );
    await expect(
      lifecycle.rollbackReconciliationRevision(
        {
          objectType,
          objectKey,
          targetRevisionId: unrelatedAcceptance.revision.id,
          expectedActiveRevisionId: secondAcceptance.revision.id,
          activatedByRole: "canonical_rollback_reviewer",
          rationale: "A real revision from another object must not cross identities.",
          idempotencyKey: "reconciliation-rollback:harborlight:cross-object",
        },
        rollbackReviewer
      )
    ).rejects.toBeInstanceOf(ReferenceLifecycleConflictError);

    await expect(
      pool.query(
        `UPDATE t2k_reference.reconciliation_objects
         SET active_revision_id = $2
         WHERE id = $1`,
        [firstAcceptance.revision.canonicalObjectId, firstAcceptance.revision.id]
      )
    ).rejects.toThrow("latest activation");
    await expect(
      pool.query(
        `UPDATE t2k_reference.reconciliation_objects
         SET active_revision_id = $2
         WHERE id = $1`,
        [
          firstAcceptance.revision.canonicalObjectId,
          unrelatedAcceptance.revision.id,
        ]
      )
    ).rejects.toThrow();
    await expect(
      pool.query(
        `UPDATE t2k_reference.reconciliation_objects
         SET object_key = 'cross-spliced-object'
         WHERE id = $1`,
        [firstAcceptance.revision.canonicalObjectId]
      )
    ).rejects.toThrow("identity is immutable");
    await expect(
      pool.query(
        `INSERT INTO t2k_reference.reconciliation_activations (
           id, canonical_object_id, activated_revision_id,
           previous_revision_id, activation_type, rationale,
           idempotency_key, activated_by_actor_type,
           activated_by_actor_id, activated_by_role
         ) VALUES (
           '10000000-0000-4000-8000-000000000001', $1, $2, $3,
           'reactivation', 'Cross-object splice must fail.',
           'direct-sql:cross-object-activation', 'human',
           'human:direct-sql', 'canonical_operator'
         )`,
        [
          firstAcceptance.revision.canonicalObjectId,
          unrelatedAcceptance.revision.id,
          secondAcceptance.revision.id,
        ]
      )
    ).rejects.toThrow();
    await expect(
      pool.query(
        `INSERT INTO t2k_reference.reconciliation_activations (
           id, canonical_object_id, activated_revision_id,
           previous_revision_id, activation_type, rationale,
           idempotency_key, activated_by_actor_type,
           activated_by_actor_id, activated_by_role
         ) VALUES (
           '10000000-0000-4000-8000-000000000002', $1, $2, $3,
           'reactivation', 'Pointer and latest activation must agree.',
           'direct-sql:pointer-mismatch', 'human',
           'human:direct-sql', 'canonical_operator'
         )`,
        [
          firstAcceptance.revision.canonicalObjectId,
          firstAcceptance.revision.id,
          secondAcceptance.revision.id,
        ]
      )
    ).rejects.toThrow("latest activation");
    await expect(
      pool.query(
        `INSERT INTO t2k_reference.reconciliation_revisions (
           id, canonical_object_id, revision_number, content, content_hash,
           parent_revision_id, proposal_id, approval_disposition_id,
           accepted_by_actor_type, accepted_by_actor_id, accepted_by_role
         ) VALUES (
           '20000000-0000-4000-8000-000000000001', $1, 99,
           '{}'::jsonb, $2, $3, $4, $5, 'human',
           'human:direct-sql', 'canonical_operator'
         )`,
        [
          firstAcceptance.revision.canonicalObjectId,
          "a".repeat(64),
          secondAcceptance.revision.id,
          unrelatedProposal.id,
          unrelatedDisposition.id,
        ]
      )
    ).rejects.toThrow();

    const rejectedProposalBody = {
      proposalKey: "reconciliation:harborlight:rejected:v1",
      objectType,
      objectKey: "harborlight:rejected",
      baseRevisionId: null,
      proposedContent: { entityId: "harborlight:rejected", value: 0.9 },
      evidence: { summary: "Evidence intentionally rejected by a human." },
      executionReceiptIds: [] as string[],
      requiredReviewerRole,
      rationale: "Exercise rejected-disposition database enforcement.",
    };
    const rejectedProposalHash =
      computeReferenceReconciliationProposalHash(rejectedProposalBody);
    const rejectedProposal = await lifecycle.createReconciliationProposal(
      {
        ...rejectedProposalBody,
        idempotencyKey: "reconciliation-proposal:rejected:v1",
        proposalHash: rejectedProposalHash,
      },
      proposer
    );
    const rejectedDisposition = await lifecycle.reviewReconciliationProposal(
      rejectedProposal.id,
      {
        objectType,
        objectKey: rejectedProposalBody.objectKey,
        expectedProposalHash: rejectedProposalHash,
        expectedDispositionVersion: 0,
        decision: "rejected",
        reviewerRole: requiredReviewerRole,
        rationale: "The evidence is insufficient for canonical acceptance.",
        idempotencyKey: "reconciliation-review:rejected:v1",
      },
      evaluator
    );
    await expect(
      pool.query(
        `INSERT INTO t2k_reference.reconciliation_revisions (
           id, canonical_object_id, revision_number, content, content_hash,
           parent_revision_id, proposal_id, approval_disposition_id,
           accepted_by_actor_type, accepted_by_actor_id, accepted_by_role
         ) VALUES (
           '20000000-0000-4000-8000-000000000002', $1, 1, $2, $3,
           NULL, $4, $5, 'human', 'human:direct-sql', 'canonical_operator'
         )`,
        [
          rejectedProposal.canonicalObjectId,
          JSON.stringify(rejectedProposal.proposedContent),
          rejectedProposal.contentHash,
          rejectedProposal.id,
          rejectedDisposition.id,
        ]
      )
    ).rejects.toThrow("approved disposition");

    await expect(
      pool.query(
        `INSERT INTO t2k_reference.reconciliation_activations (
           id, canonical_object_id, activated_revision_id,
           previous_revision_id, activation_type, source_proposal_id,
           approval_disposition_id, rationale, idempotency_key,
           activated_by_actor_type, activated_by_actor_id, activated_by_role
         ) VALUES (
           '10000000-0000-4000-8000-000000000003', $1, $2, NULL,
           'acceptance', $3, $4, 'Rejected approval must fail.',
           'direct-sql:rejected-activation', 'human',
           'human:direct-sql', 'canonical_operator'
         )`,
        [
          firstAcceptance.revision.canonicalObjectId,
          firstAcceptance.revision.id,
          firstProposal.id,
          rejectedDisposition.id,
        ]
      )
    ).rejects.toThrow();

    await expect(
      pool.query(
        `INSERT INTO t2k_reference.reconciliation_activations (
           id, canonical_object_id, activated_revision_id,
           previous_revision_id, activation_type, source_proposal_id,
           approval_disposition_id, rationale, idempotency_key,
           activated_by_actor_type, activated_by_actor_id, activated_by_role
         ) VALUES (
           '10000000-0000-4000-8000-000000000004', $1, $2, NULL,
           'acceptance', $3, $4, 'Duplicate acceptance must fail.',
           'direct-sql:duplicate-acceptance', 'human',
           'human:direct-sql', 'canonical_operator'
         )`,
        [
          secondAcceptance.revision.canonicalObjectId,
          secondAcceptance.revision.id,
          secondProposal.id,
          secondDisposition.id,
        ]
      )
    ).rejects.toThrow(
      /t2k_reference_reconciliation_acceptance_(proposal|revision)_uq/
    );

    const lineage = await lifecycle.getReconciliationLineage(
      objectType,
      objectKey
    );
    expect(lineage?.object.activeRevisionId).toBe(secondAcceptance.revision.id);
    expect(lineage?.activeRevision?.content).toEqual(secondContent);
    expect(lineage?.proposals).toHaveLength(2);
    expect(lineage?.proposals[0]?.executionReceiptIds).toEqual([receiptId]);
    expect(lineage?.proposals[0]?.executionReceipts[0]?.receiptDigest).toBe(
      firstProposal.executionReceipts[0]?.receiptDigest
    );
    expect(lineage?.dispositions).toHaveLength(2);
    expect(lineage?.revisions).toHaveLength(2);
    expect(lineage?.revisions[1]).toMatchObject({
      parentRevisionId: firstAcceptance.revision.id,
      proposalId: secondProposal.id,
      approvalDispositionId: secondDisposition.id,
    });
    expect(lineage?.activations.map((item) => item.activationType)).toEqual([
      "acceptance",
      "acceptance",
      "rollback",
      "reactivation",
    ]);

    await pool.query(
      `ALTER TABLE t2k_reference.reconciliation_proposals
       DISABLE TRIGGER t2k_reference_reconciliation_proposals_append_only`
    );
    try {
      await pool.query(
        `UPDATE t2k_reference.reconciliation_proposals
         SET content_hash = $2
         WHERE id = $1`,
        [firstProposal.id, "0".repeat(64)]
      );
      await expect(
        lifecycle.getReconciliationLineage(objectType, objectKey)
      ).rejects.toThrow("failed its hash check");
      await pool.query(
        `UPDATE t2k_reference.reconciliation_proposals
         SET content_hash = $2, proposal_hash = $3
         WHERE id = $1`,
        [firstProposal.id, firstProposal.contentHash, "e".repeat(64)]
      );
      await expect(
        lifecycle.getReconciliationLineage(objectType, objectKey)
      ).rejects.toThrow("failed its hash check");
    } finally {
      await pool.query(
        `UPDATE t2k_reference.reconciliation_proposals
         SET content_hash = $2, proposal_hash = $3
         WHERE id = $1`,
        [firstProposal.id, firstProposal.contentHash, firstProposal.proposalHash]
      );
      await pool.query(
        `ALTER TABLE t2k_reference.reconciliation_proposals
         ENABLE TRIGGER t2k_reference_reconciliation_proposals_append_only`
      );
    }
    const activationEvents = await pool.query<{ payload: Record<string, unknown> }>(
      `SELECT payload
       FROM t2k_reference.lifecycle_events
       WHERE event_type IN (
         'reconciliation_revision_accepted',
         'reconciliation_revision_rolled_back',
         'reconciliation_revision_reactivated'
       )`
    );
    expect(activationEvents.rows.length).toBeGreaterThanOrEqual(5);
    for (const { payload } of activationEvents.rows) {
      expect(payload.activationId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
      );
      expect(payload.idempotencyKey).toEqual(expect.any(String));
    }
    expect(await lifecycle.verifyEventChain()).toMatchObject({ valid: true });

    await expect(
      pool.query(
        `UPDATE t2k_reference.reconciliation_proposals
         SET rationale = 'mutated' WHERE id = $1`,
        [firstProposal.id]
      )
    ).rejects.toThrow("append-only");
    await expect(
      pool.query(
        `UPDATE t2k_reference.reconciliation_proposal_receipts
         SET receipt_snapshot = '{}'::jsonb
         WHERE proposal_id = $1`,
        [firstProposal.id]
      )
    ).rejects.toThrow("append-only");
    await expect(
      pool.query(
        `UPDATE t2k_reference.execution_receipts
         SET response = '{}'::jsonb
         WHERE id = $1`,
        [receiptId]
      )
    ).rejects.toThrow("append-only");
    await expect(
      pool.query("TRUNCATE t2k_reference.reconciliation_activations")
    ).rejects.toThrow("append-only");
    await expect(
      pool.query("TRUNCATE t2k_reference.execution_receipts CASCADE")
    ).rejects.toThrow("append-only");
    await expect(
      pool.query(
        "DELETE FROM t2k_reference.reconciliation_revisions WHERE id = $1",
        [secondAcceptance.revision.id]
      )
    ).rejects.toThrow("append-only");
  }, 120_000);

  it("rejects adversarial direct-SQL activation history splices", async () => {
    const objectType = "operational_entity";
    const objectKey = "harborlight:adversarial-activation";
    const requiredReviewerRole = "canonical_data_steward";

    const createApprovedProposal = async (
      suffix: string,
      baseRevisionId: string | null,
      proposedContent: { entityId: string; branch: string }
    ) => {
      const body = {
        proposalKey: `reconciliation:harborlight:adversarial:${suffix}`,
        objectType,
        objectKey,
        baseRevisionId,
        proposedContent,
        evidence: { summary: `Approved ${suffix} branch fixture.` },
        executionReceiptIds: [] as string[],
        requiredReviewerRole,
        rationale: `Create the ${suffix} branch without merging history.`,
      };
      const proposalHash = computeReferenceReconciliationProposalHash(body);
      const proposal = await lifecycle.createReconciliationProposal(
        {
          ...body,
          proposalHash,
          idempotencyKey: `reconciliation-proposal:adversarial:${suffix}`,
        },
        proposer
      );
      const disposition = await lifecycle.reviewReconciliationProposal(
        proposal.id,
        {
          objectType,
          objectKey,
          expectedProposalHash: proposalHash,
          expectedDispositionVersion: 0,
          decision: "approved",
          reviewerRole: requiredReviewerRole,
          rationale: `Independently approve the ${suffix} branch fixture.`,
          idempotencyKey: `reconciliation-review:adversarial:${suffix}`,
        },
        evaluator
      );
      return { disposition, proposal, proposalHash };
    };

    const acceptApprovedProposal = async (
      suffix: string,
      approved: Awaited<ReturnType<typeof createApprovedProposal>>,
      expectedActiveRevisionId: string | null
    ) =>
      lifecycle.acceptReconciliationProposal(
        approved.proposal.id,
        {
          objectType,
          objectKey,
          expectedProposalHash: approved.proposalHash,
          dispositionId: approved.disposition.id,
          expectedActiveRevisionId,
          acceptedByRole: "canonical_operator",
          rationale: `Activate the approved ${suffix} branch fixture.`,
          idempotencyKey: `reconciliation-accept:adversarial:${suffix}`,
        },
        promoter
      );

    const expectDeferredCommitFailure = async (
      queries: Array<{
        text: string;
        values?: Array<string | number | null>;
      }>,
      expectedMessage: string
    ) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        for (const query of queries) {
          await client.query(query.text, query.values ?? []);
        }
        await expect(client.query("COMMIT")).rejects.toThrow(expectedMessage);
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
        client.release();
      }
    };

    const rootApproved = await createApprovedProposal(
      "root",
      null,
      { entityId: objectKey, branch: "root" }
    );
    const rootAcceptance = await acceptApprovedProposal(
      "root",
      rootApproved,
      null
    );
    const firstBranchApproved = await createApprovedProposal(
      "first-branch",
      rootAcceptance.revision.id,
      { entityId: objectKey, branch: "first" }
    );
    const firstBranchAcceptance = await acceptApprovedProposal(
      "first-branch",
      firstBranchApproved,
      rootAcceptance.revision.id
    );
    const rollback = await lifecycle.rollbackReconciliationRevision(
      {
        objectType,
        objectKey,
        targetRevisionId: rootAcceptance.revision.id,
        expectedActiveRevisionId: firstBranchAcceptance.revision.id,
        activatedByRole: "canonical_rollback_reviewer",
        rationale: "Return to the root before accepting a sibling branch.",
        idempotencyKey: "reconciliation-rollback:adversarial:first-to-root",
      },
      rollbackReviewer
    );
    expect(rollback.revision.id).toBe(rootAcceptance.revision.id);
    const siblingApproved = await createApprovedProposal(
      "sibling-branch",
      rootAcceptance.revision.id,
      { entityId: objectKey, branch: "sibling" }
    );
    const siblingAcceptance = await acceptApprovedProposal(
      "sibling-branch",
      siblingApproved,
      rootAcceptance.revision.id
    );

    await expectDeferredCommitFailure(
      [
        {
          text: `UPDATE t2k_reference.reconciliation_objects
                 SET active_revision_id = $2
                 WHERE id = $1`,
          values: [
            siblingAcceptance.revision.canonicalObjectId,
            firstBranchAcceptance.revision.id,
          ],
        },
        {
          text: `INSERT INTO t2k_reference.reconciliation_activations (
                   id, canonical_object_id, activated_revision_id,
                   previous_revision_id, activation_type, rationale,
                   idempotency_key, activated_by_actor_type,
                   activated_by_actor_id, activated_by_role
                 ) VALUES (
                   '30000000-0000-4000-8000-000000000001', $1, $2, $3,
                   'reactivation', 'Reject a false predecessor link.',
                   'direct-sql:adversarial:wrong-previous', 'human',
                   'human:direct-sql-governor', 'canonical_operator'
                 )`,
          values: [
            siblingAcceptance.revision.canonicalObjectId,
            firstBranchAcceptance.revision.id,
            rootAcceptance.revision.id,
          ],
        },
      ],
      "immediately preceding activation target"
    );

    await expectDeferredCommitFailure(
      [
        {
          text: `UPDATE t2k_reference.reconciliation_objects
                 SET active_revision_id = $2
                 WHERE id = $1`,
          values: [
            siblingAcceptance.revision.canonicalObjectId,
            firstBranchAcceptance.revision.id,
          ],
        },
        {
          text: `INSERT INTO t2k_reference.reconciliation_activations (
                   id, canonical_object_id, activated_revision_id,
                   previous_revision_id, activation_type, rationale,
                   idempotency_key, activated_by_actor_type,
                   activated_by_actor_id, activated_by_role
                 ) VALUES (
                   '30000000-0000-4000-8000-000000000002', $1, $2, $3,
                   'rollback', 'A sibling is not an ancestor.',
                   'direct-sql:adversarial:sibling-rollback', 'human',
                   'human:direct-sql-governor', 'canonical_operator'
                 )`,
          values: [
            siblingAcceptance.revision.canonicalObjectId,
            firstBranchAcceptance.revision.id,
            siblingAcceptance.revision.id,
          ],
        },
      ],
      "strict ancestor"
    );

    await expect(
      pool.query(
        `INSERT INTO t2k_reference.reconciliation_activations (
           sequence, id, canonical_object_id, activated_revision_id,
           previous_revision_id, activation_type, rationale,
           idempotency_key, activated_by_actor_type,
           activated_by_actor_id, activated_by_role
         ) VALUES (
           0, '30000000-0000-4000-8000-000000000003', $1, $2, $2,
           'reactivation', 'Explicit backdating must fail.',
           'direct-sql:adversarial:backdated', 'human',
           'human:direct-sql-governor', 'canonical_operator'
         )`,
        [
          siblingAcceptance.revision.canonicalObjectId,
          siblingAcceptance.revision.id,
        ]
      )
    ).rejects.toThrow("latest activation for its object");

    await expect(
      pool.query(
        `INSERT INTO t2k_reference.reconciliation_activations (
           id, canonical_object_id, activated_revision_id,
           previous_revision_id, activation_type, rationale,
           idempotency_key, activated_by_actor_type,
           activated_by_actor_id, activated_by_role
         ) VALUES (
           '30000000-0000-4000-8000-000000000004', $1, $2, $2,
           'reactivation', 'A no-op reactivation must fail.',
           'direct-sql:adversarial:no-op-reactivation', 'human',
           'human:direct-sql-governor', 'canonical_operator'
         )`,
        [
          siblingAcceptance.revision.canonicalObjectId,
          siblingAcceptance.revision.id,
        ]
      )
    ).rejects.toThrow("targets must differ from the previous revision");

    const reactivation = await lifecycle.reactivateReconciliationRevision(
      {
        objectType,
        objectKey,
        targetRevisionId: firstBranchAcceptance.revision.id,
        expectedActiveRevisionId: siblingAcceptance.revision.id,
        activatedByRole: "canonical_reactivation_reviewer",
        rationale: "Govern an explicit roll-forward to the existing sibling.",
        idempotencyKey: "reconciliation-reactivate:adversarial:first-branch",
      },
      reactivationReviewer
    );
    expect(reactivation.revision.id).toBe(firstBranchAcceptance.revision.id);

    const mismatchObjectKey = "harborlight:acceptance-identity";
    const mismatchBody = {
      proposalKey: "reconciliation:harborlight:acceptance-identity:root",
      objectType,
      objectKey: mismatchObjectKey,
      baseRevisionId: null,
      proposedContent: { entityId: mismatchObjectKey, branch: "root" },
      evidence: { summary: "Exercise activation actor and role binding." },
      executionReceiptIds: [] as string[],
      requiredReviewerRole,
      rationale: "Create an approved revision for direct-SQL binding tests.",
    };
    const mismatchProposalHash =
      computeReferenceReconciliationProposalHash(mismatchBody);
    const mismatchProposal = await lifecycle.createReconciliationProposal(
      {
        ...mismatchBody,
        proposalHash: mismatchProposalHash,
        idempotencyKey: "reconciliation-proposal:acceptance-identity:root",
      },
      proposer
    );
    const mismatchDisposition = await lifecycle.reviewReconciliationProposal(
      mismatchProposal.id,
      {
        objectType,
        objectKey: mismatchObjectKey,
        expectedProposalHash: mismatchProposalHash,
        expectedDispositionVersion: 0,
        decision: "approved",
        reviewerRole: requiredReviewerRole,
        rationale: "Approve the direct-SQL actor and role binding fixture.",
        idempotencyKey: "reconciliation-review:acceptance-identity:root",
      },
      evaluator
    );
    const mismatchRevisionId = "40000000-0000-4000-8000-000000000001";
    await pool.query(
      `INSERT INTO t2k_reference.reconciliation_revisions (
         id, canonical_object_id, revision_number, content, content_hash,
         parent_revision_id, proposal_id, approval_disposition_id,
         accepted_by_actor_type, accepted_by_actor_id, accepted_by_role
       ) VALUES (
         $1, $2, 1, $3, $4, NULL, $5, $6,
         'human', $7, 'canonical_operator'
       )`,
      [
        mismatchRevisionId,
        mismatchProposal.canonicalObjectId,
        JSON.stringify(mismatchProposal.proposedContent),
        mismatchProposal.contentHash,
        mismatchProposal.id,
        mismatchDisposition.id,
        promoter.actorId,
      ]
    );

    const acceptanceActivationQueries = (
      activationId: string,
      idempotencyKey: string,
      actorId: string,
      actorRole: string
    ) => [
      {
        text: `UPDATE t2k_reference.reconciliation_objects
               SET active_revision_id = $2
               WHERE id = $1`,
        values: [mismatchProposal.canonicalObjectId, mismatchRevisionId],
      },
      {
        text: `INSERT INTO t2k_reference.reconciliation_activations (
                 id, canonical_object_id, activated_revision_id,
                 previous_revision_id, activation_type, source_proposal_id,
                 approval_disposition_id, rationale, idempotency_key,
                 activated_by_actor_type, activated_by_actor_id,
                 activated_by_role
               ) VALUES (
                 $1, $2, $3, NULL, 'acceptance', $4, $5,
                 'Actor and role must match the revision.', $6,
                 'human', $7, $8
               )`,
        values: [
          activationId,
          mismatchProposal.canonicalObjectId,
          mismatchRevisionId,
          mismatchProposal.id,
          mismatchDisposition.id,
          idempotencyKey,
          actorId,
          actorRole,
        ],
      },
    ];
    await expectDeferredCommitFailure(
      acceptanceActivationQueries(
        "40000000-0000-4000-8000-000000000002",
        "direct-sql:acceptance-identity:actor",
        "human:wrong-acceptance-actor",
        "canonical_operator"
      ),
      "actor and role must match the accepted revision"
    );
    await expectDeferredCommitFailure(
      acceptanceActivationQueries(
        "40000000-0000-4000-8000-000000000003",
        "direct-sql:acceptance-identity:role",
        promoter.actorId,
        "wrong_operator_role"
      ),
      "actor and role must match the accepted revision"
    );

    const adversarialLineage = await lifecycle.getReconciliationLineage(
      objectType,
      objectKey
    );
    expect(adversarialLineage?.object.activeRevisionId).toBe(
      firstBranchAcceptance.revision.id
    );
    expect(
      adversarialLineage?.activations.map((activation) =>
        activation.activationType
      )
    ).toEqual([
      "acceptance",
      "acceptance",
      "rollback",
      "acceptance",
      "reactivation",
    ]);
  }, 120_000);

  it("closes guardrail violations as evidence and fails matching replay", async () => {
    const context = await lifecycle.createDecisionContext(
      {
        contextKey: "context:guardrail-violation",
        question: "Should Harborlight hold under unsafe crew load?",
        decisionType: "operations.dispatch_overflow",
        stateSnapshot: { facts: [{ objectValue: 0.2 }] },
        objective: { maximize: "harborlight.on_time_completion_rate" },
        constraints: ["Crew load must remain inside the declared range."],
        requiredAuthority: { role: "dispatch_owner" },
        learningContract,
      },
      proposer
    );
    const recommendation = await lifecycle.recommend(
      context.contextKey,
      { recommendationKey: "recommendation:guardrail-violation" },
      proposer
    );
    expect(recommendation.proposedAction).toBe("hold");
    const authorization = await lifecycle.authorizeRecommendation(
      recommendation.id,
      { rationale: "The dispatch owner authorizes the synthetic hold.", conditions:[{executionEffect:"internal"}] },
      reviewer
    );
    const episode = await lifecycle.openEpisode(
      {
        episodeKey: "episode:guardrail-violation",
        contextKey: context.contextKey,
        authorizedDecisionId: authorization.id,
        externalEffect: false,
      },
      proposer
    );
    await lifecycle.recordObservation(
      episode.id,
      {
        measureRef: rewardSpec[0]!.measureRef,
        observedValue: 0.4,
        baselineValue: 0.4,
        observationWindow: "7d",
        sourceRefs: ["fixture://harborlight/guardrail/objective"],
        observedAt: "2026-03-01T00:00:00.000Z",
      },
      proposer
    );
    const initialAssessment = await lifecycle.assessReward(
      episode.id,
      { assessmentKey: "assessment:before-new-observation" },
      rewardEngine
    );
    expect(initialAssessment).toMatchObject({
      lifecycleStatus: "complete",
      observationSetHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    await lifecycle.recordObservation(
      episode.id,
      {
        measureRef: rewardSpec[1]!.measureRef,
        observedValue: 0.7,
        baselineValue: null,
        observationWindow: "7d",
        sourceRefs: ["fixture://harborlight/guardrail/crew-load-safe"],
        observedAt: "2026-03-01T00:00:00.000Z",
      },
      proposer
    );
    await expect(
      lifecycle.closeEpisode(
        episode.id,
        "Do not close against an unassessed observation.",
        reviewer
      )
    ).rejects.toThrow("current observation set");
    const safeAssessment = await lifecycle.assessReward(
      episode.id,
      { assessmentKey: "assessment:before-guardrail-violation" },
      rewardEngine
    );
    expect(safeAssessment).toMatchObject({ lifecycleStatus: "complete" });
    expect(safeAssessment.observationSetHash).not.toBe(
      initialAssessment.observationSetHash
    );
    await lifecycle.recordObservation(
      episode.id,
      {
        measureRef: rewardSpec[1]!.measureRef,
        observedValue: 0.95,
        baselineValue: null,
        observationWindow: "7d",
        sourceRefs: ["fixture://harborlight/guardrail/crew-load-violation"],
        observedAt: "2026-03-02T00:00:00.000Z",
      },
      proposer
    );
    await expect(
      lifecycle.closeEpisode(
        episode.id,
        "Do not close before assessing the later guardrail violation.",
        reviewer
      )
    ).rejects.toThrow("current observation set");
    const assessment = await lifecycle.assessReward(
      episode.id,
      { assessmentKey: "assessment:guardrail-violation" },
      rewardEngine
    );
    expect(assessment).toMatchObject({
      lifecycleStatus: "guardrail_violation",
      scalarReward: null,
      evaluationReward: -1,
      observationSetHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    await expect(
      lifecycle.closeEpisode(
        episode.id,
        "Preserve the adverse terminal outcome as evidence.",
        reviewer
      )
    ).resolves.toMatchObject({ lifecycleStatus: "closed" });

    const candidate = await lifecycle.createCandidate(
      {
        candidateKey: "candidate:harborlight-dispatch:1.2.0",
        policyKey: "harborlight-dispatch",
        sourcePolicyVersionId: baselineVersion.id,
        proposedPolicyVersion: "1.2.0",
        proposedSpecification: candidateSpecification,
        trainingEpisodeIds,
        rationale: "Exercise the guardrail replay gate.",
      },
      proposer
    );
    const replay = await lifecycle.evaluateCandidate(
      candidate.id,
      {
        evaluationKey: "replay:guardrail-violation",
        holdoutEpisodeIds: [episode.id],
      },
      evaluator
    );
    expect(replay.lifecycleStatus).toBe("failed");
    expect(replay.metrics.candidate.guardrailViolations).toBe(1);

    const stagedCandidate = await lifecycle.createCandidate(
      {
        candidateKey: "candidate:harborlight-dispatch:1.3.0",
        policyKey: "harborlight-dispatch",
        sourcePolicyVersionId: baselineVersion.id,
        proposedPolicyVersion: "1.3.0",
        proposedSpecification: candidateSpecification,
        trainingEpisodeIds,
        rationale: "Exercise staged promotion deployment.",
      },
      proposer
    );
    await expect(
      lifecycle.evaluateCandidate(
        stagedCandidate.id,
        {
          evaluationKey: "replay:harborlight-dispatch:1.3.0",
          holdoutEpisodeIds,
        },
        evaluator
      )
    ).resolves.toMatchObject({ lifecycleStatus: "passed" });
    const staged = await lifecycle.promoteCandidate(
      stagedCandidate.id,
      {
        reviewRationale: "Accept the candidate without changing the active pointer.",
        deploy: false,
      },
      promoter
    );
    expect(staged.promotion.lifecycleStatus).toBe("accepted");
    expect(
      (await lifecycle.getActivePolicy("operations.dispatch_overflow"))?.version.id
    ).toBe(baselineVersion.id);
    await expect(
      lifecycle.deployPolicyVersion(
        "harborlight-dispatch",
        staged.policyVersion.policyVersion,
        reviewer
      )
    ).rejects.toThrow("deployPromotion");
    const deployResults = await Promise.allSettled([
      lifecycle.deployPromotion(staged.promotion.id, promoter),
      lifecycle.deployPromotion(staged.promotion.id, promoter)
    ]);
    expect(deployResults.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const secondDeployment = deployResults.find(result => result.status === "rejected");
    expect(secondDeployment?.status === "rejected" && secondDeployment.reason).toBeInstanceOf(ReferenceLifecycleConflictError);
    expect(
      (await lifecycle.getActivePolicy("operations.dispatch_overflow"))?.version.id
    ).toBe(staged.policyVersion.id);
    await expect(lifecycle.deployPolicyVersion("harborlight-dispatch",baselineVersion.policyVersion,promoter))
      .rejects.toThrow(/previously deployed/);
    const stagedContext = await lifecycle.createDecisionContext({
      contextKey:"staged:rollback-context",question:"Synthetic rollback case",
      decisionType:"operations.dispatch_overflow",stateSnapshot:{facts:[{objectValue:0.2}]},
      objective:{},learningContract
    },proposer);
    await lifecycle.rollbackPromotion(
      staged.promotion.id,
      "Restore the exact parent after the staged deployment exercise.",
      rollbackReviewer
    );
    expect(
      (await lifecycle.getActivePolicy("operations.dispatch_overflow"))?.version.id
    ).toBe(baselineVersion.id);

    await expect(lifecycle.recommend(stagedContext.contextKey,{recommendationKey:"rollback:stale"},proposer))
      .rejects.toThrow(/rolled-back/);
    const snapshot = await lifecycle.snapshot();
    expect(snapshot.rewardAggregates).toContainEqual(
      expect.objectContaining({
        policyVersionId: baselineVersion.id,
        episodeCount: 7,
        guardrailViolations: 1,
      })
    );
    expect(snapshot.eventChain.valid).toBe(true);
  });

  it("binds training and replay to the source reward contract and learning mode", async () => {
    const policyKey = "delay-replay";
    await lifecycle.createPolicy({ policyKey, label: "Dispatch delay", decisionType: policyKey }, proposer);
    const specification = { referencePolicy: { rules: [], defaultAction: "hold" } };
    const deploy = async (
      version: string,
      maximum: number,
      mode: DecisionLearningContract["mode"]
    ) => {
      const contract: DecisionLearningContract = {
        ...learningContract,
        mode,
        rewardSpec: [{
          ...rewardSpec[1]!,
          measureRef: "dispatch.delay",
          label: "Dispatch delay",
          maximum,
          required: true,
          unit: "minutes",
        }],
      };
      await lifecycle.createPolicyVersion(policyKey, {
        policyVersion: version,
        learningMode: mode,
        specification,
        rewardSpec: contract.rewardSpec,
        rationale: "Exercise a frozen decision contract.",
      }, proposer);
      await lifecycle.acceptPolicyVersion(policyKey, version, "Independent review", reviewer);
      const source = await lifecycle.deployPolicyVersion(policyKey, version, reviewer);
      return { contract, source };
    };
    const episode = async (contract: DecisionLearningContract, key: string) => {
      const context = await lifecycle.createDecisionContext({
        contextKey: key,
        question: "Hold dispatch?",
        decisionType: policyKey,
        stateSnapshot: { facts: [{ objectValue: 0.2 }] },
        objective: { minimize: "dispatch.delay" },
        learningContract: contract,
      }, proposer);
      if (contract.mode !== "supervised_feedback") {
        await expect(lifecycle.recommend(context.contextKey, {
          recommendationKey: key,
        }, proposer)).rejects.toThrow(/probability/);
      }
      const recommendation = await lifecycle.recommend(key, {
        recommendationKey: key,
        behaviorProbability: 1,
      }, proposer);
      const authorization = await lifecycle.authorizeRecommendation(
        recommendation.id, { rationale: "Approve synthetic hold.", conditions:[{executionEffect:"internal"}] }, reviewer
      );
      const opened = await lifecycle.openEpisode({
        episodeKey: key,
        contextKey: key,
        authorizedDecisionId: authorization.id,
        externalEffect: false,
      }, proposer);
      const observation = {
        measureRef: "dispatch.delay",
        observedValue: 20,
        observationWindow: "7d",
        sourceRefs: ["fixture://dispatch/delay"],
        observedAt: "2026-01-01T00:00:00Z",
      };
      await expect(lifecycle.recordObservation(opened.id, {
        ...observation, observedValue: 1, unit: "hours",
      }, proposer)).rejects.toThrow(/unit/);
      const stored = await lifecycle.recordObservation(opened.id, observation, proposer);
      expect(stored.unit).toBe("minutes");
      const assessment = await lifecycle.assessReward(opened.id, { assessmentKey: key }, rewardEngine);
      expect(assessment.lifecycleStatus).toBe(
        contract.rewardSpec[0]!.maximum! < 20 ? "guardrail_violation" : "complete"
      );
      await lifecycle.closeEpisode(opened.id, "Independent closure", reviewer);
      return { id: opened.id, recommendationId: recommendation.id };
    };
    const older = await deploy("1.0.0", 25, "supervised_feedback");
    const old = await episode(older.contract, "delay-25min");
    const tighter = await deploy("2.0.0", 15, "supervised_feedback");
    const current = await episode(tighter.contract, "delay-15min");
    const propose = (source: ReferencePolicyVersionRecord, id: string) =>
      lifecycle.createCandidate({
        candidateKey: "delay-candidate-" + source.id,
        policyKey,
        sourcePolicyVersionId: source.id,
        proposedPolicyVersion: source.policyVersion.replace(/0$/, "1"),
        proposedSpecification: specification,
        trainingEpisodeIds: [id],
        rationale: "Test compatibility before reuse.",
      }, proposer);
    await expect(propose(tighter.source, old.id)).rejects.toThrow(/training.*contract/);
    const candidate = await propose(tighter.source, current.id);
    await expect(lifecycle.evaluateCandidate(candidate.id, {
      evaluationKey: "delay-replay-old",
      holdoutEpisodeIds: [old.id],
    }, evaluator)).rejects.toThrow(/holdout.*contract/);
    await expect(lifecycle.evaluateCandidate(candidate.id, {
      evaluationKey: "delay-replay-overlap",
      holdoutEpisodeIds: [current.id.toUpperCase()],
    }, evaluator)).rejects.toThrow(/disjoint/);
    for (const [version, mode] of [
      ["3.0.0", "contextual_bandit"],
      ["4.0.0", "sequential_rl"],
    ] as const) {
      const changed = await deploy(version, 15, mode);
      await expect(propose(changed.source, current.id)).rejects.toThrow(/learning mode/);
      const logged = await episode(changed.contract, "delay-" + mode);
      const legacy = await episode(changed.contract, "delay-legacy-" + mode);
      await pool.query(
        "UPDATE t2k_reference.recommendations SET reasoning_trace = '{}'::jsonb WHERE id = $1",
        [legacy.recommendationId]
      );
      await expect(propose(changed.source, legacy.id)).rejects.toThrow(/probability/);
      const trial = await propose(changed.source, logged.id);
      await expect(lifecycle.evaluateCandidate(trial.id, {
        evaluationKey: "delay-replay-" + mode,
        holdoutEpisodeIds: [current.id],
      }, evaluator)).rejects.toThrow(/learning mode/);
    }
  });

  it("requires a fresh bound pass and rechecks the exact assessments before deployment", async () => {
    const candidate = await lifecycle.createCandidate({
      candidateKey: "candidate:replay-binding",
      policyKey: "harborlight-dispatch",
      sourcePolicyVersionId: baselineVersion.id,
      proposedPolicyVersion: "1.3.1",
      proposedSpecification: candidateSpecification,
      trainingEpisodeIds,
      rationale: "Review an earlier evaluation under the updated runtime.",
    }, proposer);
    const evaluate = (evaluationKey: string) => lifecycle.evaluateCandidate(
      candidate.id, { evaluationKey, holdoutEpisodeIds }, evaluator
    );
    const promote = () => lifecycle.promoteCandidate(candidate.id, {
      reviewRationale: "Stage only after independent evaluation.", deploy: false,
    }, promoter);
    // An intact audit chain is not enough if a replay reads a mutable episode snapshot.
    const holdoutId = holdoutEpisodeIds[0]!;
    const savedState = await pool.query<{state_snapshot:unknown}>("SELECT state_snapshot FROM t2k_reference.decision_episodes WHERE id=$1",[holdoutId]);
    await pool.query("UPDATE t2k_reference.decision_episodes SET state_snapshot='{\"facts\":[{\"objectValue\":0.999}]}'::jsonb WHERE id=$1",[holdoutId]);
    try {
      expect((await lifecycle.verifyEventChain()).valid).toBe(true);
      expect(await lifecycle.verifyFrozenArtifacts()).toMatchObject({valid:false,fullyBound:false,invalidEpisodeIds:[holdoutId]});
      await expect(evaluate("edited-holdout-context")).rejects.toThrow(/episode.*(context|snapshot|binding)/i);
    } finally {
      await pool.query("UPDATE t2k_reference.decision_episodes SET state_snapshot=$2::jsonb WHERE id=$1",[holdoutId,JSON.stringify(savedState.rows[0]!.state_snapshot)]);
    }
    const old = await evaluate("legacy-pass");
    await pool.query(
      "UPDATE t2k_reference.policy_evaluations SET metrics = metrics - 'evidenceHash' WHERE id = $1",
      [old.id]
    );
    await expect(promote()).rejects.toThrow(/bound replay evidence/);
    const fresh = await evaluate("bound-pass");
    expect(fresh.metrics.evidenceHash).toMatch(/^[0-9a-f]{64}$/);
    await pool.query("UPDATE t2k_reference.policy_evaluations SET evaluated_by_actor_id='human:substituted' WHERE id=$1",[fresh.id]);
    try { await expect(promote()).rejects.toThrow(/original bound evaluation audit receipt/); }
    finally { await pool.query("UPDATE t2k_reference.policy_evaluations SET evaluated_by_actor_id=$2 WHERE id=$1",[fresh.id,evaluator.actorId]); }
    await pool.query(
      "UPDATE t2k_reference.policy_evaluations SET lifecycle_status = 'failed' WHERE id = $1",
      [old.id]
    );
    await expect(promote()).rejects.toThrow(/any evaluation has failed/);
    await pool.query(
      "UPDATE t2k_reference.policy_evaluations SET lifecycle_status = 'passed' WHERE id = $1",
      [old.id]
    );
    const trainingId = trainingEpisodeIds[0]!;
    const oldObservation = await pool.query(
      "SELECT id, unit FROM t2k_reference.episode_observations WHERE decision_episode_id = $1",
      [trainingId]
    );
    const { id, unit } = oldObservation.rows[0]!;
    await pool.query(
      "UPDATE t2k_reference.episode_observations SET unit = 'percent' WHERE id = $1",
      [id]
    );
    try {
      await expect(promote()).rejects.toThrow(/reward contract/);
    } finally {
      await pool.query("UPDATE t2k_reference.episode_observations SET unit = $2 WHERE id = $1", [id, unit]);
    }
    const staged = await promote();
    await pool.query(
      "UPDATE t2k_reference.reasoning_policy_versions SET reward_spec = '[]'::jsonb WHERE id = $1",
      [staged.policyVersion.id]
    );
    try {
      await expect(lifecycle.deployPromotion(staged.promotion.id, reviewer))
        .rejects.toThrow(/evaluated policy version/);
    } finally {
      await pool.query(
        "UPDATE t2k_reference.reasoning_policy_versions SET reward_spec = $2 WHERE id = $1",
        [staged.policyVersion.id, JSON.stringify(staged.policyVersion.rewardSpec)]
      );
    }
    // A later assessment with the same contract and observation set is still
    // different evidence from the one that the human evaluator inspected.
    const replacementId = randomUUID();
    await pool.query(
      `INSERT INTO t2k_reference.reward_assessments (
         id, decision_episode_id, assessment_key, reward_spec_hash, observation_set_hash,
         dimensions, scalar_reward, evaluation_reward, attribution,
         lifecycle_status, assessed_by_actor_type, assessed_by_actor_id, assessed_at
       )
       SELECT $1, decision_episode_id, 'later', reward_spec_hash, observation_set_hash,
              dimensions, scalar_reward, evaluation_reward, attribution,
              lifecycle_status, assessed_by_actor_type, assessed_by_actor_id, NOW() + INTERVAL '1 day'
       FROM t2k_reference.reward_assessments WHERE decision_episode_id = $2 LIMIT 1`,
      [replacementId, holdoutEpisodeIds[0]]
    );
    try {
      await expect(lifecycle.deployPromotion(staged.promotion.id, reviewer))
        .rejects.toThrow(/same replay evidence/);
      expect((await lifecycle.getActivePolicy("operations.dispatch_overflow"))?.version.id)
        .toBe(baselineVersion.id);
    } finally {
      await pool.query("DELETE FROM t2k_reference.reward_assessments WHERE id = $1", [replacementId]);
    }
  });

  it("does not promote a high-pressure action never observed in that changed slice", async () => {
    const candidate = await lifecycle.createCandidate({
      candidateKey: "cold-start-support",policyKey:"harborlight-dispatch",
      sourcePolicyVersionId:baselineVersion.id,proposedPolicyVersion:"1.3.99",
      // Hold is observed at low pressure only. It cannot borrow that support
      // for high-pressure decisions that formerly chose overtime.
      proposedSpecification:{referencePolicy:{rules:[],defaultAction:"hold",evaluation}},
      trainingEpisodeIds,rationale:"Synthetic cold-start support negative control.",
    },proposer);
    const replay=await lifecycle.evaluateCandidate(candidate.id,{evaluationKey:"cold-start-support",holdoutEpisodeIds},evaluator);
    expect(replay.lifecycleStatus).toBe("needs_review");
    expect(replay.metrics.candidate.coverage).toBe(0.2);
    expect(replay.metrics.improvementConfidenceLower).toBeGreaterThan(evaluation.minimumImprovement);
    expect(replay.metrics.changedActionSupport).toEqual([{
      baselineAction:"authorize_overtime",candidateAction:"hold",episodeCount:16,
      baselineMatchingEpisodes:10,candidateMatchingEpisodes:0,baselineCoverage:0.625,candidateCoverage:0,sufficient:false,
    }]);
    await expect(lifecycle.promoteCandidate(candidate.id,{reviewRationale:"Cold start must not promote.",deploy:true},promoter))
      .rejects.toThrow(/passing evaluation/);
    expect((await lifecycle.getActivePolicy("operations.dispatch_overflow"))?.version.id).toBe(baselineVersion.id);
  });

  it("does not promote on a changed action that was stored without its chance", async () => {
    // The deployed baseline chose overtime by its own rule, so there was no draw and no chance to log.
    const unlogged = await persistEpisode({
      cohort: "unlogged", queuePressure: 0.7, expectedAction: "authorize_overtime", observedRate: 0.2, baselineRate: 0.4,
    }, behaviorFixtures.length + baselineFixtures.length);
    const candidate = await lifecycle.createCandidate({
      candidateKey: "unlogged-chance", policyKey: "harborlight-dispatch",
      sourcePolicyVersionId: baselineVersion.id, proposedPolicyVersion: "1.3.98",
      proposedSpecification: candidateSpecification, trainingEpisodeIds,
      rationale: "Synthetic negative control for the logged chance.",
    }, proposer);
    const evaluate = (evaluationKey: string) => lifecycle.evaluateCandidate(candidate.id,
      { evaluationKey, holdoutEpisodeIds: [...holdoutEpisodeIds, unlogged.episodeId] }, evaluator);
    const replay = await evaluate("unlogged-chance");
    expect(replay.lifecycleStatus).toBe("needs_review");
    expect(replay.metrics.warnings).toEqual([expect.stringContaining("In 1 of 17 episodes with a changed action")]);
    await expect(lifecycle.promoteCandidate(candidate.id, { reviewRationale: "Must not promote." }, promoter))
      .rejects.toThrow(/passing evaluation/);

    const setChance = (value: number) => pool.query(
      "UPDATE t2k_reference.recommendations SET behavior_probability = $2 WHERE id = $1", [unlogged.recommendationId, value]);
    await setChance(0.5);
    try {
      expect((await lifecycle.verifyEventChain()).valid).toBe(true);
      expect(await lifecycle.verifyFrozenArtifacts()).toMatchObject({ valid: false, invalidAuthorizationIds: [unlogged.authorizationId] });
      await expect(evaluate("edited-chance")).rejects.toThrow(/logged chance no longer matches the audit record/);
    } finally {
      await setChance(1);
    }
    expect((await lifecycle.verifyFrozenArtifacts()).invalidAuthorizationIds).toEqual([]);
  });

  it("checks the promoted rollback target before changing any active version", async () => {
    const deploy = async (
      version: string,
      source: ReferencePolicyVersionRecord,
      proposedSpecification: typeof candidateSpecification
    ) => {
      const candidate = await lifecycle.createCandidate({
        candidateKey: "rollback-target:" + version,
        policyKey: "harborlight-dispatch",
        sourcePolicyVersionId: source.id,
        proposedPolicyVersion: version,
        proposedSpecification,
        trainingEpisodeIds,
        rationale: "Test consecutive promotions.",
      }, proposer);
      const replay = await lifecycle.evaluateCandidate(candidate.id, {
        evaluationKey: "rollback-target:" + version,
        holdoutEpisodeIds,
      }, evaluator);
      expect(replay.lifecycleStatus).toBe("passed");
      const deployed = await lifecycle.promoteCandidate(candidate.id, {
        reviewRationale: "Independently approved for deployment.",
      }, promoter);
      return { ...deployed, replay };
    };
    // The old fixture used an unobserved high-pressure hold action, which
    // appeared to improve simply by avoiding negative overtime contributions.
    // Construct two synthetic, genuinely supported changed slices instead.
    // This is a deterministic test of rollback plumbing, not policy training.
    const firstSlice = [
      ...Array.from({length:5},(_,i)=>0.61+i*0.01),
      ...Array.from({length:3},(_,i)=>0.72+i*0.01),
    ];
    const prior = await deploy("1.3.2", baselineVersion, {
      referencePolicy: {
        rules: [
          {all:[{path:"facts.0.objectValue",operator:"in",value:firstSlice}],action:"rebalance_route"},
          ...baselineSpecification.referencePolicy.rules,
        ],
        defaultAction: "hold", evaluation,
      },
    });
    const current = await deploy("1.3.3", prior.policyVersion, candidateSpecification);
    const rollback = () => lifecycle.rollbackPromotion(
      current.promotion.id, "Restore the previous candidate.", rollbackReviewer
    );
    const activeId = async () =>
      (await lifecycle.getActivePolicy("operations.dispatch_overflow"))?.version.id;
    const before = await lifecycle.verifyEventChain();
    await pool.query(
      "UPDATE t2k_reference.policy_evaluations SET metrics = metrics - 'evidenceHash' WHERE id = $1",
      [prior.replay.id]
    );
    try {
      await expect(rollback()).rejects.toThrow(/bound replay evidence/);
      expect(await activeId()).toBe(current.policyVersion.id);
      expect(await lifecycle.verifyEventChain()).toEqual(before);
    } finally {
      await pool.query(
        "UPDATE t2k_reference.policy_evaluations SET metrics = $2 WHERE id = $1",
        [prior.replay.id, JSON.stringify(prior.replay.metrics)]
      );
    }
    await rollback();
    expect(await activeId()).toBe(prior.policyVersion.id);
    await lifecycle.rollbackPromotion(
      prior.promotion.id, "Restore the human-approved baseline.", rollbackReviewer
    );
    expect(await activeId()).toBe(baselineVersion.id);
  });

  it("does not record v3 when a required reconciliation constraint is missing", async () => {
    await pool.query(
      "DELETE FROM t2k_reference.schema_migrations WHERE version = 3"
    );
    await pool.query(
      `ALTER TABLE t2k_reference.reconciliation_activations
       DROP CONSTRAINT t2k_reference_reconciliation_activation_target_object_fk`
    );
    await expect(lifecycle.migrate()).rejects.toThrow(
      "missing required constraints"
    );
    expect(
      (
        await pool.query(
          "SELECT 1 FROM t2k_reference.schema_migrations WHERE version = 3"
        )
      ).rowCount
    ).toBe(0);
    await pool.query(
      `ALTER TABLE t2k_reference.reconciliation_activations
       ADD CONSTRAINT t2k_reference_reconciliation_activation_target_object_fk
       FOREIGN KEY (activated_revision_id, canonical_object_id)
       REFERENCES t2k_reference.reconciliation_revisions(
         id, canonical_object_id
       )`
    );
    expect(await lifecycle.migrate()).toBe(3);
  });

  it("keeps 0.4.1 inserts compatible while quarantining the latest unbound assessment", async () => {
    const aggregateEpisodeCount = async () =>
      (await lifecycle.snapshot()).rewardAggregates.reduce(
        (sum, aggregate) => sum + aggregate.episodeCount,
        0
      );
    const insertLegacyUnboundAssessment = async (
      episodeId: string,
      suffix: string
    ) => {
      await pool.query(
         `INSERT INTO t2k_reference.reward_assessments (
           id, decision_episode_id, assessment_key, reward_spec_hash,
           dimensions, scalar_reward, evaluation_reward, attribution,
           lifecycle_status, assessed_by_actor_type, assessed_by_actor_id,
           assessed_at
         )
         SELECT $1, decision_episode_id, assessment_key || $3, reward_spec_hash,
                dimensions, scalar_reward, evaluation_reward, attribution,
                lifecycle_status, assessed_by_actor_type,
                assessed_by_actor_id, NOW() + INTERVAL '1 day'
         FROM t2k_reference.reward_assessments
         WHERE decision_episode_id = $2
         ORDER BY assessed_at DESC, id DESC
         LIMIT 1`,
        [randomUUID(), episodeId, suffix]
      );
    };

    const createLegacyGateCandidate = async (version: string) => {
      const candidate = await lifecycle.createCandidate(
        {
          candidateKey: `candidate:legacy-gate:${version}`,
          policyKey: "harborlight-dispatch",
          sourcePolicyVersionId: baselineVersion.id,
          proposedPolicyVersion: version,
          proposedSpecification: candidateSpecification,
          trainingEpisodeIds,
          rationale: "Prepare a transition-time legacy evidence check.",
        },
        proposer
      );
      await lifecycle.evaluateCandidate(
        candidate.id,
        {
          evaluationKey: `replay:legacy-gate:${version}`,
          holdoutEpisodeIds,
        },
        evaluator
      );
      return candidate;
    };

    const stagedCandidate = await createLegacyGateCandidate("1.4.0");
    const staged = await lifecycle.promoteCandidate(
      stagedCandidate.id,
      {
        reviewRationale: "Stage the candidate before evidence becomes unbound.",
        deploy: false,
      },
      promoter
    );
    const proposedCandidate = await createLegacyGateCandidate("1.5.0");
    const before = await aggregateEpisodeCount();
    const unknownBefore = (await lifecycle.snapshot()).rewardEvidenceSummaries.reduce((n,row)=>n+row.unknownOutcomeCount,0);
    await insertLegacyUnboundAssessment(
      trainingEpisodeIds[0]!,
      ":legacy-unbound-training"
    );
    await insertLegacyUnboundAssessment(
      holdoutEpisodeIds[0]!,
      ":legacy-unbound-holdout"
    );
    await expect(
      lifecycle.promoteCandidate(
        proposedCandidate.id,
        { reviewRationale: "Unbound evidence must block promotion." },
        promoter
      )
    ).rejects.toThrow("latest reward assessment to bind its observation set");
    await expect(
      lifecycle.deployPromotion(staged.promotion.id, reviewer)
    ).rejects.toThrow("latest reward assessment to bind its observation set");

    await expect(
      lifecycle.createCandidate(
        {
          candidateKey: "candidate:legacy-unbound-training",
          policyKey: "harborlight-dispatch",
          sourcePolicyVersionId: baselineVersion.id,
          proposedPolicyVersion: "1.6.0",
          proposedSpecification: candidateSpecification,
          trainingEpisodeIds,
          rationale: "Unbound legacy evidence must not train a candidate.",
        },
        proposer
      )
    ).rejects.toThrow("Every training episode must be closed, rewarded");

    const candidate = await lifecycle.createCandidate(
      {
        candidateKey: "candidate:legacy-unbound-holdout",
        policyKey: "harborlight-dispatch",
        sourcePolicyVersionId: baselineVersion.id,
        proposedPolicyVersion: "1.6.0",
        proposedSpecification: candidateSpecification,
        trainingEpisodeIds: trainingEpisodeIds.slice(1),
        rationale: "Bound training evidence prepares the holdout quarantine test.",
      },
      proposer
    );
    await expect(
      lifecycle.evaluateCandidate(
        candidate.id,
        {
          evaluationKey: "replay:legacy-unbound-holdout",
          holdoutEpisodeIds,
        },
        evaluator
      )
    ).rejects.toThrow("Every holdout episode must be closed, rewarded");

    expect(await aggregateEpisodeCount()).toBe(before - 2);
    expect((await lifecycle.snapshot()).rewardEvidenceSummaries.reduce((n,row)=>n+row.unknownOutcomeCount,0)).toBe(unknownBefore+2);
  });
  it("binds the validated pre-await policy/context snapshots to canonical persisted evidence and an independently retained event prefix", async () => {
    const policyKey = "synthetic-frozen-integrity";
    await lifecycle.createPolicy({ policyKey, label:"Synthetic integrity fixture", decisionType:policyKey }, proposer);
    const spec = structuredClone(behaviorSpecification);
    const mutableReward = structuredClone(rewardSpec);
    const pendingPolicy = lifecycle.createPolicyVersion(policyKey, {
      policyVersion:"1.0.0", learningMode:"supervised_feedback", specification:spec, rewardSpec:mutableReward,
      rationale:"Frozen policy fixture.",
    }, proposer);
    // Ordinary caller reuse of its object after API invocation must not alter
    // the validated artifact while the persistence promise acquires a client.
    spec.referencePolicy.defaultAction = "rebalance_route";
    mutableReward[0]!.weight = 2;
    const version = await pendingPolicy;
    expect(version.specification).toEqual(behaviorSpecification);
    expect(version.rewardSpec).toEqual(rewardSpec);
    expect(version.contentHash).toBe(semanticHash({ policyKey, policyVersion:version.policyVersion,
      learningMode:version.learningMode, specification:version.specification, rewardSpec:version.rewardSpec, parentContentHash:null }));
    await lifecycle.acceptPolicyVersion(policyKey, version.policyVersion, "Independent fixture review.", reviewer);
    await lifecycle.deployPolicyVersion(policyKey, version.policyVersion, reviewer);
    const stateSnapshot = { facts:[{ objectValue:0.2 }] };
    const objective = { maximize:"original" };
    const authority = { domain:"original" };
    const constraints = ["original"];
    const mutableContract = structuredClone(learningContract);
    const creation = lifecycle.createDecisionContext({ contextKey:"synthetic-frozen-context",question:"  Trim this question  ",
      decisionType:policyKey,stateSnapshot,objective,requiredAuthority:authority,constraints,learningContract:mutableContract }, proposer);
    stateSnapshot.facts[0]!.objectValue = 0.9;
    objective.maximize = "changed"; authority.domain = "changed"; constraints.push("changed");
    mutableContract.rewardSpec[0]!.weight = 3;
    const context = await creation;
    expect(context).toMatchObject({ question:"Trim this question", stateSnapshot:{facts:[{objectValue:0.2}]},
      objective:{maximize:"original"}, requiredAuthority:{domain:"original"},constraints:["original"],learningContract });
    expect(context.contextHash).toBe(semanticHash({
      contextKey: context.contextKey, question:context.question, decisionType:context.decisionType,
      stateSnapshot:context.stateSnapshot, objective:context.objective, constraints:context.constraints,
      requiredAuthority:context.requiredAuthority, learningContract:context.learningContract,
      activePolicy:{policyVersionId:version.id, policyVersion:version.policyVersion,
        contentHash:version.contentHash,specification:version.specification},
    }));
    const anchor = await lifecycle.verifyEventChain();
    expect(anchor.valid).toBe(true);
    const recommendation = await lifecycle.recommend(context.contextKey, {recommendationKey:"synthetic-frozen-recommend"}, proposer);
    expect(recommendation.proposedAction).toBe("hold");
    const authorization = await lifecycle.authorizeRecommendation(recommendation.id,{rationale:"Independent fixture.",conditions:[{executionEffect:"internal"}]},reviewer);
    const episode = await lifecycle.openEpisode({episodeKey:"synthetic-frozen-episode", contextKey:context.contextKey,
      authorizedDecisionId:authorization.id,externalEffect:false},proposer);
    expect(episode.stateSnapshot).toEqual(context.stateSnapshot);
    const observation = await lifecycle.recordObservation(episode.id,{measureRef:rewardSpec[0]!.measureRef, observedValue:0.8,
      baselineValue:0.7,unit:"ratio",observationWindow:"7d",sourceRefs:["fixture://frozen-observation"],observedAt:"2026-02-01T00:00:00Z"},proposer);
    expect(await lifecycle.verifyFrozenArtifacts()).toMatchObject({valid:true,fullyBound:true,invalidPolicyVersionIds:[],invalidContextIds:[],invalidAuthorizationIds:[],invalidObservationIds:[]});
    // Ordinary row mutation leaves the separate unkeyed event chain intact;
    // the content verifier must still detect it and block subsequent use.
    await pool.query("UPDATE t2k_reference.authorized_decisions SET selected_action='rebalance_route' WHERE id=$1",[authorization.id]);
    try {
      expect((await lifecycle.verifyEventChain()).valid).toBe(true);
      expect(await lifecycle.verifyFrozenArtifacts()).toMatchObject({valid:false,fullyBound:false,invalidAuthorizationIds:[authorization.id]});
      await expect(lifecycle.assessReward(episode.id,{assessmentKey:"edited-auth"},rewardEngine)).rejects.toThrow(/authorized action/i);
    } finally {
      await pool.query("UPDATE t2k_reference.authorized_decisions SET selected_action=$2 WHERE id=$1",[authorization.id,authorization.selectedAction]);
    }
    await pool.query("UPDATE t2k_reference.episode_observations SET observed_value='0.1'::jsonb WHERE id=$1",[observation.id]);
    try {
      expect((await lifecycle.verifyEventChain()).valid).toBe(true);
      expect(await lifecycle.verifyFrozenArtifacts()).toMatchObject({valid:false,fullyBound:false,invalidObservationIds:[observation.id]});
      await expect(lifecycle.assessReward(episode.id,{assessmentKey:"edited-observation"},rewardEngine)).rejects.toThrow(/observation content/i);
    } finally {
      await pool.query("UPDATE t2k_reference.episode_observations SET observed_value=$2::jsonb WHERE id=$1",[observation.id,JSON.stringify(observation.observedValue)]);
    }
    await lifecycle.assessReward(episode.id,{assessmentKey:"original-observation"},rewardEngine);
    expect(await lifecycle.verifyFrozenArtifacts()).toMatchObject({valid:true,fullyBound:true,invalidAuthorizationIds:[],invalidObservationIds:[]});
    const guardrailObservation=await lifecycle.recordObservation(episode.id,{measureRef:rewardSpec[1]!.measureRef,observedValue:0.9,unit:"ratio",
      observationWindow:"7d",sourceRefs:["fixture://guardrail-violation"],observedAt:"2026-02-02T00:00:00Z"},proposer);
    // The audit event survives a deleted observation. An orphaned optional
    // guardrail observation must not turn a known violation into a complete reward.
    const saved = await pool.query<{record:unknown}>("SELECT to_jsonb(o) AS record FROM t2k_reference.episode_observations o WHERE id=$1",[guardrailObservation.id]);
    await pool.query("DELETE FROM t2k_reference.episode_observations WHERE id=$1",[guardrailObservation.id]);
    try {
      expect((await lifecycle.verifyEventChain()).valid).toBe(true);
      expect(await lifecycle.verifyFrozenArtifacts()).toMatchObject({valid:false,fullyBound:false,orphanObservationEventIds:[expect.any(String)]});
      await expect(lifecycle.assessReward(episode.id,{assessmentKey:"deleted-guardrail"},rewardEngine)).rejects.toThrow(/observation.*(missing|removed|deleted)/i);
    } finally {
      await pool.query("INSERT INTO t2k_reference.episode_observations SELECT * FROM jsonb_populate_record(NULL::t2k_reference.episode_observations,$1::jsonb)",[JSON.stringify(saved.rows[0]!.record)]);
    }
    const penalty=await lifecycle.assessReward(episode.id,{assessmentKey:"categorical-guardrail"},rewardEngine);
    expect(penalty).toMatchObject({lifecycleStatus:"guardrail_violation",scalarReward:null,evaluationReward:-1});
    await lifecycle.closeEpisode(episode.id,"Synthetic terminal guardrail reviewed.",reviewer);
    expect((await lifecycle.snapshot()).rewardEvidenceSummaries).toContainEqual(expect.objectContaining({
      policyVersionId:version.id,episodeCount:1,observedRewardCount:0,guardrailViolationCount:1,unknownOutcomeCount:0,
      observedRewardMean:null,penalizedEvaluationUtilityMean:-1,confidenceInterval:null
    }));
    expect(await lifecycle.verifyEventChain({eventCount:anchor.eventCount,headHash:anchor.headHash})).toMatchObject({valid:true,anchorMatched:true});
    expect(await lifecycle.verifyEventChain({eventCount:anchor.eventCount,headHash:"a".repeat(64)})).toMatchObject({valid:false,anchorMatched:false,invalidSequence:null});
    expect(await lifecycle.verifyEventChain({eventCount:anchor.eventCount+1000,headHash:anchor.headHash})).toMatchObject({valid:false,anchorMatched:false});
    await expect(lifecycle.verifyEventChain({eventCount:-1,headHash:anchor.headHash})).rejects.toThrow("anchor");
  });
  it("keeps receipt hashes and event verification stable across timezone, parser and isolation settings", async () => {
    const independent = new Pool({
      connectionString:databaseUrl,
      max:4,
      options:"-c timezone=America/Los_Angeles -c default_transaction_isolation=repeatable\\ read",
      types:{getTypeParser:(oid:number,format?: "text" | "binary") =>
        oid === 1184 && format !== "binary" ? ((raw:string) => raw) : types.getTypeParser(oid,format as "text")}
    });
    const independentLifecycle = new PostgresReferenceLifecycle({pool:independent});
    try {
      const config = await independent.query("SHOW default_transaction_isolation");
      expect(config.rows[0]?.default_transaction_isolation).toBe("repeatable read");
      const anchor = await lifecycle.verifyEventChain();
      const unicodeActor = {actorType:"human" as const,actorId:"human:révision-审查-😀"};
      await expect(independentLifecycle.createPolicy({policyKey:"invalid-unicode",decisionType:"invalid-unicode",
        label:"Invalid\uD800"},unicodeActor)).rejects.toBeInstanceOf(ReferenceLifecycleValidationError);

      const policies = await Promise.all(Array.from({length:5}, (_, index) =>
        independentLifecycle.createPolicy({policyKey:"timezone:"+index,
          decisionType:"timezone:"+index,label:"Épreuve 中文 "+index},unicodeActor)
      ));
      expect(policies.every(policy=>policy.createdAt.endsWith("Z"))).toBe(true);
      expect(await independentLifecycle.verifyEventChain({eventCount:anchor.eventCount,headHash:anchor.headHash}))
        .toMatchObject({valid:true,anchorMatched:true,eventCount:anchor.eventCount+5});
      const active = await lifecycle.getActivePolicy("operations.dispatch_overflow");
      const independentActive = await independentLifecycle.getActivePolicy("operations.dispatch_overflow");
      expect(independentActive?.version.deployedAt).toBe(active?.version.deployedAt);
      expect(independentActive?.version.deployedAt).toMatch(/Z$/);
      const receipt = (await pool.query("SELECT id FROM t2k_reference.execution_receipts ORDER BY id LIMIT 1")).rows[0]!;
      const create = (key:string, runtime:PostgresReferenceLifecycle) => {
        const body = {proposalKey:key, objectType:"timezone-test",objectKey:key,
          proposedContent:{fixture:true},evidence:{source:"fixture://timezone",unicode:"é审查😀"},
          executionReceiptIds:[receipt.id],requiredReviewerRole:"reviewer",rationale:"Check UTC projection."};
        return runtime.createReconciliationProposal({...body,idempotencyKey:key,proposalHash:computeReferenceReconciliationProposalHash(body)},unicodeActor);
      };
      const [utc,other] = await Promise.all([create("timezone:utc", lifecycle),create("timezone:west",independentLifecycle)]);
      expect(other.executionReceipts[0]?.receiptDigest).toBe(utc.executionReceipts[0]?.receiptDigest);
      expect(other.executionReceipts[0]?.receiptSnapshot).toEqual(utc.executionReceipts[0]?.receiptSnapshot);
      expect((await independentLifecycle.verifyEventChain()).valid).toBe(true);
    } finally { await independent.end(); }
  });

  it("settles a sole unknown connector receipt without altering original delivery", async () => {
    const context = await lifecycle.createDecisionContext({
      contextKey:"sole-pending-context",question:"Reconcile synthetic delivery",
      decisionType:"operations.dispatch_overflow",stateSnapshot:{facts:[{objectValue:0.2}]},
      objective:{},learningContract
    },proposer);
    const recommendation = await lifecycle.recommend(context.contextKey,{recommendationKey:"sole-pending-recommendation"},proposer);
    const authorization = await lifecycle.authorizeRecommendation(recommendation.id,{rationale:"Review synthetic effect"},reviewer);
    const episode = await lifecycle.openEpisode({episodeKey:"sole-pending-episode",contextKey:context.contextKey,
      authorizedDecisionId:authorization.id},proposer);
    const delivery = {receiptKey:"sole-pending",idempotencyKey:"sole-pending",connectorRef:"synthetic",
      outcome:"unknown" as const,reconciliationStatus:"pending" as const,
      requestHash:"synthetic-request",responseHash:"synthetic-response",rollbackContract:{restore:true},
      receivedAt:"2026-02-01T00:00:00Z"};
    await lifecycle.recordObservation(episode.id,{measureRef:rewardSpec[0]!.measureRef,
      observedValue:0.8,baselineValue:0.7,unit:"ratio",observationWindow:"7d",
      sourceRefs:["fixture://external-observation"], observedAt:"2026-02-03T00:00:00Z"},proposer);
    await lifecycle.assessReward(episode.id,{assessmentKey:"sole-pending",attribution:{method:"synthetic"}},rewardEngine);
    await expect(lifecycle.closeEpisode(episode.id,"No connector receipt",reviewer)).rejects.toThrow(/reconciled receipt/);
    await pool.query("UPDATE t2k_reference.decision_episodes SET external_effect=false WHERE id=$1",[episode.id]);
    try {
      expect((await lifecycle.verifyEventChain()).valid).toBe(true);
      expect(await lifecycle.verifyFrozenArtifacts()).toMatchObject({valid:false,fullyBound:false,invalidEpisodeIds:[episode.id]});
      await expect(lifecycle.closeEpisode(episode.id,"External effect flag changed",reviewer)).rejects.toThrow(/external.effect|episode.*binding|episode.*receipt|internal.only/i);
    } finally {
      await pool.query("UPDATE t2k_reference.decision_episodes SET external_effect=true WHERE id=$1",[episode.id]);
    }
    const original = await lifecycle.recordExecutionReceipt(episode.id,delivery,proposer);    await expect(lifecycle.closeEpisode(episode.id,"Still unresolved",reviewer)).rejects.toThrow(/reconciled receipt/);
    await lifecycle.settleExecutionReceipt(original.id,{outcome:"succeeded",
      evidence:{source:"fixture://terminal-confirmation"},rationale:"Independent terminal evidence"},reviewer);
    await expect(lifecycle.closeEpisode(episode.id,"Terminal and observed",reviewer)).resolves.toMatchObject({lifecycleStatus:"closed"});
    expect(await lifecycle.recordExecutionReceipt(episode.id,{...delivery,receivedAt:"2026-01-31T16:00:00-08:00"},proposer)).toEqual(original);
  });

  it("pages one policy collection with an immutable membership boundary, explicit scope and no partial oversized results", async () => {
    const policyKey="scoped-pagination-fixture";
    const record=await lifecycle.createPolicy({policyKey,decisionType:policyKey,label:"Scoped page fixture"},proposer);
    const version=async(n:number)=>lifecycle.createPolicyVersion(policyKey,{
      policyVersion:`1.0.${n}`,learningMode:"supervised_feedback",specification:behaviorSpecification,
      rewardSpec,rationale:"Synthetic paging fixture version "+n
    },proposer);
    const [one,two,three]=[await version(1),await version(2),await version(3)];
    const first=await lifecycle.snapshotPage({policyKey,collection:"policyVersions",limit:1});
    expect(first.scope).toEqual({policyKey,policyId:record.id,collection:"policyVersions"});
    expect(first.rows.map(row=>row.record.id)).toEqual([one.id]);
    expect(first.nextCursor).not.toBeNull();
    expect(first.consistency).toBe("event-bounded-membership-current-row-values");
    const appended=await version(4);
    await lifecycle.acceptPolicyVersion(policyKey,two.policyVersion,"Independent fixture.",reviewer);
    const second=await lifecycle.snapshotPage({policyKey,collection:"policyVersions",limit:1,cursor:first.nextCursor!});
    expect(second.rows.map(row=>row.record.id)).toEqual([two.id]);
    expect(second.rows[0]!.record).toMatchObject({lifecycleStatus:"accepted"});
    expect(second.throughEventSequence).toBe(first.throughEventSequence);
    expect(BigInt(second.readAtEventSequence)).toBeGreaterThan(BigInt(first.readAtEventSequence));
    const third=await lifecycle.snapshotPage({policyKey,collection:"policyVersions",limit:1,cursor:second.nextCursor!});
    expect(third.rows.map(row=>row.record.id)).toEqual([three.id]);
    expect(third.nextCursor).toBeNull();
    const fresh=await lifecycle.snapshotPage({policyKey,collection:"policyVersions",limit:100});
    expect(fresh.rows.map(row=>row.record.id)).toEqual([one.id,two.id,three.id,appended.id]);
    const large=await lifecycle.createPolicyVersion(policyKey,{policyVersion:"1.0.5",learningMode:"supervised_feedback",
      specification:behaviorSpecification,rewardSpec,rationale:"x".repeat(50_000)},proposer);
    // An oversized lookahead must not prevent a small current page. Its own
    // page must fail closed under this caller's lower byte limit.
    const prefix=await lifecycle.snapshotPage({policyKey,collection:"policyVersions",limit:4},{maxRows:4,maxBytes:16_000});
    expect(prefix.rows.map(row=>row.record.id)).toEqual([one.id,two.id,three.id,appended.id]);
    expect(prefix.nextCursor).not.toBeNull();
    await expect(lifecycle.snapshotPage({policyKey,collection:"policyVersions",limit:1,cursor:prefix.nextCursor!},
      {maxRows:1,maxBytes:16_000})).rejects.toThrow("No partial rows");
    const big=await lifecycle.snapshotPage({policyKey,collection:"policyVersions",limit:1,cursor:prefix.nextCursor!});
    expect(big.rows.map(row=>row.record.id)).toEqual([large.id]);
    await expect(lifecycle.snapshotPage({policyKey:"harborlight-dispatch",collection:"policyVersions",cursor:first.nextCursor!})).rejects.toThrow("does not belong");
    await expect(lifecycle.snapshotPage({policyKey,collection:"contexts",cursor:first.nextCursor!})).rejects.toThrow("Invalid scoped snapshot");
    await expect(lifecycle.snapshotPage({policyKey,collection:"policyVersions",cursor:{...first.nextCursor!,afterEventSequence:"0"}})).rejects.toThrow("Invalid scoped snapshot");
    await expect(lifecycle.snapshotPage({policyKey,collection:"policyVersions",limit:1},{maxRows:1,maxBytes:10})).rejects.toThrow("No partial rows");
    await expect(lifecycle.snapshotPage({policyKey,collection:"policyVersions",limit:101})).rejects.toThrow("row bound");
    // Read every collection of the existing synthetic governed lifecycle,
    // including versions created by staged/active promotion events.
    for (const collection of ["policyVersions","contexts","episodes","candidates","evaluations","promotions"] as const) {
      const seen=new Set<string>(); let cursor;
      do {
        const page=await lifecycle.snapshotPage({policyKey:"harborlight-dispatch",collection,limit:5,cursor});
        for(const row of page.rows){expect(seen.has(row.record.id)).toBe(false);seen.add(row.record.id);}
        cursor=page.nextCursor??undefined;
      }while(cursor);
      expect(seen.size).toBeGreaterThan(0);
      expect(seen.has(one.id)).toBe(false);
    }
  });

});
