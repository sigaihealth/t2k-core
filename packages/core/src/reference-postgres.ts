import { createHash, randomUUID } from "node:crypto";

import { Pool, type PoolClient, type PoolConfig, type QueryResultRow } from "pg";

import { compareCanonicalStrings } from "./compiler.js";
import {
  aggregatePolicyRewards,
  summarizeReferenceRewardEvidence,
  evaluateReferencePolicy,
  evaluateReferenceReplay,
  parseReferencePolicySpecification,
  type PolicyRewardAggregate,
  type ReferenceRewardEvidenceSummary,
  type ReferenceRewardEvidenceSample,
  type ReferenceReplayResult,
} from "./reference-policy.js";
import { unloggedChanceWarning } from "./reference-replay-warnings.js";
import {
  evaluateReferenceReward,
  type ReferenceRewardEvaluation,
} from "./reference-reward.js";
import {
  REFERENCE_LIFECYCLE_SCHEMA_SQL,
  REFERENCE_LIFECYCLE_SCHEMA_VERSION,
} from "./reference-postgres-schema.js";
import { parseExplicitTimestamp } from "./reference-time.js";
import type {
  DecisionLearningContract,
  DecisionLearningMode,
  JsonObject,
  JsonValue,
  RewardDimensionSpec,
} from "./types.js";

const GENESIS_EVENT_HASH = "0".repeat(64);
const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const UUID_CANONICAL_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type ReferenceActorType = "human" | "agent" | "system";

export interface ReferenceLifecycleActor {
  actorType: ReferenceActorType;
  actorId: string;
}

export interface PostgresReferenceLifecycleOptions {
  connectionString?: string;
  pool?: Pool;
  applicationName?: string;
  maxConnections?: number;
  ssl?: PoolConfig["ssl"];
}

export interface ReferenceReconciliationProposalHashInput {
  proposalKey: string;
  objectType: string;
  objectKey: string;
  baseRevisionId?: string | null;
  proposedContent: JsonObject;
  /** Immutable caller evidence, including source-mapping receipt bodies or hashes. */
  evidence: JsonObject;
  /**
   * IDs from this lifecycle's persisted execution_receipts table. Each linked
   * row is snapshotted and independently digested with the proposal. This is
   * not a persistence API for in-memory SourceMappingReceipt values.
   */
  executionReceiptIds?: string[];
  requiredReviewerRole: string;
  rationale: string;
}

export interface ReferenceReconciliationObjectRecord {
  id: string;
  objectType: string;
  objectKey: string;
  activeRevisionId: string | null;
  createdByActorType: ReferenceActorType;
  createdByActorId: string;
  createdAt: string;
  updatedAt: string;
}

export interface ReferenceReconciliationProposalRecord {
  id: string;
  proposalKey: string;
  idempotencyKey: string;
  canonicalObjectId: string;
  objectType: string;
  objectKey: string;
  baseRevisionId: string | null;
  proposedContent: JsonObject;
  contentHash: string;
  evidence: JsonObject;
  executionReceiptIds: string[];
  executionReceipts: ReferenceReconciliationExecutionReceiptEvidence[];
  executionEvidenceHash: string;
  requiredReviewerRole: string;
  rationale: string;
  proposalHash: string;
  proposedByActorType: ReferenceActorType;
  proposedByActorId: string;
  createdAt: string;
}

export interface ReferenceReconciliationDispositionRecord {
  id: string;
  proposalId: string;
  dispositionVersion: number;
  expectedDispositionVersion: number;
  decision: "approved" | "rejected";
  reviewerRole: string;
  rationale: string;
  idempotencyKey: string;
  reviewedByActorType: "human";
  reviewedByActorId: string;
  reviewedAt: string;
}

export interface ReferenceReconciliationRevisionRecord {
  id: string;
  canonicalObjectId: string;
  revisionNumber: number;
  content: JsonObject;
  contentHash: string;
  parentRevisionId: string | null;
  proposalId: string;
  approvalDispositionId: string;
  acceptedByActorType: "human";
  acceptedByActorId: string;
  acceptedByRole: string;
  acceptedAt: string;
}

export interface ReferenceReconciliationActivationRecord {
  sequence: number;
  id: string;
  canonicalObjectId: string;
  activatedRevisionId: string;
  previousRevisionId: string | null;
  activationType: "acceptance" | "rollback" | "reactivation";
  sourceProposalId: string | null;
  approvalDispositionId: string | null;
  rationale: string;
  idempotencyKey: string;
  activatedByActorType: "human";
  activatedByActorId: string;
  activatedByRole: string;
  createdAt: string;
}

export interface ReferenceReconciliationExecutionReceiptEvidence {
  receiptId: string;
  receiptDigest: string;
  receiptSnapshot: JsonObject;
}

export interface ReferenceReconciliationLineageRecord {
  object: ReferenceReconciliationObjectRecord;
  activeRevision: ReferenceReconciliationRevisionRecord | null;
  proposals: ReferenceReconciliationProposalRecord[];
  dispositions: ReferenceReconciliationDispositionRecord[];
  revisions: ReferenceReconciliationRevisionRecord[];
  activations: ReferenceReconciliationActivationRecord[];
}

export interface ReferencePolicyRecord {
  id: string;
  policyKey: string;
  label: string;
  description: string;
  decisionType: string;
  lifecycleStatus: "active" | "retired";
  activeVersionId: string | null;
  createdByActorType: ReferenceActorType;
  createdByActorId: string;
  createdAt: string;
  updatedAt: string;
}

export interface ReferencePolicyVersionRecord {
  id: string;
  policyId: string;
  policyVersion: string;
  learningMode: DecisionLearningMode;
  specification: JsonObject;
  rewardSpec: RewardDimensionSpec[];
  lifecycleStatus: "draft" | "accepted" | "deployed" | "rolled_back";
  contentHash: string;
  parentVersionId: string | null;
  rationale: string;
  evaluationSummary: JsonObject;
  proposedByActorType: ReferenceActorType;
  proposedByActorId: string;
  reviewedByActorId: string | null;
  reviewedAt: string | null;
  deployedAt: string | null;
  createdAt: string;
}

export interface ReferenceActivePolicyRecord {
  policy: ReferencePolicyRecord;
  version: ReferencePolicyVersionRecord;
}

export interface ReferenceDecisionContextRecord {
  id: string;
  contextKey: string;
  question: string;
  decisionType: string;
  stateSnapshot: JsonObject;
  objective: JsonObject;
  constraints: JsonValue[];
  requiredAuthority: JsonObject;
  learningContract: DecisionLearningContract;
  policyVersionId: string;
  policyContentHash: string;
  contextHash: string;
  createdByActorType: ReferenceActorType;
  createdByActorId: string;
  createdAt: string;
}

export interface ReferenceRecommendationRecord {
  id: string;
  decisionContextId: string;
  recommendationKey: string;
  policyVersionId: string;
  proposedAction: string;
  behaviorProbability: number;
  rationale: string;
  reasoningTrace: JsonObject;
  proposedByActorType: ReferenceActorType;
  proposedByActorId: string;
  createdAt: string;
}

export interface ReferenceAuthorizationRecord {
  id: string;
  recommendationId: string;
  selectedAction: string;
  rationale: string;
  conditions: JsonValue[];
  authorizedByActorId: string;
  authorizedAt: string;
}

export interface ReferenceEpisodeRecord {
  id: string;
  episodeKey: string;
  decisionContextId: string;
  authorizedDecisionId: string;
  policyVersionId: string;
  learningMode: DecisionLearningMode;
  stateSnapshot: JsonObject;
  learningContract: DecisionLearningContract;
  lifecycleStatus: "open" | "closed";
  externalEffect: boolean;
  openedByActorType: ReferenceActorType;
  openedByActorId: string;
  closedByActorId: string | null;
  openedAt: string;
  closedAt: string | null;
  closureRationale: string | null;
}

export interface ReferenceExecutionReceiptRecord {
  id: string;
  decisionEpisodeId: string;
  receiptKey: string;
  idempotencyKey: string;
  connectorRef: string;
  externalTransactionId: string | null;
  action: string;
  outcome: "succeeded" | "failed" | "unknown";
  requestHash: string;
  responseHash: string;
  response: JsonObject;
  error: JsonObject;
  rollbackContract: JsonObject;
  reconciliationStatus: "pending" | "reconciled" | "mismatch";
  recordedByActorType: ReferenceActorType;
  recordedByActorId: string;
  receivedAt: string;
}

export interface ReferenceExecutionReceiptSettlementRecord {
  receiptId: string;
  outcome: "succeeded" | "failed";
  evidence: JsonObject;
  rationale: string;
  settledByActorId: string;
  settledAt: string;
}

export interface ReferenceObservationRecord {
  id: string;
  decisionEpisodeId: string;
  measureRef: string;
  observedValue: JsonValue;
  baselineValue: JsonValue | null;
  unit: string | null;
  observationWindow: string;
  sourceRefs: string[];
  provenance: JsonObject;
  attributionConfidence: number | null;
  recordedByActorType: ReferenceActorType;
  recordedByActorId: string;
  observedAt: string;
  createdAt: string;
}

export interface ReferenceRewardAssessmentRecord {
  id: string;
  decisionEpisodeId: string;
  assessmentKey: string;
  rewardSpecHash: string;
  observationSetHash: string | null;
  dimensions: ReferenceRewardEvaluation["dimensions"];
  scalarReward: number | null;
  evaluationReward: number | null;
  attribution: JsonObject;
  lifecycleStatus: ReferenceRewardEvaluation["lifecycleStatus"];
  assessedByActorType: ReferenceActorType;
  assessedByActorId: string;
  assessedAt: string;
}

export interface ReferenceLearningCandidateRecord {
  id: string;
  candidateKey: string;
  policyId: string;
  sourcePolicyVersionId: string;
  proposedPolicyVersion: string;
  proposedSpecification: JsonObject;
  proposedRewardSpec: RewardDimensionSpec[];
  trainingEpisodeIds: string[];
  rationale: string;
  lifecycleStatus: "proposed" | "promoted" | "rejected";
  proposedByActorType: ReferenceActorType;
  proposedByActorId: string;
  createdAt: string;
  updatedAt: string;
}

export interface ReferencePolicyEvaluationRecord {
  id: string;
  learningCandidateId: string;
  evaluationKey: string;
  evaluationType: "historical_replay";
  baselinePolicyVersionId: string;
  holdoutEpisodeIds: string[];
  lifecycleStatus: "passed" | "failed" | "needs_review";
  /** Earlier evaluations predate the replay evidence binding. */
  metrics: ReferenceReplayResult & { evidenceHash?: string };
  evidenceRefs: string[];
  evaluatedByActorId: string;
  notes: string;
  createdAt: string;
}

export interface ReferencePolicyPromotionRecord {
  id: string;
  learningCandidateId: string;
  promotedPolicyVersionId: string;
  previousActiveVersionId: string;
  lifecycleStatus: "accepted" | "deployed" | "rolled_back";
  reviewRationale: string;
  promotedByActorId: string;
  deployedAt: string | null;
  rolledBackByActorId: string | null;
  rolledBackAt: string | null;
  rollbackRationale: string | null;
  createdAt: string;
}

export interface ReferenceLifecycleEventRecord {
  sequence: number;
  id: string;
  eventType: string;
  objectType: string;
  objectId: string;
  actorType: ReferenceActorType;
  actorId: string;
  payload: JsonObject;
  previousHash: string;
  eventHash: string;
  createdAt: string;
}

export interface ReferenceLifecycleSnapshot {
  schemaVersion: number;
  policies: ReferencePolicyRecord[];
  policyVersions: ReferencePolicyVersionRecord[];
  contexts: ReferenceDecisionContextRecord[];
  episodes: ReferenceEpisodeRecord[];
  candidates: ReferenceLearningCandidateRecord[];
  evaluations: ReferencePolicyEvaluationRecord[];
  promotions: ReferencePolicyPromotionRecord[];
  /** Legacy diagnostic evaluation-utility aggregates (not observed-reward confidence). */
  rewardAggregates: PolicyRewardAggregate[];
  /** Versioned descriptive report from recorded compatible assessments. */
  rewardEvidenceSummaries: ReferenceRewardEvidenceSummary[];
  eventChain: ReferenceEventChainVerification;
}

/** Scoped record pages are not global snapshots or authorization tokens. */
export const REFERENCE_SNAPSHOT_PAGE_COLLECTIONS = [
  "policyVersions", "contexts", "episodes", "candidates", "evaluations", "promotions",
] as const;
export type ReferenceSnapshotPageCollection = (typeof REFERENCE_SNAPSHOT_PAGE_COLLECTIONS)[number];
export const REFERENCE_SNAPSHOT_PAGE_LIMITS = Object.freeze({ maxRows:100,maxBytes:2_000_000 });
export interface ReferenceSnapshotPageCursor {
  version: "t2k.lifecycle-page.v1";
  policyId: string;
  collection: ReferenceSnapshotPageCollection;
  throughEventSequence: string;
  afterEventSequence: string;
}
export interface ReferenceSnapshotPage {
  scope: { policyKey:string; policyId:string; collection:ReferenceSnapshotPageCollection };
  /** Immutable membership cutoff, but row status/fields are read at page time. */
  consistency: "event-bounded-membership-current-row-values";
  throughEventSequence: string;
  readAtEventSequence: string;
  rows: Array<{ eventSequence:string; record:
    ReferencePolicyVersionRecord | ReferenceDecisionContextRecord | ReferenceEpisodeRecord |
    ReferenceLearningCandidateRecord | ReferencePolicyEvaluationRecord | ReferencePolicyPromotionRecord }>;
  nextCursor: ReferenceSnapshotPageCursor | null;
}

export interface ReferenceEventChainVerification {
  valid: boolean;
  eventCount: number;
  headHash: string;
  invalidSequence: number | null;
  /** Present only for an explicitly supplied external anchor. */
  anchorMatched?: boolean;
}

/** A previously trusted, independently retained event prefix. */
export interface ReferenceEventChainAnchor {
  eventCount: number;
  headHash: string;
}

export interface ReferenceFrozenArtifactVerification {
  valid: boolean;
  policyVersionCount: number;
  contextCount: number;
  invalidPolicyVersionIds: string[];
  invalidContextIds: string[];
  episodeCount: number;
  invalidEpisodeIds: string[];
  orphanEpisodeEventIds: string[];
  /** Legacy opening receipts did not bind the external-effect flag. */
  legacyUnboundEpisodeEffectIds: string[];
  authorizationCount: number;
  observationCount: number;
  invalidAuthorizationIds: string[];
  invalidObservationIds: string[];
  /** Older receipts bind action/identity but not every recorded field. */
  legacyUnboundAuthorizationIds: string[];
  legacyUnboundObservationIds: string[];
  orphanAuthorizationEventIds: string[];
  orphanObservationEventIds: string[];
  eventChainValid: boolean;
  /** False for legacy partial receipts even when no mismatch is detected. */
  fullyBound: boolean;
}

export class ReferenceLifecycleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReferenceLifecycleError";
  }
}

export class ReferenceLifecycleValidationError extends ReferenceLifecycleError {
  constructor(message: string) {
    super(message);
    this.name = "ReferenceLifecycleValidationError";
  }
}

export class ReferenceLifecycleConflictError extends ReferenceLifecycleError {
  constructor(message: string) {
    super(message);
    this.name = "ReferenceLifecycleConflictError";
  }
}

export class ReferenceLifecycleNotFoundError extends ReferenceLifecycleError {
  constructor(message: string) {
    super(message);
    this.name = "ReferenceLifecycleNotFoundError";
  }
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .sort(([left], [right]) => compareCanonicalStrings(left, right))
        .map(([key, item]) => [key, stableValue(item)])
    );
  }
  return value;
}

function semanticHash(value: unknown) {
  const normalized = JSON.parse(json(value));
  return createHash("sha256")
    .update(JSON.stringify(stableValue(normalized)))
    .digest("hex");
}

export function computeReferenceReconciliationExecutionReceiptDigest(
  receiptSnapshot: JsonObject
) {
  return semanticHash(requireObject(receiptSnapshot, "receiptSnapshot"));
}

export function computeReferenceReconciliationProposalHash(
  input: ReferenceReconciliationProposalHashInput
) {
  const executionReceiptIds = normalizeOptionalUniqueUuids(
    input.executionReceiptIds,
    "executionReceiptIds"
  );
  return semanticHash({
    proposalKey: requireText(input.proposalKey, "proposalKey"),
    objectType: requireText(input.objectType, "objectType"),
    objectKey: requireText(input.objectKey, "objectKey"),
    baseRevisionId:
      input.baseRevisionId === undefined || input.baseRevisionId === null
        ? null
        : requireUuid(input.baseRevisionId, "baseRevisionId"),
    proposedContent: requireObject(input.proposedContent, "proposedContent"),
    evidence: requireObject(input.evidence, "evidence"),
    executionReceiptIds,
    requiredReviewerRole: requireText(
      input.requiredReviewerRole,
      "requiredReviewerRole"
    ),
    rationale: requireText(input.rationale, "rationale"),
  });
}

function compareSemanticVersions(left: string, right: string) {
  const leftMatch = SEMVER_PATTERN.exec(left);
  const rightMatch = SEMVER_PATTERN.exec(right);
  if (!leftMatch || !rightMatch) {
    throw new ReferenceLifecycleValidationError(
      "Policy versions must use semantic versioning."
    );
  }
  for (let index = 1; index <= 3; index += 1) {
    const difference = Number(leftMatch[index]) - Number(rightMatch[index]);
    if (difference !== 0) return Math.sign(difference);
  }
  const leftPrerelease = leftMatch[4];
  const rightPrerelease = rightMatch[4];
  if (!leftPrerelease && !rightPrerelease) return 0;
  if (!leftPrerelease) return 1;
  if (!rightPrerelease) return -1;
  const leftParts = leftPrerelease.split(".");
  const rightParts = rightPrerelease.split(".");
  for (
    let index = 0;
    index < Math.max(leftParts.length, rightParts.length);
    index += 1
  ) {
    const leftPart = leftParts[index];
    const rightPart = rightParts[index];
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    if (leftPart === rightPart) continue;
    const leftNumeric = /^\d+$/.test(leftPart);
    const rightNumeric = /^\d+$/.test(rightPart);
    if (leftNumeric && rightNumeric) {
      return Math.sign(Number(leftPart) - Number(rightPart));
    }
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    return compareCanonicalStrings(leftPart, rightPart);
  }
  return 0;
}

function requireDatabaseUnicode(value: string, label: string) {
  // JSONB and PostgreSQL text cannot preserve NUL or lone UTF-16 surrogates.
  if (/[\u0000\uD800-\uDFFF]/u.test(value)) {
    throw new ReferenceLifecycleValidationError(`${label} must contain valid database Unicode text.`);
  }
  return value;
}

function json(value: unknown) {
  try {
    const serialized = JSON.stringify(value, (key, item: unknown) => {
      requireDatabaseUnicode(key, "JSON key");
      if (typeof item === "string") requireDatabaseUnicode(item, "JSON value");
      if (item === undefined) {
        throw new ReferenceLifecycleValidationError(
          "Lifecycle values must not contain undefined."
        );
      }
      if (typeof item === "number" && !Number.isFinite(item)) {
        throw new ReferenceLifecycleValidationError(
          "Lifecycle values must contain only finite numbers."
        );
      }
      if (["bigint", "function", "symbol"].includes(typeof item)) {
        throw new ReferenceLifecycleValidationError(
          "Lifecycle values must be JSON-serializable."
        );
      }
      return item;
    });
    if (serialized === undefined) {
      throw new ReferenceLifecycleValidationError(
        "Lifecycle values must be JSON-serializable."
      );
    }
    return serialized;
  } catch (error) {
    if (error instanceof ReferenceLifecycleValidationError) throw error;
    throw new ReferenceLifecycleValidationError(
      "Lifecycle values must be acyclic JSON data."
    );
  }
}

function requireText(value: unknown, label: string) {
  if (typeof value !== "string" || !value.trim()) {
    throw new ReferenceLifecycleValidationError(`${label} is required.`);
  }
  return requireDatabaseUnicode(value.trim(), label);
}

function requireSha256(value: unknown, label: string) {
  const hash = requireText(value, label).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hash)) {
    throw new ReferenceLifecycleValidationError(
      `${label} must be a lowercase SHA-256 digest.`
    );
  }
  return hash;
}

function requireUuid(value: unknown, label: string) {
  const supplied = requireText(value, label);
  const unwrapped =
    supplied.startsWith("{") && supplied.endsWith("}")
      ? supplied.slice(1, -1)
      : supplied;
  const compact = unwrapped.replaceAll("-", "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(compact)) {
    throw new ReferenceLifecycleValidationError(`${label} must be a UUID.`);
  }
  const canonical = [
    compact.slice(0, 8),
    compact.slice(8, 12),
    compact.slice(12, 16),
    compact.slice(16, 20),
    compact.slice(20),
  ].join("-");
  if (!UUID_CANONICAL_PATTERN.test(canonical)) {
    throw new ReferenceLifecycleValidationError(`${label} must be a UUID.`);
  }
  return canonical;
}

function requireObject(value: unknown, label: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ReferenceLifecycleValidationError(`${label} must be an object.`);
  }
  return value as JsonObject;
}

function deepFreezeJson<T extends JsonValue>(value: T): T {
  if (Array.isArray(value)) {
    for (const item of value) deepFreezeJson(item);
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value)) deepFreezeJson(item);
  }
  return Object.freeze(value);
}

function immutableJsonObjectSnapshot(value: unknown, label: string) {
  const cloned = stableValue(
    JSON.parse(json(requireObject(value, label)))
  ) as JsonObject;
  return deepFreezeJson(cloned);
}

function requireActor(actor: ReferenceLifecycleActor) {
  if (!actor || !["human", "agent", "system"].includes(actor.actorType)) {
    throw new ReferenceLifecycleValidationError(
      "actor.actorType must be human, agent, or system."
    );
  }
  return {
    actorType: actor.actorType,
    actorId: requireText(actor.actorId, "actor.actorId"),
  };
}

function requireHuman(actor: ReferenceLifecycleActor, operation: string) {
  const validated = requireActor(actor);
  if (validated.actorType !== "human") {
    throw new ReferenceLifecycleValidationError(
      `${operation} requires an explicit human actor.`
    );
  }
  return validated;
}

function requireDifferentActor(
  actorId: string,
  priorActorId: string,
  message: string
) {
  if (actorId.normalize("NFC").toLowerCase() === priorActorId.normalize("NFC").toLowerCase()) {
    throw new ReferenceLifecycleConflictError(message);
  }
}

function requiresProbability(mode: DecisionLearningMode) {
  return mode === "contextual_bandit" || mode === "sequential_rl";
}

function requireProbability(value: number | undefined, mode: DecisionLearningMode) {
  if (requiresProbability(mode) && value == null) {
    throw new ReferenceLifecycleValidationError(
      `A logged behavior probability is required for ${mode}.`
    );
  }
  const probability = value ?? 1;
  if (!Number.isFinite(probability) || probability <= 0 || probability > 1) {
    throw new ReferenceLifecycleValidationError(
      "behaviorProbability must be in (0, 1]."
    );
  }
  return probability;
}

function requireTimestamp(value: string, label: string) {
  const timestamp = requireText(value, label);
  const parsed = parseExplicitTimestamp(timestamp);
  if (parsed === null) {
    throw new ReferenceLifecycleValidationError(
      `${label} must be a valid timestamp with an explicit UTC or numeric offset.`
    );
  }
  return new Date(parsed).toISOString();
}

function requireEpisodeIds(values: string[], label: string) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new ReferenceLifecycleValidationError(`${label} requires at least one id.`);
  }
  return normalizeOptionalUniqueUuids(values, label);
}

function normalizeOptionalUniqueIds(
  values: string[] | undefined,
  label: string
) {
  if (values === undefined) return [];
  if (!Array.isArray(values)) {
    throw new ReferenceLifecycleValidationError(`${label} must be an array.`);
  }
  const normalized = values.map((value, index) =>
    requireText(value, `${label}[${index}]`)
  );
  if (new Set(normalized).size !== normalized.length) {
    throw new ReferenceLifecycleValidationError(`${label} must not contain duplicates.`);
  }
  return normalized;
}

function normalizeOptionalUniqueUuids(
  values: string[] | undefined,
  label: string
) {
  if (values === undefined) return [];
  if (!Array.isArray(values)) {
    throw new ReferenceLifecycleValidationError(`${label} must be an array.`);
  }
  const normalized = values.map((value, index) =>
    requireUuid(value, `${label}[${index}]`)
  );
  if (new Set(normalized).size !== normalized.length) {
    throw new ReferenceLifecycleValidationError(`${label} must not contain duplicates.`);
  }
  return normalized;
}

function sameNullableId(left: string | null, right: string | null) {
  return left === right;
}

function valueAtPath(value: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((current, segment) => {
    if (Array.isArray(current) && /^\d+$/.test(segment)) {
      const index = Number(segment);
      return Number.isSafeInteger(index) && Object.hasOwn(current, index)
        ? current[index]
        : undefined;
    }
    if (current && typeof current === "object" && !Array.isArray(current)) {
      return Object.hasOwn(current, segment)
        ? (current as Record<string, unknown>)[segment]
        : undefined;
    }
    return undefined;
  }, value);
}

function observationSetHash(observationIds: readonly string[]) {
  return semanticHash({
    bindingVersion: "t2k.reward-observation-set.v1",
    observationIds: [...observationIds].sort(compareCanonicalStrings),
  });
}

interface ReplayContract {
  policy_id: string;
  learning_mode: DecisionLearningMode;
  reward_spec: RewardDimensionSpec[];
}

interface CandidateReplayContract extends ReplayContract {
  id: string;
  source_policy_version_id: string;
  proposed_specification: JsonObject;
  proposed_reward_spec: RewardDimensionSpec[];
  training_episode_ids: string[];
  baseline_specification: JsonObject;
}

interface RewardObservationBinding {
  id: string;
  measure_ref: string;
  observation_window: string;
  unit: string | null;
}

// Use stable ordering and UTC instants for reproducible bindings. Snapshot
// aggregates do not need the observations' raw values.
function observationBindingsSql(includeValues: boolean) {
  const values = includeValues
    ? ", observed_value, baseline_value, extract(epoch FROM observed_at) AS observed_at"
    : "";
  return `(
  SELECT COALESCE(jsonb_agg(obs ORDER BY obs.id), '[]'::jsonb)
  FROM (
    SELECT id, measure_ref, observation_window, unit${values}
    FROM t2k_reference.episode_observations
    WHERE decision_episode_id = episodes.id
  ) AS obs
)`;
}

function compatibleObservationSet(
  rewardSpec: RewardDimensionSpec[],
  observations: RewardObservationBinding[],
  assessment: { reward_spec_hash: string; observation_set_hash: string | null }
) {
  return (
    assessment.reward_spec_hash === semanticHash(rewardSpec) &&
    assessment.observation_set_hash === observationSetHash(observations.map(({ id }) => id)) &&
    compatibleObservationUnits(rewardSpec, observations)
  );
}

function compatibleObservationUnits(
  rewardSpec: RewardDimensionSpec[],
  observations: RewardObservationBinding[]
) {
  return observations.every((observation) => {
    const dimension = rewardSpec.find(
      (item) => item.measureRef === observation.measure_ref &&
        item.observationWindow === observation.observation_window
    );
    return dimension && (dimension.unit?.trim() ?? null) === observation.unit;
  });
}

// Closed episodes are immutable through this API. Use the latest assessment,
// never an older compatible assessment hidden behind a newer incompatible one.
interface ReplayEvidence {
  id: string;
  policy_version_id: string;
  state_snapshot: JsonObject;
  learning_mode: DecisionLearningMode;
  logged_action: string;
  behavior_probability: number;
  assessment_id: string;
  evaluation_reward: number;
  lifecycle_status: "complete" | "guardrail_violation";
  reward_spec_hash: string;
  observation_set_hash: string;
  observations: RewardObservationBinding[];
}

type RecordAuditReceipt = { actorType: string; actorId: string; payload: JsonObject };
type AuthorizationAuditRow = QueryResultRow & { audit_receipts: RecordAuditReceipt[]; recommendation_action: string;
  recommendation_chance: number; computed_chances: JsonValue[] };
type ObservationAuditRow = QueryResultRow & { audit_receipts: RecordAuditReceipt[] };
type RecordBindingStatus = "verified" | "legacy_unbound" | "invalid";
function authorizationBinding(record: ReferenceAuthorizationRecord) {
  return semanticHash({ bindingVersion: "t2k.authorization-content.v1", id: record.id,
    recommendationId: record.recommendationId, selectedAction: record.selectedAction,
    rationale: record.rationale, conditions: record.conditions, authorizedByActorId: record.authorizedByActorId });
}
function observationBinding(record: ReferenceObservationRecord) {
  return semanticHash({ bindingVersion: "t2k.observation-content.v1", id: record.id,
    decisionEpisodeId: record.decisionEpisodeId, measureRef: record.measureRef, observedValue: record.observedValue,
    baselineValue: record.baselineValue, unit: record.unit, observationWindow: record.observationWindow,
    sourceRefs: record.sourceRefs, provenance: record.provenance, attributionConfidence: record.attributionConfidence,
    recordedByActorType: record.recordedByActorType, recordedByActorId: record.recordedByActorId, observedAt: record.observedAt });
}
function authorizationBindingStatus(row: AuthorizationAuditRow): RecordBindingStatus {
  try {
    const a = camelizeRow<ReferenceAuthorizationRecord>(row), receipts = row.audit_receipts;
    const event = receipts[0];
    if (receipts.length !== 1 || !event || event.actorType !== "human" || event.actorId !== a.authorizedByActorId ||
        event.payload.recommendationId !== a.recommendationId || event.payload.selectedAction !== a.selectedAction ||
        row.recommendation_action !== a.selectedAction) return "invalid";
    // Replay weights outcomes by this chance, so a later edit of the row must not count.
    if (row.computed_chances.length !== 1 || row.computed_chances[0] !== row.recommendation_chance) return "invalid";
    if (!Object.hasOwn(event.payload, "authorizationHash")) return "legacy_unbound";
    return event.payload.authorizationHash === authorizationBinding(a) ? "verified" : "invalid";
  } catch { return "invalid"; }
}
function observationBindingStatus(row: ObservationAuditRow): RecordBindingStatus {
  try {
    const o = camelizeRow<ReferenceObservationRecord>(row), receipts = row.audit_receipts;
    const event = receipts[0];
    if (receipts.length !== 1 || !event || event.actorType !== o.recordedByActorType || event.actorId !== o.recordedByActorId ||
        event.payload.episodeId !== o.decisionEpisodeId || event.payload.measureRef !== o.measureRef ||
        event.payload.observationWindow !== o.observationWindow) return "invalid";
    if (!Object.hasOwn(event.payload, "observationHash")) return "legacy_unbound";
    return event.payload.observationHash === observationBinding(o) ? "verified" : "invalid";
  } catch { return "invalid"; }
}
const AUTHORIZATION_AUDIT_SQL = `SELECT a.*,r.proposed_action AS recommendation_action,r.behavior_probability AS recommendation_chance,
  (SELECT COALESCE(jsonb_agg(e.payload->'behaviorProbability'),'[]'::jsonb)
   FROM t2k_reference.lifecycle_events e WHERE e.object_type='recommendation' AND e.object_id=r.id AND e.event_type='recommendation_computed') AS computed_chances,
  (SELECT COALESCE(jsonb_agg(jsonb_build_object('actorType',e.actor_type,'actorId',e.actor_id,'payload',e.payload) ORDER BY e.sequence),'[]'::jsonb)
   FROM t2k_reference.lifecycle_events e WHERE e.object_type='authorized_decision' AND e.object_id=a.id AND e.event_type='decision_authorized') AS audit_receipts
  FROM t2k_reference.authorized_decisions a JOIN t2k_reference.recommendations r ON r.id=a.recommendation_id`;
const OBSERVATION_AUDIT_SQL = `SELECT o.*,
  (SELECT COALESCE(jsonb_agg(jsonb_build_object('actorType',e.actor_type,'actorId',e.actor_id,'payload',e.payload) ORDER BY e.sequence),'[]'::jsonb)
   FROM t2k_reference.lifecycle_events e WHERE e.object_type='episode_observation' AND e.object_id=o.id AND e.event_type='episode_observation_recorded') AS audit_receipts
  FROM t2k_reference.episode_observations o`;
async function requireAuthorizationBinding(client: PoolClient, authorizationId: string) {
  const result = await client.query<AuthorizationAuditRow>(AUTHORIZATION_AUDIT_SQL + " WHERE a.id=$1",[authorizationId]);
  if (result.rows.length !== 1 || authorizationBindingStatus(result.rows[0]!) === "invalid") {
    throw new ReferenceLifecycleConflictError("Authorized action or its logged chance no longer matches the audit record.");
  }
}
async function requireEpisodeRecordBindings(client: PoolClient, ids: string[]) {
  const episodes = await client.query<EpisodeAuditRow>(EPISODE_AUDIT_SQL + " WHERE ep.id=ANY($1::uuid[])",[ids]);
  if (episodes.rows.length !== ids.length || episodes.rows.some(row => !episodeBindingValid(row))) {
    throw new ReferenceLifecycleConflictError("Episode snapshot, identity, or external-effect authorization no longer matches its frozen Decision Context and opening receipt.");
  }
  const authorizations = await client.query<AuthorizationAuditRow>(AUTHORIZATION_AUDIT_SQL +
    " WHERE a.id IN (SELECT authorized_decision_id FROM t2k_reference.decision_episodes WHERE id=ANY($1::uuid[]))",[ids]);
  if (authorizations.rows.length !== ids.length || authorizations.rows.some(row => authorizationBindingStatus(row) === "invalid")) {
    throw new ReferenceLifecycleConflictError("Episode authorized action or its logged chance no longer matches the audit record.");
  }
  // Checking only rows that remain in storage cannot detect an observation
  // deleted (or moved to another episode) after its creation event was recorded.
  // In particular, dropping an optional guardrail can otherwise manufacture a
  // favorable new assessment while the intact audit chain still records a breach.
  const missing = await client.query(
    `SELECT 1 FROM t2k_reference.lifecycle_events e
      LEFT JOIN t2k_reference.episode_observations o ON o.id=e.object_id
      WHERE e.object_type='episode_observation' AND e.event_type='episode_observation_recorded'
        AND e.payload->>'episodeId'=ANY($1::text[])
        AND (o.id IS NULL OR o.decision_episode_id::text IS DISTINCT FROM e.payload->>'episodeId')
      LIMIT 1`,[ids]);
  if (missing.rows.length) {
    throw new ReferenceLifecycleConflictError("Episode observation is missing or no longer belongs to its recorded episode.");
  }
  const observations = await client.query<ObservationAuditRow>(OBSERVATION_AUDIT_SQL + " WHERE o.decision_episode_id=ANY($1::uuid[]) ORDER BY o.id",[ids]);
  if (observations.rows.some(row => observationBindingStatus(row) === "invalid")) {
    throw new ReferenceLifecycleConflictError("Episode observation content no longer matches its recorded evidence.");
  }
  const byEpisode = new Map<string,ReferenceObservationRecord[]>();
  for (const {audit_receipts:_receipt,...row} of observations.rows) {
    const record = camelizeRow<ReferenceObservationRecord>(row);
    const list = byEpisode.get(record.decisionEpisodeId) ?? [];
    list.push(record); byEpisode.set(record.decisionEpisodeId,list);
  }
  return byEpisode;
}

async function replayEvidence(
  client: PoolClient,
  source: ReplayContract,
  episodeIds: string[],
  cohort: "training" | "holdout",
  operation?: string
) {
  const result = await client.query<ReplayEvidence>(
    `SELECT episodes.id, episodes.policy_version_id, episodes.state_snapshot,
            episodes.learning_mode, authorizations.selected_action AS logged_action,
            recommendations.behavior_probability,
            assessments.id AS assessment_id, assessments.evaluation_reward,
            assessments.lifecycle_status, assessments.reward_spec_hash,
            assessments.observation_set_hash,
            ${observationBindingsSql(true)} AS observations
     FROM t2k_reference.decision_episodes AS episodes
     INNER JOIN t2k_reference.reasoning_policy_versions AS versions
       ON versions.id = episodes.policy_version_id
     INNER JOIN t2k_reference.authorized_decisions AS authorizations
       ON authorizations.id = episodes.authorized_decision_id
     INNER JOIN t2k_reference.recommendations AS recommendations
       ON recommendations.id = authorizations.recommendation_id
     INNER JOIN LATERAL (
       SELECT id, evaluation_reward, lifecycle_status, observation_set_hash,
              reward_spec_hash
       FROM t2k_reference.reward_assessments
       WHERE decision_episode_id = episodes.id
       ORDER BY assessed_at DESC, id DESC
       LIMIT 1
     ) AS assessments ON TRUE
     WHERE episodes.id = ANY($1::uuid[])
       AND versions.policy_id = $2
       AND versions.learning_mode = $3 AND episodes.learning_mode = $3
       AND episodes.learning_contract->>'mode' = $3
       AND versions.reward_spec = $4::jsonb
       AND episodes.learning_contract->'rewardSpec' = $4::jsonb
       AND episodes.lifecycle_status = 'closed'
       AND assessments.lifecycle_status IN ('complete', 'guardrail_violation')
       AND assessments.evaluation_reward IS NOT NULL
       AND assessments.observation_set_hash IS NOT NULL
       AND (NOT $5::boolean OR recommendations.behavior_probability <> 1
            OR recommendations.reasoning_trace->>'loggedProbabilityFor' = recommendations.id::text)`,
    [
      episodeIds,
      source.policy_id,
      source.learning_mode,
      json(source.reward_spec),
      requiresProbability(source.learning_mode),
    ]
  );
  if (
    !episodeIds.length || result.rows.length !== episodeIds.length ||
    result.rows.some((row) =>
      !compatibleObservationSet(source.reward_spec, row.observations, row)
    )
  ) {
    if (operation) {
      throw new ReferenceLifecycleConflictError(
        `${operation} requires every training and holdout episode's latest reward assessment to bind its observation set and match the source reward contract, learning mode and logged probability requirements.`
      );
    }
    throw new ReferenceLifecycleValidationError(
      `Every ${cohort} episode must be closed, rewarded, and belong to the source policy family with matching reward contract, units, learning mode and logged probability evidence.`
    );
  }
  const records = await requireEpisodeRecordBindings(client, episodeIds);
  // A legacy observation event did not bind its value or provenance. At least
  // recompute the stored effective reward from the current observations; do
  // not mistake a matching score for complete historical content integrity.
  for (const row of result.rows) {
    const recomputed = evaluateReferenceReward({rewardSpec:source.reward_spec,observations:records.get(row.id) ?? []});
    if (recomputed.lifecycleStatus !== row.lifecycle_status || recomputed.evaluationReward !== row.evaluation_reward) {
      throw new ReferenceLifecycleConflictError("Episode observation values no longer reproduce the recorded reward assessment.");
    }
  }
  const byId = new Map(result.rows.map((row) => [row.id, row]));
  return episodeIds.map((id) => byId.get(id)!);
}

function replayBinding(
  candidate: CandidateReplayContract,
  training: ReplayEvidence[],
  holdout: ReplayEvidence[],
  metrics: ReferenceReplayResult
) {
  if (semanticHash(candidate.proposed_reward_spec) !== semanticHash(candidate.reward_spec)) {
    throw new ReferenceLifecycleValidationError(
      "Reference replay cannot promote a changed rewardSpec from historical rewards."
    );
  }
  return semanticHash({
    bindingVersion: "t2k.replay-evidence.v1",
    candidateId: candidate.id,
    sourcePolicyVersionId: candidate.source_policy_version_id,
    candidateSpecification: candidate.proposed_specification,
    baselineSpecification: candidate.baseline_specification,
    training,
    holdout,
    metrics,
  });
}

function stringArrayField(
  object: JsonObject,
  field: string,
  label: string
): string[] | null {
  const value = object[field];
  if (value === undefined) return null;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((item) => typeof item !== "string" || !item.trim())
  ) {
    throw new ReferenceLifecycleValidationError(
      `${label}.${field} must be a non-empty string array.`
    );
  }
  return value.map((item) => (item as string).trim());
}

function allowedActions(actionSchema: JsonObject) {
  const allowed = stringArrayField(
    actionSchema,
    "allowed",
    "learningContract.actionSchema"
  );
  const enumeration = stringArrayField(
    actionSchema,
    "enum",
    "learningContract.actionSchema"
  );
  if (allowed && enumeration) {
    const allowedSet = new Set(allowed);
    if (
      allowedSet.size !== new Set(enumeration).size ||
      enumeration.some((action) => !allowedSet.has(action))
    ) {
      throw new ReferenceLifecycleValidationError(
        "learningContract.actionSchema.allowed and enum must agree."
      );
    }
  }
  return allowed ?? enumeration;
}

function assertStateContract(state: JsonObject, stateSchema: JsonObject) {
  const required = stringArrayField(
    stateSchema,
    "required",
    "learningContract.stateSchema"
  );
  for (const path of required ?? []) {
    if (valueAtPath(state, path) === undefined) {
      throw new ReferenceLifecycleValidationError(
        `stateSnapshot is missing required path ${path}.`
      );
    }
  }
}

function assertPolicyActionContract(
  specification: JsonObject,
  actionSchema: JsonObject
) {
  const allowed = allowedActions(actionSchema);
  if (!allowed) return;
  const allowedSet = new Set(allowed);
  const policy = parseReferencePolicySpecification(specification);
  const outputs = [policy.defaultAction, ...policy.rules.map((rule) => rule.action)];
  const unsupported = outputs.filter((action) => !allowedSet.has(action));
  if (unsupported.length > 0) {
    throw new ReferenceLifecycleValidationError(
      `The deployed policy can emit actions outside the learning contract: ${[
        ...new Set(unsupported),
      ].join(", ")}.`
    );
  }
}

function assertCandidateEvaluationNotWeaker(
  candidateSpecification: JsonObject,
  sourceSpecification: JsonObject
) {
  const candidate = parseReferencePolicySpecification(candidateSpecification);
  const source = parseReferencePolicySpecification(sourceSpecification);
  const weakened = [
    candidate.evaluation.minimumEpisodes < source.evaluation.minimumEpisodes
      ? "minimumEpisodes"
      : null,
    candidate.evaluation.minimumImprovement <
    source.evaluation.minimumImprovement
      ? "minimumImprovement"
      : null,
    candidate.evaluation.confidenceZ < source.evaluation.confidenceZ
      ? "confidenceZ"
      : null,
    candidate.evaluation.minimumCoverage < source.evaluation.minimumCoverage
      ? "minimumCoverage"
      : null,
  ].filter((field): field is string => field !== null);
  if (weakened.length > 0) {
    throw new ReferenceLifecycleValidationError(
      `Candidate evaluation cannot weaken source gates: ${weakened.join(", ")}.`
    );
  }
}

function requireLearningContract(value: DecisionLearningContract) {
  const contract = requireObject(value, "learningContract") as unknown as DecisionLearningContract;
  if (
    ![
      "none",
      "supervised_feedback",
      "contextual_bandit",
      "sequential_rl",
      "optimization",
    ].includes(contract.mode)
  ) {
    throw new ReferenceLifecycleValidationError(
      "learningContract.mode is not supported."
    );
  }
  const stateSchema = requireObject(
    contract.stateSchema,
    "learningContract.stateSchema"
  );
  const actionSchema = requireObject(
    contract.actionSchema,
    "learningContract.actionSchema"
  );
  stringArrayField(stateSchema, "required", "learningContract.stateSchema");
  allowedActions(actionSchema);
  if (!Array.isArray(contract.rewardSpec) || contract.rewardSpec.length === 0) {
    throw new ReferenceLifecycleValidationError(
      "learningContract.rewardSpec requires at least one dimension."
    );
  }
  evaluateReferenceReward({ rewardSpec: contract.rewardSpec, observations: [] });
  for (const [field, fieldValue] of [
    ["observationSchedule", contract.observationSchedule],
    ["terminalConditions", contract.terminalConditions],
  ] as const) {
    if (
      !Array.isArray(fieldValue) ||
      fieldValue.some((item) => typeof item !== "string" || !item.trim())
    ) {
      throw new ReferenceLifecycleValidationError(
        `learningContract.${field} must be a string array.`
      );
    }
  }
  if (!Array.isArray(contract.safetyConstraints)) {
    throw new ReferenceLifecycleValidationError(
      "learningContract.safetyConstraints must be an array."
    );
  }
  requireObject(
    contract.explorationPolicy,
    "learningContract.explorationPolicy"
  );
  requireObject(contract.promotionCriteria, "learningContract.promotionCriteria");
  return contract;
}

function camelKey(key: string) {
  return key.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());
}

function databaseTimestampIso(value: unknown): string {
  // pg's built-in timestamp parser yields Date; caller-provided parsers and
  // row_to_json may yield the original offset-bearing database string.
  const date = value instanceof Date ? value :
    typeof value === "string" && /(?:Z|[+-]\d{2}(?::?\d{2})?)$/.test(value)
      ? new Date(value.replace(/([+-]\d{2})$/, "$1:00").replace(" ", "T"))
      : null;
  if (!date || !Number.isFinite(date.getTime())) {
    throw new ReferenceLifecycleValidationError("Database timestamp must represent an explicit instant.");
  }
  return date.toISOString();
}

function camelizeRow<T>(row: QueryResultRow): T {
  const record: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    record[camelKey(key)] = value != null && (value instanceof Date || key.endsWith("_at")) ? databaseTimestampIso(value) : value;
  }
  return record as T;
}

type FrozenPolicyRow = ReferencePolicyVersionRecord & {
  policyKey: string; policyDecisionType: string; parentContentHash: string | null; parentPolicyId: string | null;
};

function policyBindingValid(policy: FrozenPolicyRow) {
  if (policy.parentVersionId && (policy.parentPolicyId !== policy.policyId || !policy.parentContentHash)) return false;
  try { return policy.contentHash === semanticHash({
    policyKey: policy.policyKey,
    policyVersion: policy.policyVersion,
    learningMode: policy.learningMode,
    specification: policy.specification,
    rewardSpec: policy.rewardSpec,
    parentContentHash: policy.parentContentHash,
  }); } catch { return false; }
}

function contextBindingValid(context: ReferenceDecisionContextRecord, policy: FrozenPolicyRow) {
  try { return context.decisionType === policy.policyDecisionType &&
    context.policyContentHash === policy.contentHash &&
    context.policyVersionId === policy.id &&
    context.contextHash === semanticHash({
      contextKey: context.contextKey, question: context.question, decisionType: context.decisionType,
      stateSnapshot: context.stateSnapshot, objective: context.objective, constraints: context.constraints,
      requiredAuthority: context.requiredAuthority, learningContract: context.learningContract,
      activePolicy: { policyVersionId: policy.id, policyVersion: policy.policyVersion,
        contentHash: policy.contentHash, specification: policy.specification },
    }); } catch { return false; }
}

const FROZEN_POLICY_SELECT = `SELECT versions.*, policies.policy_key, policies.decision_type AS policy_decision_type,
    parent.content_hash AS parent_content_hash, parent.policy_id AS parent_policy_id
    FROM t2k_reference.reasoning_policy_versions versions
    JOIN t2k_reference.reasoning_policies policies ON policies.id = versions.policy_id
    LEFT JOIN t2k_reference.reasoning_policy_versions parent ON parent.id = versions.parent_version_id`;

// The episode contains a redundant copy of the state and learning contract
// used by replay. Compare the copy with the frozen source and its creation
// receipt, not merely with the latest reward or a newly computed replay hash.
type EpisodeAuditRow = QueryResultRow & {
  context_record: QueryResultRow; policy_record: QueryResultRow;
  recommendation_context_id: string; recommendation_policy_id: string;
  authorization_conditions: JsonValue[];
  context_receipts: RecordAuditReceipt[]; episode_receipts: RecordAuditReceipt[];
};
const EPISODE_AUDIT_SQL = `SELECT ep.*,to_jsonb(c) AS context_record,
  to_jsonb(v) AS policy_record,r.decision_context_id AS recommendation_context_id,
  r.policy_version_id AS recommendation_policy_id,a.conditions AS authorization_conditions,
  (SELECT COALESCE(jsonb_agg(jsonb_build_object('actorType',e.actor_type,'actorId',e.actor_id,'payload',e.payload) ORDER BY e.sequence),'[]'::jsonb)
   FROM t2k_reference.lifecycle_events e WHERE e.object_type='decision_context' AND e.object_id=c.id AND e.event_type='decision_context_created') AS context_receipts,
  (SELECT COALESCE(jsonb_agg(jsonb_build_object('actorType',e.actor_type,'actorId',e.actor_id,'payload',e.payload) ORDER BY e.sequence),'[]'::jsonb)
   FROM t2k_reference.lifecycle_events e WHERE e.object_type='decision_episode' AND e.object_id=ep.id AND e.event_type='decision_episode_opened') AS episode_receipts
  FROM t2k_reference.decision_episodes ep
  JOIN t2k_reference.decision_contexts c ON c.id=ep.decision_context_id
  JOIN (${FROZEN_POLICY_SELECT}) v ON v.id=c.policy_version_id
  JOIN t2k_reference.authorized_decisions a ON a.id=ep.authorized_decision_id
  JOIN t2k_reference.recommendations r ON r.id=a.recommendation_id`;
function episodeBindingValid(row: EpisodeAuditRow) {
  try {
    const ep = camelizeRow<ReferenceEpisodeRecord>(row);
    const context = camelizeRow<ReferenceDecisionContextRecord>(row.context_record);
    const policy = camelizeRow<FrozenPolicyRow>(row.policy_record);
    const cr = row.context_receipts[0], er = row.episode_receipts[0];
    return policyBindingValid(policy) && contextBindingValid(context,policy) &&
      ep.policyVersionId === policy.id && ep.learningMode === policy.learningMode &&
      semanticHash(ep.stateSnapshot) === semanticHash(context.stateSnapshot) &&
      semanticHash(ep.learningContract) === semanticHash(context.learningContract) &&
      row.recommendation_context_id === context.id && row.recommendation_policy_id === policy.id &&
      row.context_receipts.length === 1 && !!cr &&
      cr.actorType === context.createdByActorType && cr.actorId === context.createdByActorId &&
      cr.payload.contextKey === context.contextKey && cr.payload.contextHash === context.contextHash &&
      cr.payload.policyVersionId === policy.id && cr.payload.policyContentHash === policy.contentHash &&
      row.episode_receipts.length === 1 && !!er &&
      er.actorType === ep.openedByActorType && er.actorId === ep.openedByActorId &&
      er.payload.contextId === context.id && er.payload.policyVersionId === policy.id &&
      er.payload.authorizationId === ep.authorizedDecisionId &&
      // Older opening receipts omitted this value. Never call them fully bound.
      (!Object.hasOwn(er.payload, "externalEffect") || er.payload.externalEffect === ep.externalEffect) &&
      // For open episodes, even legacy records can only skip terminal receipt
      // reconciliation when an explicit, audit-bound human authorization permits internal execution.
      (ep.externalEffect || ep.lifecycleStatus === "closed" || (Array.isArray(row.authorization_conditions) &&
        row.authorization_conditions.some(condition => condition && typeof condition === "object" &&
          !Array.isArray(condition) && condition.executionEffect === "internal")));
  } catch { return false; }
}

async function requireFrozenPolicy(client: PoolClient, id: string) {
  const row = await one(client, FROZEN_POLICY_SELECT + " WHERE versions.id = $1 FOR SHARE OF versions",
    [id], "Frozen policy version not found.");
  const policy = camelizeRow<FrozenPolicyRow>(row);
  if (!policyBindingValid(policy)) throw new ReferenceLifecycleConflictError("Frozen policy content hash or parent binding does not match persisted content.");
  return policy;
}

async function requireFrozenContext(client: PoolClient, id: string) {
  const row = await one(client, "SELECT * FROM t2k_reference.decision_contexts WHERE id = $1 FOR SHARE",
    [id], "Frozen Decision Context not found.");
  const context = camelizeRow<ReferenceDecisionContextRecord>(row);
  const policy = await requireFrozenPolicy(client, context.policyVersionId);
  if (!contextBindingValid(context, policy)) throw new ReferenceLifecycleConflictError("Frozen Decision Context hash or policy binding does not match persisted content.");
  return { context, policy };
}

function verifyLifecycleEventRows(
  rows: QueryResultRow[],
  anchor?: ReferenceEventChainAnchor
): ReferenceEventChainVerification {
  let previousHash = GENESIS_EVENT_HASH;
  let anchorMatched = anchor?.eventCount === 0 && anchor.headHash === GENESIS_EVENT_HASH;
  let count = 0;
  for (const row of rows) {
    const event = camelizeRow<ReferenceLifecycleEventRecord>(row);
    const expected = createHash("sha256")
      .update(previousHash)
      .update(
        JSON.stringify(
          stableValue({
            id: event.id,
            eventType: event.eventType,
            objectType: event.objectType,
            objectId: event.objectId,
            actorType: event.actorType,
            actorId: event.actorId,
            payload: event.payload,
            createdAt: event.createdAt,
          })
        )
      )
      .digest("hex");
    if (event.previousHash !== previousHash || event.eventHash !== expected) {
      return {
        valid: false,
        eventCount: rows.length,
        headHash: previousHash,
        invalidSequence: Number(event.sequence),
        ...(anchor ? { anchorMatched: false } : {}),
      };
    }
    previousHash = event.eventHash;
    count += 1;
    if (anchor?.eventCount === count) anchorMatched = previousHash === anchor.headHash;
  }
  return {
    valid: !anchor || anchorMatched,
    eventCount: rows.length,
    headHash: previousHash,
    invalidSequence: null,
    ...(anchor ? { anchorMatched } : {}),
  };
}

function postgresError(error: unknown, fallback: string): never {
  if (error && typeof error === "object" && "code" in error) {
    if (error.code === "23505") {
      throw new ReferenceLifecycleConflictError(fallback);
    }
    if (error.code === "23503" || error.code === "23514" || error.code === "22P02") {
      throw new ReferenceLifecycleValidationError(fallback);
    }
  }
  throw error;
}

async function one<Row extends QueryResultRow>(
  client: PoolClient,
  text: string,
  values: unknown[],
  notFoundMessage: string
) {
  const result = await client.query<Row>(text, values);
  if (!result.rows[0]) {
    throw new ReferenceLifecycleNotFoundError(notFoundMessage);
  }
  return result.rows[0];
}

function validateReconciliationProposalRecord(
  proposal: ReferenceReconciliationProposalRecord
) {
  const receiptIds = proposal.executionReceipts.map(
    (receipt) => receipt.receiptId
  );
  const expectedProposalHash = computeReferenceReconciliationProposalHash({
    proposalKey: proposal.proposalKey,
    objectType: proposal.objectType,
    objectKey: proposal.objectKey,
    baseRevisionId: proposal.baseRevisionId,
    proposedContent: proposal.proposedContent,
    evidence: proposal.evidence,
    executionReceiptIds: proposal.executionReceiptIds,
    requiredReviewerRole: proposal.requiredReviewerRole,
    rationale: proposal.rationale,
  });
  if (
    semanticHash(proposal.proposedContent) !== proposal.contentHash ||
    expectedProposalHash !== proposal.proposalHash ||
    JSON.stringify(receiptIds) !==
      JSON.stringify(proposal.executionReceiptIds) ||
    proposal.executionReceipts.some(
      (receipt) =>
        computeReferenceReconciliationExecutionReceiptDigest(
          receipt.receiptSnapshot
        ) !== receipt.receiptDigest
    ) ||
    semanticHash(proposal.executionReceipts) !== proposal.executionEvidenceHash
  ) {
    throw new ReferenceLifecycleValidationError(
      "The persisted reconciliation proposal or evidence failed its hash check."
    );
  }
  return proposal;
}

async function loadReconciliationProposal(
  client: PoolClient,
  proposalId: string
) {
  const row = await one(
    client,
    `SELECT proposals.*,
            COALESCE(
              (
                SELECT ARRAY_AGG(links.receipt_id ORDER BY links.position)
                FROM t2k_reference.reconciliation_proposal_receipts AS links
                WHERE links.proposal_id = proposals.id
              ),
              ARRAY[]::uuid[]
            ) AS execution_receipt_ids
            ,
            COALESCE(
              (
                SELECT JSONB_AGG(
                  JSONB_BUILD_OBJECT(
                    'receiptId', links.receipt_id,
                    'receiptDigest', links.receipt_digest,
                    'receiptSnapshot', links.receipt_snapshot
                  ) ORDER BY links.position
                )
                FROM t2k_reference.reconciliation_proposal_receipts AS links
                WHERE links.proposal_id = proposals.id
              ),
              '[]'::jsonb
            ) AS execution_receipts
     FROM t2k_reference.reconciliation_proposals AS proposals
     WHERE proposals.id = $1`,
    [proposalId],
    "Reconciliation proposal not found."
  );
  return validateReconciliationProposalRecord(
    camelizeRow<ReferenceReconciliationProposalRecord>(row)
  );
}

async function loadReconciliationDisposition(
  client: PoolClient,
  dispositionId: string
) {
  const row = await one(
    client,
    `SELECT *
     FROM t2k_reference.reconciliation_dispositions
     WHERE id = $1`,
    [dispositionId],
    "Reconciliation disposition not found."
  );
  return camelizeRow<ReferenceReconciliationDispositionRecord>(row);
}

async function loadReconciliationRevision(
  client: PoolClient,
  revisionId: string
) {
  const row = await one(
    client,
    `SELECT *
     FROM t2k_reference.reconciliation_revisions
     WHERE id = $1`,
    [revisionId],
    "Canonical reconciliation revision not found."
  );
  return camelizeRow<ReferenceReconciliationRevisionRecord>(row);
}

async function loadReconciliationActivation(
  client: PoolClient,
  activationId: string
) {
  const row = await one(
    client,
    `SELECT activations.id, activations.canonical_object_id,
            activations.activated_revision_id,
            activations.previous_revision_id, activations.activation_type,
            activations.source_proposal_id,
            activations.approval_disposition_id, activations.rationale,
            activations.idempotency_key,
            activations.activated_by_actor_type,
            activations.activated_by_actor_id,
            activations.activated_by_role, activations.created_at,
            activations.sequence::integer AS sequence
     FROM t2k_reference.reconciliation_activations AS activations
     WHERE id = $1`,
    [activationId],
    "Reconciliation activation not found."
  );
  return camelizeRow<ReferenceReconciliationActivationRecord>(row);
}

// Static, parameterized scope queries. Creation events define a membership
// watermark independent of mutable timestamps/statuses and UUID sort order.
const pageSpecs = {
  policyVersions: {
    table:"reasoning_policy_versions",
    scope:"SELECT r.id FROM t2k_reference.reasoning_policy_versions r WHERE r.policy_id=$1",
    event:`((e.object_type='reasoning_policy_version' AND e.event_type='policy_version_proposed' AND e.object_id=r.id)
      OR (e.object_type='policy_promotion' AND e.event_type IN ('candidate_promoted','candidate_promoted_and_deployed')
          AND e.payload->>'toPolicyVersionId'=r.id::text))`,
  },
  contexts: {
    table:"decision_contexts",
    scope:"SELECT r.id FROM t2k_reference.decision_contexts r JOIN t2k_reference.reasoning_policy_versions v ON v.id=r.policy_version_id WHERE v.policy_id=$1",
    event:"e.object_type='decision_context' AND e.event_type='decision_context_created' AND e.object_id=r.id",
  },
  episodes: {
    table:"decision_episodes",
    scope:"SELECT r.id FROM t2k_reference.decision_episodes r JOIN t2k_reference.reasoning_policy_versions v ON v.id=r.policy_version_id JOIN t2k_reference.decision_contexts c ON c.id=r.decision_context_id AND c.policy_version_id=r.policy_version_id WHERE v.policy_id=$1",
    event:"e.object_type='decision_episode' AND e.event_type='decision_episode_opened' AND e.object_id=r.id",
  },
  candidates: {
    table:"learning_candidates",
    scope:"SELECT r.id FROM t2k_reference.learning_candidates r WHERE r.policy_id=$1",
    event:"e.object_type='learning_candidate' AND e.event_type='learning_candidate_proposed' AND e.object_id=r.id",
  },
  evaluations: {
    table:"policy_evaluations",
    scope:"SELECT r.id FROM t2k_reference.policy_evaluations r JOIN t2k_reference.learning_candidates c ON c.id=r.learning_candidate_id WHERE c.policy_id=$1",
    event:"e.object_type='policy_evaluation' AND e.event_type='policy_replay_computed' AND e.object_id=r.id",
  },
  promotions: {
    table:"policy_promotions",
    scope:"SELECT r.id FROM t2k_reference.policy_promotions r JOIN t2k_reference.learning_candidates c ON c.id=r.learning_candidate_id WHERE c.policy_id=$1",
    event:"e.object_type='policy_promotion' AND e.event_type IN ('candidate_promoted','candidate_promoted_and_deployed') AND e.object_id=r.id",
  },
} satisfies Record<ReferenceSnapshotPageCollection,{table:string;scope:string;event:string}>;

function validPageSequence(value:unknown): value is string {
  return typeof value === "string" && /^(0|[1-9]\d{0,18})$/.test(value) && BigInt(value)<=9223372036854775807n;
}

export class PostgresReferenceLifecycle {
  private readonly pool: Pool;
  private readonly ownsPool: boolean;

  constructor(options: PostgresReferenceLifecycleOptions) {
    if (options.pool && options.connectionString) {
      throw new ReferenceLifecycleValidationError(
        "Provide either pool or connectionString, not both."
      );
    }
    if (!options.pool && !options.connectionString) {
      throw new ReferenceLifecycleValidationError(
        "Postgres connectionString or pool is required."
      );
    }
    this.ownsPool = !options.pool;
    this.pool =
      options.pool ??
      new Pool({
        connectionString: options.connectionString,
        application_name: options.applicationName ?? "t2k-reference-lifecycle",
        max: options.maxConnections ?? 5,
        ssl: options.ssl,
      });
  }

  async migrate() {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        ["t2k_reference:migration"]
      );
      await client.query("CREATE SCHEMA IF NOT EXISTS t2k_reference");
      await client.query(
        `CREATE TABLE IF NOT EXISTS t2k_reference.schema_migrations (
           version INTEGER PRIMARY KEY,
           applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
         )`
      );
      const current = await client.query<{ version: number | null }>(
        `SELECT MAX(version)::integer AS version
         FROM t2k_reference.schema_migrations`
      );
      const currentVersion = current.rows[0]?.version ?? null;
      if (
        currentVersion !== null &&
        currentVersion > REFERENCE_LIFECYCLE_SCHEMA_VERSION
      ) {
        throw new ReferenceLifecycleConflictError(
          `Reference schema version ${currentVersion} is newer than this runtime's supported version ${REFERENCE_LIFECYCLE_SCHEMA_VERSION}.`
        );
      }
      await client.query(REFERENCE_LIFECYCLE_SCHEMA_SQL);
      const applied = await client.query<{ present: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM t2k_reference.schema_migrations WHERE version = $1
         ) AS present`,
        [REFERENCE_LIFECYCLE_SCHEMA_VERSION]
      );
      if (!applied.rows[0]?.present) {
        throw new ReferenceLifecycleConflictError(
          `Reference schema version ${REFERENCE_LIFECYCLE_SCHEMA_VERSION} was not recorded.`
        );
      }
      await client.query("COMMIT");
      return REFERENCE_LIFECYCLE_SCHEMA_VERSION;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async close() {
    if (this.ownsPool) await this.pool.end();
  }

  private async transaction<T>(operation: (client: PoolClient) => Promise<T>) {
    const client = await this.pool.connect();
    try {
      // The event ledger already serializes commit-time writers. Acquire its
      // lock before any mutable lifecycle read/row lock, with a fresh snapshot
      // after waiting even when the supplied pool defaults to repeatable read.
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await client.query("SET LOCAL TIME ZONE 'UTC'");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('t2k_reference.lifecycle_events'))");
      const result = await operation(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  private async repeatableRead<T>(operation: (client: PoolClient) => Promise<T>) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await client.query("SET LOCAL TIME ZONE 'UTC'");
      const result = await operation(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  private async requireBoundCandidateEvidence(
    client: PoolClient,
    candidateId: string,
    operation: string,
    promotedVersionId?: string,
    historicalRollback?: { events: ReferenceLifecycleEventRecord[]; deployedBeforeSequence: number }
  ) {
    const candidate = await one<CandidateReplayContract & { matches_version: boolean }>(
      client,
      `SELECT candidates.*, versions.learning_mode, versions.reward_spec,
              versions.specification AS baseline_specification,
              ($2::uuid IS NULL OR EXISTS (
                SELECT 1
                FROM t2k_reference.reasoning_policy_versions AS promoted
                WHERE promoted.id = $2
                  AND promoted.policy_id = candidates.policy_id
                  AND promoted.parent_version_id = versions.id
                  AND promoted.policy_version = candidates.proposed_policy_version
                  AND promoted.learning_mode = versions.learning_mode
                  AND promoted.reward_spec = candidates.proposed_reward_spec
                  AND promoted.specification = candidates.proposed_specification
              )) AS matches_version
       FROM t2k_reference.learning_candidates AS candidates
       INNER JOIN t2k_reference.reasoning_policy_versions AS versions
         ON versions.id = candidates.source_policy_version_id
        AND versions.policy_id = candidates.policy_id
       WHERE candidates.id = $1`,
      [candidateId, promotedVersionId ?? null],
      "Learning candidate not found."
    );
    if (!candidate.matches_version) {
      throw new ReferenceLifecycleConflictError(
        `${operation} requires the evaluated policy version, learning mode and reward contract.`
      );
    }
    const evaluations = await client.query<{
      id: string;
      baseline_policy_version_id: string;
      holdout_episode_ids: string[];
      lifecycle_status: string;
      evaluated_by_actor_id: string;
      metrics: ReferencePolicyEvaluationRecord["metrics"];
    }>(
      `SELECT id, baseline_policy_version_id, holdout_episode_ids, lifecycle_status,
              evaluated_by_actor_id, metrics
       FROM t2k_reference.policy_evaluations
       WHERE learning_candidate_id = $1 ORDER BY created_at, id`,
      [candidateId]
    );
    if (evaluations.rows.some((row) => row.lifecycle_status === "failed")) {
      throw new ReferenceLifecycleConflictError(
        "Promotion is blocked while any evaluation has failed."
      );
    }
    // Legacy evaluations remain visible. A proposed candidate needs a new
    // bound pass before it can advance. Historical failures still block it.
    const bound = evaluations.rows.filter((row) =>
      Object.hasOwn(row.metrics, "evidenceHash")
    );
    if (!bound.some((row) => row.lifecycle_status === "passed")) {
      throw new ReferenceLifecycleConflictError(
        "Promotion requires at least one computed passing evaluation with bound replay evidence."
      );
    }
    const training = await replayEvidence(
      client, candidate, candidate.training_episode_ids, "training", operation
    );
    const allHoldouts = await replayEvidence(
      client,
      candidate,
      [...new Set(bound.flatMap((row) => row.holdout_episode_ids))],
      "holdout",
      operation
    );
    const evaluationEvents = historicalRollback?.events ?? (await client.query(
      `SELECT * FROM t2k_reference.lifecycle_events WHERE object_type='policy_evaluation'
       AND event_type='policy_replay_computed' AND object_id=ANY($1::uuid[])`,[bound.map(row=>row.id)]
    )).rows.map(row=>camelizeRow<ReferenceLifecycleEventRecord>(row));
    const byId = new Map(allHoldouts.map((row) => [row.id, row]));
    let passingCurrentReplay = false;
    let passingHistoricalWeakReplay = false;
    for (const evaluation of bound) {
      const holdout = evaluation.holdout_episode_ids.map((id) => byId.get(id)!);
      const { evidenceHash, ...metrics } = evaluation.metrics;
      if (
        evaluation.baseline_policy_version_id !== candidate.source_policy_version_id ||
        evaluation.lifecycle_status !== metrics.status ||
        evidenceHash !== replayBinding(candidate, training, holdout, metrics)
      ) {
        throw new ReferenceLifecycleConflictError(
          `${operation} requires the same replay evidence that was evaluated.`
        );
      }
      // The separate audit receipt binds the original evaluator and exact
      // replay evidence, not only a current recomputation of mutable rows.
      const receipts = evaluationEvents.filter(e=>e.objectType==="policy_evaluation"&&e.eventType==="policy_replay_computed"&&e.objectId===evaluation.id);
      const receipt = receipts[0];
      if (receipts.length!==1 || !receipt || receipt.actorType!=="human" || receipt.actorId!==evaluation.evaluated_by_actor_id ||
          receipt.payload.candidateId!==candidate.id || receipt.payload.status!==evaluation.lifecycle_status ||
          receipt.payload.evidenceHash!==evidenceHash || receipt.payload.sampleSize!==metrics.sampleSize ||
          (historicalRollback && Number(receipt.sequence)>=historicalRollback.deployedBeforeSequence)) {
        throw new ReferenceLifecycleConflictError(`${operation} requires the original bound evaluation audit receipt.`);
      }
      // The stored result and its (unkeyed) hash can predate an evaluator fix,
      // or be rewritten together by a database actor. Re-execute the bound
      // held-out facts under the current evaluator before a passing result can
      // authorize promotion, staged deployment, or reactivation.
      if (evaluation.lifecycle_status === "passed") {
        const replay = evaluateReferenceReplay({
          candidateSpecification: candidate.proposed_specification,
          baselineSpecification: candidate.baseline_specification,
          episodes: holdout.map((row) => ({
            episodeId: row.id, state: row.state_snapshot, loggedAction: row.logged_action,
            scalarReward: row.evaluation_reward, learningMode: row.learning_mode,
            behaviorProbability: row.behavior_probability,
            guardrailViolation: row.lifecycle_status === "guardrail_violation",
          })),
        });
        const { changedActionSupport: _support, ...legacyMetrics } = replay;
        // Allow a genuinely supported prior receipt with identical legacy
        // metrics, but not a prior pass caused by missing changed-action support.
        const expected = Object.hasOwn(metrics, "changedActionSupport") ? replay : legacyMetrics;
        if (replay.status === "passed" && replay.statisticallyWeak === false && semanticHash(expected) === semanticHash(metrics)) {
          passingCurrentReplay = true;
        }
        // Narrow restorative exception for an actual formerly deployed
        // receipt, not a way to approve a new candidate. Its old evaluation
        // must be independently recorded before that deployment, exact
        // evidence and all numeric metrics must still match, both changed
        // actions must have support, and the ONLY current downgrades must be
        // rules added since: the under-20 sample floor for a pre-floor
        // receipt, and the logged chance that a changed action now needs.
        const preFloor = !Object.hasOwn(metrics, "changedActionSupport") &&
          metrics.statisticallyWeak === true && replay.statisticallyWeak &&
          replay.sampleSize === holdout.length && replay.sampleSize < 20;
        const unloggedChances = replay.episodeResults.filter((episode) =>
          episode.candidateAction !== episode.baselineAction && episode.behaviorProbability === 1).length;
        if (historicalRollback && replay.status === "needs_review" &&
            (preFloor || (unloggedChances > 0 && !replay.statisticallyWeak)) &&
            replay.changedActionSupport.length > 0 && replay.changedActionSupport.every(slice => slice.sufficient)) {
          const legacy = { ...expected, status: "passed", warnings: expected.warnings
            .filter(warning => warning !== unloggedChanceWarning(unloggedChances, replay.actionChanges))
            .map(warning =>
              warning === "Fewer than 20 held-out episodes: treat this estimate as directional evidence, not statistical generalization; this sample cannot authorize promotion."
                ? "Fewer than 20 held-out episodes: treat this estimate as directional evidence, not statistical generalization."
                : warning) };
          if (semanticHash(legacy) === semanticHash(metrics)) passingHistoricalWeakReplay = true;
        }
      }
    }
    if (!passingCurrentReplay && !passingHistoricalWeakReplay) {
      throw new ReferenceLifecycleConflictError(
        `${operation} requires a passing evaluation verified against the current replay evaluator and changed-action support; re-evaluate before promotion or deployment.`
      );
    }
    return { evaluations: evaluations.rows, evidenceMode: passingCurrentReplay ? "current_replay_verified" as const : "legacy_weak_restoration_only" as const };
  }

  private async requireRestorativeRollbackEvidence(
    client: PoolClient,
    promotionId: string,
    currentVersionId: string,
    targetVersionId: string,
    currentPromoterId: string,
    currentCandidateId: string
  ) {
    const current = await requireFrozenPolicy(client, currentVersionId);
    const target = await requireFrozenPolicy(client, targetVersionId);
    if (current.parentVersionId !== target.id || current.policyId !== target.policyId ||
        current.lifecycleStatus !== "deployed" || target.lifecycleStatus !== "accepted" ||
        !target.deployedAt || !target.reviewedAt || !target.reviewedByActorId) {
      throw new ReferenceLifecycleConflictError("Rollback requires the exact previously deployed, reviewed parent version.");
    }
    // History is required for restoration, including the current promotion's
    // exact from/to pointer: a database edit of previous_active_version_id is
    // not authority. The unkeyed ledger is not proof against a DB owner who
    // can rewrite every row and hash; an independent anchor remains necessary.
    const history = await client.query(`SELECT *, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at
      FROM t2k_reference.lifecycle_events ORDER BY sequence ASC`);
    if (!verifyLifecycleEventRows(history.rows).valid) throw new ReferenceLifecycleConflictError("Rollback requires a valid lifecycle event chain.");
    const events = history.rows.map(row => camelizeRow<ReferenceLifecycleEventRecord>(row));
    const promotionReceipt = (id: string, from: string, to: FrozenPolicyRow, promotedBy: string) => {
      const approval = events.filter(e => e.objectType === "policy_promotion" && e.objectId === id &&
        ["candidate_promoted","candidate_promoted_and_deployed"].includes(e.eventType));
      const e = approval[0];
      if (approval.length !== 1 || !e || e.actorType !== "human" || e.actorId !== promotedBy ||
          to.reviewedByActorId !== promotedBy || e.payload.fromPolicyVersionId !== from ||
          e.payload.toPolicyVersionId !== to.id || e.payload.contentHash !== to.contentHash) {
        throw new ReferenceLifecycleConflictError("Rollback requires exact historical promotion approval evidence.");
      }
      const staged = events.filter(item => item.objectType === "policy_promotion" && item.objectId === id && item.eventType === "staged_promotion_deployed");
      if (e.eventType === "candidate_promoted" && (staged.length !== 1 || staged[0]!.actorType !== "human" ||
          staged[0]!.payload.fromPolicyVersionId !== from || staged[0]!.payload.toPolicyVersionId !== to.id ||
          Number(staged[0]!.sequence) <= Number(e.sequence)) ||
          e.eventType === "candidate_promoted_and_deployed" && staged.length !== 0) {
        throw new ReferenceLifecycleConflictError("Rollback requires historical deployment evidence.");
      }
      return { approval: e, deployment: e.eventType === "candidate_promoted" ? staged[0]! : e };
    };
    const currentReceipt = promotionReceipt(promotionId, target.id, current, currentPromoterId);
    if (currentReceipt.approval.payload.candidateId !== currentCandidateId ||
        current.proposedByActorId !== `candidate:${currentCandidateId}`) {
      throw new ReferenceLifecycleConflictError("Rollback current promotion candidate binding is invalid.");
    }
    const promotion = await client.query<{
      id: string; lifecycle_status: string; learning_candidate_id: string; previous_active_version_id: string;
      promoted_by_actor_id: string; deployed_at: Date | string | null;
    }>(`SELECT id,lifecycle_status,learning_candidate_id,previous_active_version_id,promoted_by_actor_id,deployed_at
      FROM t2k_reference.policy_promotions WHERE promoted_policy_version_id=$1`, [target.id]);
    if (promotion.rows.length > 1) throw new ReferenceLifecycleConflictError("Rollback requires one historical promotion receipt.");
    const prior = promotion.rows[0];
    if (prior) {
      if (prior.lifecycle_status !== "deployed" || !prior.deployed_at || prior.previous_active_version_id !== target.parentVersionId) {
        throw new ReferenceLifecycleConflictError("Rollback cannot reactivate a staged or mismatched historical candidate.");
      }
      const receipt = promotionReceipt(prior.id, prior.previous_active_version_id, target, prior.promoted_by_actor_id);
      if (receipt.approval.payload.candidateId !== prior.learning_candidate_id || target.proposedByActorId !== `candidate:${prior.learning_candidate_id}` ||
          Number(receipt.deployment.sequence) >= Number(currentReceipt.approval.sequence)) {
        throw new ReferenceLifecycleConflictError("Rollback historical candidate deployment chronology is invalid.");
      }
      const { evidenceMode } = await this.requireBoundCandidateEvidence(
        client, prior.learning_candidate_id, "Rollback to a promoted candidate", target.id,
        { events, deployedBeforeSequence: Number(receipt.approval.sequence) }
      );
      return evidenceMode;
    }
    const historical = events.filter(e => e.objectType === "reasoning_policy_version" && e.objectId === target.id);
    const proposed = historical.filter(e => e.eventType === "policy_version_proposed" && e.payload.contentHash === target.contentHash &&
      e.payload.policyId === target.policyId && e.payload.policyVersion === target.policyVersion);
    const accepted = historical.filter(e => e.eventType === "policy_version_accepted" && e.actorType === "human" && e.actorId === target.reviewedByActorId);
    const deployed = historical.filter(e => e.eventType === "policy_version_deployed" && e.actorType === "human" &&
      Number(e.sequence) < Number(currentReceipt.approval.sequence));
    if (proposed.length !== 1 || accepted.length !== 1 || deployed.length !== 1 ||
        Number(proposed[0]!.sequence) >= Number(accepted[0]!.sequence) || Number(accepted[0]!.sequence) >= Number(deployed[0]!.sequence)) {
      throw new ReferenceLifecycleConflictError("Rollback requires historical direct policy approval and deployment evidence.");
    }
    return "historically_approved_direct_version" as const;
  }

  private async requireReactivationEvidence(
    client: PoolClient,
    versionId: string,
    operation: string
  ) {
    const promotion = await client.query<{
      lifecycle_status: string;
      learning_candidate_id: string;
    }>(
      `SELECT lifecycle_status, learning_candidate_id
       FROM t2k_reference.policy_promotions
       WHERE promoted_policy_version_id = $1
       LIMIT 1`,
      [versionId]
    );
    if (promotion.rows[0]?.lifecycle_status === "accepted") {
      throw new ReferenceLifecycleConflictError(
        "A staged candidate version must be deployed through deployPromotion()."
      );
    }
    if (promotion.rows[0]) {
      await this.requireBoundCandidateEvidence(
        client,
        promotion.rows[0].learning_candidate_id,
        operation,
        versionId
      );
    }
    await requireFrozenPolicy(client, versionId);
  }

  private async lockReconciliationIdempotency(
    client: PoolClient,
    idempotencyKey: string
  ) {
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      [`t2k_reference:reconciliation:idempotency:${idempotencyKey}`]
    );
  }

  private async appendEvent(
    client: PoolClient,
    input: {
      eventType: string;
      objectType: string;
      objectId: string;
      actor: ReferenceLifecycleActor;
      payload?: JsonObject;
    }
  ) {
    const actor = requireActor(input.actor);
    const payload = immutableJsonObjectSnapshot(input.payload ?? {}, "event payload");
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext('t2k_reference.lifecycle_events'))"
    );
    const previous = await client.query<{ event_hash: string }>(
      `SELECT event_hash
       FROM t2k_reference.lifecycle_events
       ORDER BY sequence DESC
       LIMIT 1`
    );
    const previousHash = previous.rows[0]?.event_hash ?? GENESIS_EVENT_HASH;
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    const eventBody = {
      id,
      eventType: input.eventType,
      objectType: input.objectType,
      objectId: input.objectId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      payload,
      createdAt,
    };
    const eventHash = createHash("sha256")
      .update(previousHash)
      .update(JSON.stringify(stableValue(eventBody)))
      .digest("hex");
    await client.query(
      `INSERT INTO t2k_reference.lifecycle_events (
         id, event_type, object_type, object_id, actor_type, actor_id,
         payload, previous_hash, event_hash, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        id,
        input.eventType,
        input.objectType,
        input.objectId,
        actor.actorType,
        actor.actorId,
        json(payload),
        previousHash,
        eventHash,
        createdAt,
      ]
    );
  }

  async createPolicy(
    input: {
      policyKey: string;
      label: string;
      description?: string;
      decisionType: string;
    },
    actorInput: ReferenceLifecycleActor
  ) {
    const actor = requireActor(actorInput);
    const policyKey = requireText(input.policyKey, "policyKey");
    const label = requireText(input.label, "label");
    const description = input.description?.trim() ?? "";
    const decisionType = requireText(input.decisionType, "decisionType");
    return this.transaction(async (client) => {
      const id = randomUUID();
      try {
        const result = await client.query(
          `INSERT INTO t2k_reference.reasoning_policies (
             id, policy_key, label, description, decision_type,
             created_by_actor_type, created_by_actor_id
           ) VALUES ($1, $2, $3, $4, $5, $6, $7)
           RETURNING *`,
          [
            id,
            policyKey,
            label,
            description,
            decisionType,
            actor.actorType,
            actor.actorId,
          ]
        );
        await this.appendEvent(client, {
          eventType: "policy_created",
          objectType: "reasoning_policy",
          objectId: id,
          actor,
          payload: { policyKey, decisionType },
        });
        return camelizeRow<ReferencePolicyRecord>(result.rows[0]!);
      } catch (error) {
        postgresError(error, "policyKey or decisionType already exists.");
      }
    });
  }

  async createPolicyVersion(
    policyKey: string,
    input: {
      policyVersion: string;
      learningMode: DecisionLearningMode;
      specification: JsonObject;
      rewardSpec: RewardDimensionSpec[];
      parentVersionId?: string | null;
      rationale: string;
    },
    actorInput: ReferenceLifecycleActor
  ) {
    const actor = requireActor(actorInput);
    const normalizedPolicyKey = requireText(policyKey, "policyKey");
    const version = requireText(input.policyVersion, "policyVersion");
    if (!SEMVER_PATTERN.test(version)) {
      throw new ReferenceLifecycleValidationError(
        "policyVersion must be a semantic version."
      );
    }
    const specification = immutableJsonObjectSnapshot(input.specification, "specification");
    parseReferencePolicySpecification(specification);
    if (!Array.isArray(input.rewardSpec) || input.rewardSpec.length === 0) {
      throw new ReferenceLifecycleValidationError("rewardSpec is required.");
    }
    const rewardSpec = JSON.parse(json(input.rewardSpec)) as RewardDimensionSpec[];
    const learningMode = input.learningMode;
    const parentVersionId = input.parentVersionId == null ? null : requireUuid(input.parentVersionId, "parentVersionId");
    const rationale = requireText(input.rationale, "rationale");
    evaluateReferenceReward({ rewardSpec, observations: [] });
    return this.transaction(async (client) => {
      const policy = await one<{ id: string }>(
        client,
        `SELECT id FROM t2k_reference.reasoning_policies
         WHERE policy_key = $1 AND lifecycle_status = 'active'
         FOR UPDATE`,
        [normalizedPolicyKey],
        "Reasoning policy not found."
      );
      let parentContentHash: string | null = null;
      if (parentVersionId) {
        const parent = await one<{
          content_hash: string;
          policy_version: string;
        }>(
          client,
          `SELECT content_hash, policy_version
           FROM t2k_reference.reasoning_policy_versions
           WHERE id = $1 AND policy_id = $2`,
          [parentVersionId, policy.id],
          "parentVersionId does not belong to this policy."
        );
        if (compareSemanticVersions(version, parent.policy_version) <= 0) {
          throw new ReferenceLifecycleValidationError(
            "A child policy version must be greater than its parent version."
          );
        }
        await requireFrozenPolicy(client, parentVersionId);
        parentContentHash = parent.content_hash;
      }
      const id = randomUUID();
      const contentHash = semanticHash({
        policyKey: normalizedPolicyKey,
        policyVersion: version,
        learningMode,
        specification,
        rewardSpec,
        parentContentHash,
      });
      try {
        const result = await client.query(
          `INSERT INTO t2k_reference.reasoning_policy_versions (
             id, policy_id, policy_version, learning_mode, specification,
             reward_spec, content_hash, parent_version_id, rationale,
             proposed_by_actor_type, proposed_by_actor_id
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           RETURNING *`,
          [
            id,
            policy.id,
            version,
            learningMode,
            json(specification),
            json(rewardSpec),
            contentHash,
            parentVersionId,
            rationale,
            actor.actorType,
            actor.actorId,
          ]
        );
        await this.appendEvent(client, {
          eventType: "policy_version_proposed",
          objectType: "reasoning_policy_version",
          objectId: id,
          actor,
          payload: { policyId: policy.id, policyVersion: version, contentHash },
        });
        return camelizeRow<ReferencePolicyVersionRecord>(result.rows[0]!);
      } catch (error) {
        postgresError(error, "This policy version or semantic content already exists.");
      }
    });
  }

  async acceptPolicyVersion(
    policyKey: string,
    policyVersion: string,
    rationale: string,
    actorInput: ReferenceLifecycleActor
  ) {
    const actor = requireHuman(actorInput, "Policy acceptance");
    return this.transaction(async (client) => {
      const row = await one<{
        id: string;
        lifecycle_status: string;
        proposed_by_actor_id: string;
      }>(
        client,
        `SELECT versions.id, versions.lifecycle_status, versions.proposed_by_actor_id
         FROM t2k_reference.reasoning_policy_versions AS versions
         INNER JOIN t2k_reference.reasoning_policies AS policies
           ON policies.id = versions.policy_id
         WHERE policies.policy_key = $1 AND versions.policy_version = $2
         FOR UPDATE OF versions`,
        [requireText(policyKey, "policyKey"), requireText(policyVersion, "policyVersion")],
        "Policy version not found."
      );
      await requireFrozenPolicy(client, row.id);
      if (row.lifecycle_status !== "draft") {
        throw new ReferenceLifecycleConflictError(
          "Only a draft policy version can be accepted."
        );
      }
      requireDifferentActor(
        actor.actorId,
        row.proposed_by_actor_id,
        "The policy proposer cannot accept the same version."
      );
      const result = await client.query(
        `UPDATE t2k_reference.reasoning_policy_versions
         SET lifecycle_status = 'accepted', reviewed_by_actor_id = $2,
             reviewed_at = NOW(), evaluation_summary = $3
         WHERE id = $1
         RETURNING *`,
        [
          row.id,
          actor.actorId,
          json({ reviewRationale: requireText(rationale, "rationale") }),
        ]
      );
      await this.appendEvent(client, {
        eventType: "policy_version_accepted",
        objectType: "reasoning_policy_version",
        objectId: row.id,
        actor,
        payload: { rationale },
      });
      return camelizeRow<ReferencePolicyVersionRecord>(result.rows[0]!);
    });
  }

  async deployPolicyVersion(
    policyKey: string,
    policyVersion: string,
    actorInput: ReferenceLifecycleActor
  ) {
    const actor = requireHuman(actorInput, "Policy deployment");
    return this.transaction(async (client) => {
      const policy = await one<{ id: string; active_version_id: string | null }>(
        client,
        `SELECT id, active_version_id
         FROM t2k_reference.reasoning_policies
         WHERE policy_key = $1
         FOR UPDATE`,
        [requireText(policyKey, "policyKey")],
        "Reasoning policy not found."
      );
      const version = await one<{ id: string; lifecycle_status: string; deployed_at: Date | null }>(
        client,
        `SELECT id, lifecycle_status, deployed_at
         FROM t2k_reference.reasoning_policy_versions
         WHERE policy_id = $1 AND policy_version = $2
         FOR UPDATE`,
        [policy.id, requireText(policyVersion, "policyVersion")],
        "Policy version not found."
      );
      await requireFrozenPolicy(client, version.id);
      if (version.lifecycle_status !== "accepted") {
        throw new ReferenceLifecycleConflictError(
          "Only an accepted policy version can be deployed."
        );
      }
      if (version.deployed_at !== null) {
        throw new ReferenceLifecycleConflictError(
          "A previously deployed version cannot be directly redeployed; use the governed rollback path or a newly accepted version."
        );
      }
      await this.requireReactivationEvidence(client, version.id, "Candidate redeployment");
      if (policy.active_version_id) {
        await client.query(
          `UPDATE t2k_reference.reasoning_policy_versions
           SET lifecycle_status = 'accepted'
           WHERE id = $1 AND lifecycle_status = 'deployed'`,
          [policy.active_version_id]
        );
      }
      const updated = await client.query(
        `UPDATE t2k_reference.reasoning_policy_versions
         SET lifecycle_status = 'deployed', deployed_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [version.id]
      );
      await client.query(
        `UPDATE t2k_reference.reasoning_policies
         SET active_version_id = $2, updated_at = NOW()
         WHERE id = $1`,
        [policy.id, version.id]
      );
      await this.appendEvent(client, {
        eventType: "policy_version_deployed",
        objectType: "reasoning_policy_version",
        objectId: version.id,
        actor,
        payload: { previousActiveVersionId: policy.active_version_id },
      });
      return camelizeRow<ReferencePolicyVersionRecord>(updated.rows[0]!);
    });
  }

  async getActivePolicy(decisionType: string) {
    const result = await this.pool.query(
      `SELECT
         row_to_json(policies.*) AS policy,
         row_to_json(versions.*) AS version
       FROM t2k_reference.reasoning_policies AS policies
       INNER JOIN t2k_reference.reasoning_policy_versions AS versions
         ON versions.id = policies.active_version_id AND versions.policy_id = policies.id
       WHERE policies.decision_type = $1 AND policies.lifecycle_status = 'active'
       LIMIT 1`,
      [requireText(decisionType, "decisionType")]
    );
    if (!result.rows[0]) return null;
    return {
      policy: camelizeRow<ReferencePolicyRecord>(result.rows[0].policy),
      version: camelizeRow<ReferencePolicyVersionRecord>(result.rows[0].version),
    } satisfies ReferenceActivePolicyRecord;
  }

  async createDecisionContext(
    input: {
      contextKey: string;
      question: string;
      decisionType: string;
      stateSnapshot: JsonObject;
      objective: JsonObject;
      constraints?: JsonValue[];
      requiredAuthority?: JsonObject;
      learningContract: DecisionLearningContract;
    },
    actorInput: ReferenceLifecycleActor
  ) {
    const actor = requireActor(actorInput);
    const decisionType = requireText(input.decisionType, "decisionType");
    const contextKey = requireText(input.contextKey, "contextKey");
    const question = requireText(input.question, "question");
    const rawState = requireObject(input.stateSnapshot, "stateSnapshot");
    const rawContract = requireLearningContract(input.learningContract);
    // Check original own-property paths before JSON serialization and again on
    // the immutable snapshot used for both persisted evidence and validation.
    assertStateContract(rawState, rawContract.stateSchema);
    const stateSnapshot = immutableJsonObjectSnapshot(rawState, "stateSnapshot");
    const objective = immutableJsonObjectSnapshot(input.objective, "objective");
    const learningContract = requireLearningContract(JSON.parse(json(rawContract)));
    const constraints = JSON.parse(json(input.constraints ?? [])) as JsonValue[];
    const requiredAuthority = immutableJsonObjectSnapshot(input.requiredAuthority ?? {}, "requiredAuthority");
    return this.transaction(async (client) => {
      const active = await one<{
        policy_id: string;
        policy_version_id: string;
        policy_version: string;
        content_hash: string;
        specification: JsonObject;
        learning_mode: DecisionLearningMode;
        reward_spec: RewardDimensionSpec[];
      }>(
        client,
        `SELECT policies.id AS policy_id, versions.id AS policy_version_id,
                versions.policy_version, versions.content_hash, versions.specification,
                versions.learning_mode, versions.reward_spec
         FROM t2k_reference.reasoning_policies AS policies
         INNER JOIN t2k_reference.reasoning_policy_versions AS versions
           ON versions.id = policies.active_version_id AND versions.policy_id = policies.id
         WHERE policies.decision_type = $1
           AND policies.lifecycle_status = 'active'
           AND versions.lifecycle_status = 'deployed'
         FOR SHARE OF policies, versions`,
        [decisionType],
        "No deployed policy exists for this decisionType."
      );
      await requireFrozenPolicy(client, active.policy_version_id);
      if (learningContract.mode !== active.learning_mode) {
        throw new ReferenceLifecycleValidationError(
          "Decision Context learning mode must match the deployed policy version."
        );
      }
      if (
        semanticHash(learningContract.rewardSpec) !==
        semanticHash(active.reward_spec)
      ) {
        throw new ReferenceLifecycleValidationError(
          "Decision Context rewardSpec must match the deployed policy version."
        );
      }
      assertStateContract(stateSnapshot, learningContract.stateSchema);
      assertPolicyActionContract(
        active.specification,
        learningContract.actionSchema
      );
      if (learningContract.mode === "contextual_bandit") {
        const maximumProbability = Number(
          (learningContract.explorationPolicy as JsonObject).maximumProbability ?? 0
        );
        if (maximumProbability > 0.25) {
          throw new ReferenceLifecycleValidationError(
            "Contextual-bandit exploration probability cannot exceed 0.25."
          );
        }
      }
      const id = randomUUID();
      const contextHash = semanticHash({
        contextKey,
        question,
        decisionType,
        stateSnapshot,
        objective,
        constraints,
        requiredAuthority,
        learningContract,
        activePolicy: {
          policyVersionId: active.policy_version_id,
          policyVersion: active.policy_version,
          contentHash: active.content_hash,
          specification: active.specification,
        },
      });
      try {
        const result = await client.query(
          `INSERT INTO t2k_reference.decision_contexts (
             id, context_key, question, decision_type, state_snapshot, objective,
             constraints, required_authority, learning_contract, policy_version_id,
             policy_content_hash, context_hash, created_by_actor_type,
             created_by_actor_id
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
           RETURNING *`,
          [
            id,
            contextKey,
            question,
            decisionType,
            json(stateSnapshot),
            json(objective),
            json(constraints),
            json(requiredAuthority),
            json(learningContract),
            active.policy_version_id,
            active.content_hash,
            contextHash,
            actor.actorType,
            actor.actorId,
          ]
        );
        await this.appendEvent(client, {
          eventType: "decision_context_created",
          objectType: "decision_context",
          objectId: id,
          actor,
          payload: {
            contextKey,
            contextHash,
            policyVersionId: active.policy_version_id,
            policyContentHash: active.content_hash,
          },
        });
        return camelizeRow<ReferenceDecisionContextRecord>(result.rows[0]!);
      } catch (error) {
        postgresError(error, "contextKey or immutable context content already exists.");
      }
    });
  }

  async recommend(
    contextKey: string,
    input: {
      recommendationKey: string;
      behaviorProbability?: number;
      rationale?: string;
      reasoningTrace?: JsonObject;
    },
    actorInput: ReferenceLifecycleActor
  ) {
    const actor = requireActor(actorInput);
    return this.transaction(async (client) => {
      const context = await one<{
        id: string;
        state_snapshot: JsonObject;
        learning_contract: DecisionLearningContract;
        policy_version_id: string;
        policy_content_hash: string;
        specification: JsonObject;
      }>(
        client,
        `SELECT contexts.id, contexts.state_snapshot, contexts.learning_contract,
                contexts.policy_version_id,
                contexts.policy_content_hash, versions.specification
         FROM t2k_reference.decision_contexts AS contexts
         INNER JOIN t2k_reference.reasoning_policy_versions AS versions
           ON versions.id = contexts.policy_version_id
         WHERE contexts.context_key = $1`,
        [requireText(contextKey, "contextKey")],
        "Decision Context not found."
      );
      const frozen = await requireFrozenContext(client, context.id);
      if (frozen.policy.lifecycleStatus === "rolled_back") {
        throw new ReferenceLifecycleConflictError("A rolled-back policy cannot issue new recommendations; create a new context.");
      }
      const proposedAction = evaluateReferencePolicy(
        frozen.policy.specification,
        frozen.context.stateSnapshot
      );
      const allowed = allowedActions(frozen.context.learningContract.actionSchema);
      if (allowed && !allowed.includes(proposedAction)) {
        throw new ReferenceLifecycleConflictError(
          "The frozen policy produced an action outside the frozen learning contract."
        );
      }
      const id = randomUUID();
      const mode = frozen.context.learningContract.mode;
      const behaviorProbability = requireProbability(
        Object.hasOwn(input, "behaviorProbability") ? input.behaviorProbability : undefined,
        mode
      );
      try {
        const result = await client.query(
          `INSERT INTO t2k_reference.recommendations (
             id, decision_context_id, recommendation_key, policy_version_id,
             proposed_action, behavior_probability, rationale, reasoning_trace,
             proposed_by_actor_type, proposed_by_actor_id
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           RETURNING *`,
          [
            id,
            context.id,
            requireText(input.recommendationKey, "recommendationKey"),
            frozen.policy.id,
            proposedAction,
            behaviorProbability,
            input.rationale?.trim() || "Computed by the deployed T2K reference policy.",
            json({
              ...(input.reasoningTrace ?? {}),
              policyContentHash: frozen.policy.contentHash,
              // An old default of 1 is otherwise indistinguishable from an explicit 1.
              ...(requiresProbability(mode) ? { loggedProbabilityFor: id } : {}),
            }),
            actor.actorType,
            actor.actorId,
          ]
        );
        await this.appendEvent(client, {
          eventType: "recommendation_computed",
          objectType: "recommendation",
          objectId: id,
          actor,
          payload: {
            decisionContextId: context.id,
            policyVersionId: frozen.policy.id,
            proposedAction,
            behaviorProbability,
          },
        });
        return camelizeRow<ReferenceRecommendationRecord>(result.rows[0]!);
      } catch (error) {
        postgresError(error, "recommendationKey already exists.");
      }
    });
  }

  async authorizeRecommendation(
    recommendationId: string,
    input: { rationale: string; conditions?: JsonValue[] },
    actorInput: ReferenceLifecycleActor
  ) {
    const actor = requireHuman(actorInput, "Decision authorization");
    if (input.conditions !== undefined && !Array.isArray(input.conditions)) {
      throw new ReferenceLifecycleValidationError("Authorization conditions must be an array.");
    }
    const conditions = JSON.parse(json(input.conditions ?? [])) as JsonValue[];

    return this.transaction(async (client) => {
      const recommendation = await one<{
        id: string;
        proposed_action: string;
        decision_context_id: string;
        policy_version_id: string;
        proposed_by_actor_id: string;
      }>(
        client,
        `SELECT id, proposed_action, proposed_by_actor_id, decision_context_id, policy_version_id
         FROM t2k_reference.recommendations
         WHERE id = $1
         FOR UPDATE`,
        [requireUuid(recommendationId, "recommendationId")],
        "Recommendation not found."
      );
      const frozen = await requireFrozenContext(client, recommendation.decision_context_id);
      if (frozen.policy.lifecycleStatus === "rolled_back") {
        throw new ReferenceLifecycleConflictError("A rolled-back policy cannot authorize new decisions.");
      }
      if (recommendation.policy_version_id !== frozen.policy.id ||
          recommendation.proposed_action !== evaluateReferencePolicy(frozen.policy.specification, frozen.context.stateSnapshot)) {
        throw new ReferenceLifecycleConflictError("Recommendation no longer matches its frozen Decision Context.");
      }
      requireDifferentActor(
        actor.actorId,
        recommendation.proposed_by_actor_id,
        "The recommendation author cannot authorize the same decision."
      );
      const id = randomUUID();
      try {
        const result = await client.query(
          `INSERT INTO t2k_reference.authorized_decisions (
             id, recommendation_id, selected_action, rationale, conditions,
             authorized_by_actor_id
           ) VALUES ($1, $2, $3, $4, $5, $6)
           RETURNING *`,
          [
            id,
            recommendation.id,
            recommendation.proposed_action,
            requireText(input.rationale, "rationale"),
            json(conditions),
            actor.actorId,
          ]
        );
        await this.appendEvent(client, {
          eventType: "decision_authorized",
          objectType: "authorized_decision",
          objectId: id,
          actor,
          payload: {
            recommendationId: recommendation.id,
            selectedAction: recommendation.proposed_action,
            authorizationHash: authorizationBinding(camelizeRow<ReferenceAuthorizationRecord>(result.rows[0]!)),
          },
        });
        return camelizeRow<ReferenceAuthorizationRecord>(result.rows[0]!);
      } catch (error) {
        postgresError(error, "This recommendation is already authorized.");
      }
    });
  }

  async openEpisode(
    input: {
      episodeKey: string;
      contextKey: string;
      authorizedDecisionId: string;
      policyVersionId?: string;
      externalEffect?: boolean;
    },
    actorInput: ReferenceLifecycleActor
  ) {
    const actor = requireActor(actorInput);
    return this.transaction(async (client) => {
      const binding = await one<{
        context_id: string;
        policy_version_id: string;
        state_snapshot: JsonObject;
        learning_contract: DecisionLearningContract;
        learning_mode: DecisionLearningMode;
        authorization_id: string;
        authorization_conditions: JsonValue[];
      }>(
        client,
        `SELECT contexts.id AS context_id, contexts.policy_version_id,
                contexts.state_snapshot, contexts.learning_contract,
                versions.learning_mode, authorizations.id AS authorization_id,
                authorizations.conditions AS authorization_conditions
         FROM t2k_reference.decision_contexts AS contexts
         INNER JOIN t2k_reference.reasoning_policy_versions AS versions
           ON versions.id = contexts.policy_version_id
         INNER JOIN t2k_reference.recommendations AS recommendations
           ON recommendations.decision_context_id = contexts.id
         INNER JOIN t2k_reference.authorized_decisions AS authorizations
           ON authorizations.recommendation_id = recommendations.id
         WHERE contexts.context_key = $1 AND authorizations.id = $2`,
        [
          requireText(input.contextKey, "contextKey"),
          requireUuid(input.authorizedDecisionId, "authorizedDecisionId"),
        ],
        "The Decision Context and authorization binding was not found."
      );
      await requireAuthorizationBinding(client, binding.authorization_id);
      const frozen = await requireFrozenContext(client, binding.context_id);
      if (frozen.policy.lifecycleStatus === "rolled_back") {
        throw new ReferenceLifecycleConflictError("A rolled-back policy cannot open new episodes.");
      }
      if (input.externalEffect === false && (!Array.isArray(binding.authorization_conditions) || !binding.authorization_conditions.some(
        condition => condition && typeof condition === "object" && !Array.isArray(condition) &&
          condition.executionEffect === "internal"
      ))) {
        throw new ReferenceLifecycleValidationError("An internal-only episode requires an explicit human authorization condition { executionEffect: 'internal' }.");
      }
      if (input.externalEffect !== undefined && typeof input.externalEffect !== "boolean") {
        throw new ReferenceLifecycleValidationError("externalEffect must be a boolean.");
      }
      if (
        input.policyVersionId !== undefined &&
        requireUuid(input.policyVersionId, "policyVersionId") !== frozen.policy.id
      ) {
        throw new ReferenceLifecycleConflictError(
          "policyVersionId does not match the immutable Decision Context binding."
        );
      }
      const id = randomUUID();
      try {
        const result = await client.query(
          `INSERT INTO t2k_reference.decision_episodes (
             id, episode_key, decision_context_id, authorized_decision_id,
             policy_version_id, learning_mode, state_snapshot, learning_contract,
             external_effect, opened_by_actor_type, opened_by_actor_id
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           RETURNING *`,
          [
            id,
            requireText(input.episodeKey, "episodeKey"),
            binding.context_id,
            binding.authorization_id,
            frozen.policy.id,
            frozen.policy.learningMode,
            json(frozen.context.stateSnapshot),
            json(frozen.context.learningContract),
            input.externalEffect ?? true,
            actor.actorType,
            actor.actorId,
          ]
        );
        await this.appendEvent(client, {
          eventType: "decision_episode_opened",
          objectType: "decision_episode",
          objectId: id,
          actor,
          payload: {
            contextId: binding.context_id,
            policyVersionId: frozen.policy.id,
            authorizationId: binding.authorization_id,
            externalEffect: input.externalEffect ?? true,
          },
        });
        return camelizeRow<ReferenceEpisodeRecord>(result.rows[0]!);
      } catch (error) {
        postgresError(error, "episodeKey or authorization binding already exists.");
      }
    });
  }

  async recordExecutionReceipt(
    episodeId: string,
    input: {
      receiptKey: string;
      idempotencyKey: string;
      connectorRef: string;
      externalTransactionId?: string | null;
      outcome: "succeeded" | "failed" | "unknown";
      requestHash: string;
      responseHash: string;
      response?: JsonObject;
      error?: JsonObject;
      rollbackContract?: JsonObject;
      reconciliationStatus: "pending" | "reconciled" | "mismatch";
      receivedAt?: string;
    },
    actorInput: ReferenceLifecycleActor
  ) {
    const actor = requireActor(actorInput);
    const episodeKey = requireUuid(episodeId, "episodeId");
    const receiptKey = requireText(input.receiptKey, "receiptKey");
    const idempotencyKey = requireText(input.idempotencyKey, "idempotencyKey");
    const connectorRef = requireText(input.connectorRef, "connectorRef");
    const externalTransactionId =
      input.externalTransactionId === undefined ||
      input.externalTransactionId === null
        ? null
        : requireText(input.externalTransactionId, "externalTransactionId");
    if (!(["succeeded", "failed", "unknown"] as const).includes(input.outcome)) {
      throw new ReferenceLifecycleValidationError(
        "outcome must be succeeded, failed, or unknown."
      );
    }
    if (
      !(["pending", "reconciled", "mismatch"] as const).includes(
        input.reconciliationStatus
      )
    ) {
      throw new ReferenceLifecycleValidationError(
        "reconciliationStatus must be pending, reconciled, or mismatch."
      );
    }
    const requestHash = requireText(input.requestHash, "requestHash");
    const responseHash = requireText(input.responseHash, "responseHash");
    const response = immutableJsonObjectSnapshot(input.response ?? {}, "response");
    const receiptError = immutableJsonObjectSnapshot(input.error ?? {}, "error");
    const rollbackContract = immutableJsonObjectSnapshot(
      input.rollbackContract ?? {},
      "rollbackContract"
    );
    const receivedAt = input.receivedAt !== undefined
      ? requireTimestamp(input.receivedAt, "receivedAt")
      : null;
    return this.transaction(async (client) => {
      const episode = await one<{
        id: string;
        lifecycle_status: string;
        external_effect: boolean;
        selected_action: string;
        authorized_decision_id: string;
      }>(
        client,
        `SELECT episodes.id, episodes.lifecycle_status, episodes.external_effect, episodes.authorized_decision_id,
                authorizations.selected_action
         FROM t2k_reference.decision_episodes AS episodes
         INNER JOIN t2k_reference.authorized_decisions AS authorizations
           ON authorizations.id = episodes.authorized_decision_id
         WHERE episodes.id = $1
         FOR UPDATE OF episodes`,
        [episodeKey],
        "Decision Episode not found."
      );
      await requireAuthorizationBinding(client, episode.authorized_decision_id);
      const existingResult = await client.query<{
        id: string;
        decision_episode_id: string;
        receipt_key: string;
        idempotency_key: string;
        connector_ref: string;
        external_transaction_id: string | null;
        action: string;
        outcome: string;
        request_hash: string;
        response_hash: string;
        response: JsonObject;
        error: JsonObject;
        rollback_contract: JsonObject;
        reconciliation_status: string;
        recorded_by_actor_type: ReferenceActorType;
        recorded_by_actor_id: string;
        received_at: Date | string;
      }>(
        `SELECT *
         FROM t2k_reference.execution_receipts
         WHERE receipt_key = $1 OR idempotency_key = $2
         ORDER BY id
         FOR UPDATE`,
        [receiptKey, idempotencyKey]
      );
      if (existingResult.rows.length > 1) {
        throw new ReferenceLifecycleConflictError(
          "receiptKey and idempotencyKey are already bound to different execution receipts."
        );
      }
      const existing = existingResult.rows[0];
      if (existing) {
        const existingReceivedAt =
          databaseTimestampIso(existing.received_at);
        const expectedBody = {
          decisionEpisodeId: episode.id,
          receiptKey,
          idempotencyKey,
          connectorRef,
          externalTransactionId,
          action: episode.selected_action,
          outcome: input.outcome,
          requestHash,
          responseHash,
          response,
          error: receiptError,
          rollbackContract,
          reconciliationStatus: input.reconciliationStatus,
          recordedByActorType: actor.actorType,
          recordedByActorId: actor.actorId,
          ...(receivedAt === null ? {} : { receivedAt }),
        };
        const existingBody = {
          decisionEpisodeId: existing.decision_episode_id,
          receiptKey: existing.receipt_key,
          idempotencyKey: existing.idempotency_key,
          connectorRef: existing.connector_ref,
          externalTransactionId: existing.external_transaction_id,
          action: existing.action,
          outcome: existing.outcome,
          requestHash: existing.request_hash,
          responseHash: existing.response_hash,
          response: existing.response,
          error: existing.error,
          rollbackContract: existing.rollback_contract,
          reconciliationStatus: existing.reconciliation_status,
          recordedByActorType: existing.recorded_by_actor_type,
          recordedByActorId: existing.recorded_by_actor_id,
          ...(receivedAt === null ? {} : { receivedAt: existingReceivedAt }),
        };
        if (semanticHash(existingBody) !== semanticHash(expectedBody)) {
          throw new ReferenceLifecycleConflictError(
            "receiptKey or idempotencyKey is already bound to a different execution receipt."
          );
        }
        return camelizeRow<ReferenceExecutionReceiptRecord>(existing);
      }
      if (episode.lifecycle_status !== "open") {
        throw new ReferenceLifecycleConflictError(
          "Execution receipts can only be recorded for an open episode."
        );
      }
      if (
        Object.keys(rollbackContract).length === 0
      ) {
        throw new ReferenceLifecycleValidationError(
          "External-effect execution requires a rollbackContract."
        );
      }
      const id = randomUUID();
      try {
        const result = await client.query(
          `INSERT INTO t2k_reference.execution_receipts (
             id, decision_episode_id, receipt_key, idempotency_key, connector_ref,
             external_transaction_id, action, outcome, request_hash, response_hash,
             response, error, rollback_contract, reconciliation_status,
             recorded_by_actor_type, recorded_by_actor_id, received_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
                     $14, $15, $16, $17)
           RETURNING *`,
          [
            id,
            episode.id,
            receiptKey,
            idempotencyKey,
            connectorRef,
            externalTransactionId,
            episode.selected_action,
            input.outcome,
            requestHash,
            responseHash,
            json(response),
            json(receiptError),
            json(rollbackContract),
            input.reconciliationStatus,
            actor.actorType,
            actor.actorId,
            receivedAt ?? new Date().toISOString(),
          ]
        );
        await this.appendEvent(client, {
          eventType: "execution_receipt_recorded",
          objectType: "execution_receipt",
          objectId: id,
          actor,
          payload: {
            episodeId: episode.id,
            outcome: input.outcome,
            reconciliationStatus: input.reconciliationStatus,
          },
        });
        return camelizeRow<ReferenceExecutionReceiptRecord>(result.rows[0]!);
      } catch (error) {
        postgresError(error, "receiptKey or idempotencyKey already exists.");
      }
    });
  }

  /**
   * Record independent human resolution of an unresolved original receipt.
   * Original receipt, hashes and delivery idempotency remain immutable.
   */
  async settleExecutionReceipt(
    receiptId: string,
    input: { outcome: "succeeded" | "failed"; evidence: JsonObject; rationale: string },
    actorInput: ReferenceLifecycleActor
  ) {
    const actor = requireHuman(actorInput, "Execution receipt settlement");
    const id = requireUuid(receiptId, "receiptId");
    const evidence = immutableJsonObjectSnapshot(input.evidence, "settlement evidence");
    const rationale = requireText(input.rationale, "rationale");
    const outcome = input.outcome;
    if (!["succeeded", "failed"].includes(outcome) || Object.keys(evidence).length === 0) {
      throw new ReferenceLifecycleValidationError("Settlement requires a terminal outcome and nonempty independent evidence.");
    }
    return this.transaction(async client => {
      const receipt = await one<{
        decision_episode_id: string; outcome: string; reconciliation_status: string;
        recorded_by_actor_id: string; lifecycle_status: string;
      }>(client, `SELECT receipts.*, episodes.lifecycle_status
        FROM t2k_reference.execution_receipts receipts
        JOIN t2k_reference.decision_episodes episodes ON episodes.id = receipts.decision_episode_id
        WHERE receipts.id = $1 FOR UPDATE OF episodes`, [id], "Execution receipt not found.");
      requireDifferentActor(actor.actorId, receipt.recorded_by_actor_id,
        "The original receipt recorder cannot settle the same receipt.");
      const prior = await client.query("SELECT * FROM t2k_reference.execution_receipt_settlements WHERE receipt_id = $1", [id]);
      if (prior.rows[0]) {
        const row = prior.rows[0];
        if (row.outcome !== outcome || row.settled_by_actor_id !== actor.actorId ||
          row.rationale !== rationale || semanticHash(row.evidence) !== semanticHash(evidence)) {
          throw new ReferenceLifecycleConflictError("The execution receipt already has a different immutable settlement.");
        }
        return camelizeRow<ReferenceExecutionReceiptSettlementRecord>(row);
      }
      if (receipt.lifecycle_status !== "open" ||
        (receipt.outcome !== "unknown" && receipt.reconciliation_status === "reconciled")) {
        throw new ReferenceLifecycleConflictError("Only an unresolved receipt in an open episode can be settled.");
      }
      const result = await client.query(`INSERT INTO t2k_reference.execution_receipt_settlements
        (receipt_id, outcome, evidence, rationale, settled_by_actor_id)
        VALUES ($1,$2,$3,$4,$5) RETURNING *`, [id,outcome,json(evidence),rationale,actor.actorId]);
      await this.appendEvent(client, { eventType:"execution_receipt_settled", objectType:"execution_receipt",
        objectId:id, actor, payload:{ outcome, evidence, rationale } });
      return camelizeRow<ReferenceExecutionReceiptSettlementRecord>(result.rows[0]!);
    });
  }

  async getExecutionReceiptSettlement(receiptId: string): Promise<ReferenceExecutionReceiptSettlementRecord | null> {
    const result = await this.pool.query(
      "SELECT * FROM t2k_reference.execution_receipt_settlements WHERE receipt_id = $1",
      [requireUuid(receiptId, "receiptId")]
    );
    return result.rows[0] ? camelizeRow<ReferenceExecutionReceiptSettlementRecord>(result.rows[0]) : null;
  }

  async recordObservation(
    episodeId: string,
    input: {
      measureRef: string;
      observedValue: JsonValue;
      baselineValue?: JsonValue | null;
      unit?: string | null;
      observationWindow: string;
      sourceRefs?: string[];
      provenance?: JsonObject;
      attributionConfidence?: number | null;
      observedAt: string;
    },
    actorInput: ReferenceLifecycleActor
  ) {
    const actor = requireActor(actorInput);
    const episodeKey = requireUuid(episodeId, "episodeId");
    const measureRef = requireText(input.measureRef, "measureRef");
    const observationWindow = requireText(
      input.observationWindow,
      "observationWindow"
    );
    const observedValue = JSON.parse(json(input.observedValue)) as JsonValue;
    const baselineValue =
      input.baselineValue === undefined || input.baselineValue === null
        ? null
        : (JSON.parse(json(input.baselineValue)) as JsonValue);
    const sourceRefs = normalizeOptionalUniqueIds(input.sourceRefs, "sourceRefs");
    const provenance = immutableJsonObjectSnapshot(
      input.provenance ?? {},
      "provenance"
    );
    const confidence = input.attributionConfidence ?? null;
    if (
      confidence !== null &&
      (!Number.isFinite(confidence) || confidence < 0 || confidence > 1)
    ) {
      throw new ReferenceLifecycleValidationError(
        "attributionConfidence must be between 0 and 1."
      );
    }
    const observedAt = requireTimestamp(input.observedAt, "observedAt");
    return this.transaction(async (client) => {
      const episode = await one<{
        id: string;
        lifecycle_status: string;
        learning_contract: DecisionLearningContract;
      }>(
        client,
        `SELECT id, lifecycle_status, learning_contract
         FROM t2k_reference.decision_episodes
         WHERE id = $1
         FOR UPDATE`,
        [episodeKey],
        "Decision Episode not found."
      );
      await requireEpisodeRecordBindings(client,[episode.id]);
      const dimension = episode.learning_contract.rewardSpec.find(
        (item) =>
          item.measureRef === measureRef &&
          item.observationWindow === observationWindow
      );
      if (!dimension) {
        throw new ReferenceLifecycleValidationError(
          "The measure and window are not declared by the frozen reward contract."
        );
      }
      if (sourceRefs.length === 0 && Object.keys(provenance).length === 0) {
        throw new ReferenceLifecycleValidationError(
          "Observation requires sourceRefs or structured provenance."
        );
      }
      const unit = dimension.unit?.trim() ?? null;
      if (input.unit != null && requireText(input.unit, "unit") !== unit) {
        throw new ReferenceLifecycleValidationError(
          "Observation unit must match the frozen reward contract."
        );
      }
      const existingResult = await client.query<{
        id: string;
        decision_episode_id: string;
        measure_ref: string;
        observed_value: JsonValue;
        baseline_value: JsonValue | null;
        unit: string | null;
        observation_window: string;
        source_refs: string[];
        provenance: JsonObject;
        attribution_confidence: number | null;
        recorded_by_actor_type: ReferenceActorType;
        recorded_by_actor_id: string;
        observed_at: Date | string;
        created_at: Date | string;
      }>(
        `SELECT *
         FROM t2k_reference.episode_observations
         WHERE decision_episode_id = $1
           AND measure_ref = $2
           AND observation_window = $3
           AND observed_at = $4
         ORDER BY id
         FOR UPDATE`,
        [episode.id, measureRef, observationWindow, observedAt]
      );
      const expectedBody = {
        decisionEpisodeId: episode.id,
        measureRef,
        observedValue,
        baselineValue,
        unit,
        observationWindow,
        sourceRefs,
        provenance,
        attributionConfidence: confidence,
        recordedByActorType: actor.actorType,
        recordedByActorId: actor.actorId,
        observedAt,
      };
      for (const existing of existingResult.rows) {
        const existingBody = {
          decisionEpisodeId: existing.decision_episode_id,
          measureRef: existing.measure_ref,
          observedValue: existing.observed_value,
          baselineValue: existing.baseline_value,
          unit: existing.unit,
          observationWindow: existing.observation_window,
          sourceRefs: existing.source_refs,
          provenance: existing.provenance,
          attributionConfidence: existing.attribution_confidence,
          recordedByActorType: existing.recorded_by_actor_type,
          recordedByActorId: existing.recorded_by_actor_id,
          observedAt:
            databaseTimestampIso(existing.observed_at),
        };
        if (semanticHash(existingBody) === semanticHash(expectedBody)) {
          await requireEpisodeRecordBindings(client,[episode.id]);
          return camelizeRow<ReferenceObservationRecord>(existing);
        }
      }
      if (episode.lifecycle_status !== "open") {
        throw new ReferenceLifecycleConflictError(
          "Observations can only be recorded for an open episode."
        );
      }
      const id = randomUUID();
      const result = await client.query(
        `INSERT INTO t2k_reference.episode_observations (
           id, decision_episode_id, measure_ref, observed_value, baseline_value,
           unit, observation_window, source_refs, provenance,
           attribution_confidence, recorded_by_actor_type, recorded_by_actor_id,
           observed_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         RETURNING *`,
        [
          id,
          episode.id,
          measureRef,
          json(observedValue),
          baselineValue === null ? null : json(baselineValue),
          unit,
          observationWindow,
          json(sourceRefs),
          json(provenance),
          confidence,
          actor.actorType,
          actor.actorId,
          observedAt,
        ]
      );
      await this.appendEvent(client, {
        eventType: "episode_observation_recorded",
        objectType: "episode_observation",
        objectId: id,
        actor,
        payload: { episodeId: episode.id, measureRef, observationWindow,
          observationHash: observationBinding(camelizeRow<ReferenceObservationRecord>(result.rows[0]!)) },
      });
      return camelizeRow<ReferenceObservationRecord>(result.rows[0]!);
    });
  }

  async assessReward(
    episodeId: string,
    input: { assessmentKey: string; attribution?: JsonObject },
    actorInput: ReferenceLifecycleActor
  ) {
    const actor = requireActor(actorInput);
    return this.transaction(async (client) => {
      const episode = await one<{
        id: string;
        lifecycle_status: string;
        learning_contract: DecisionLearningContract;
      }>(
        client,
        `SELECT id, lifecycle_status, learning_contract
         FROM t2k_reference.decision_episodes
         WHERE id = $1
         FOR UPDATE`,
        [requireUuid(episodeId, "episodeId")],
        "Decision Episode not found."
      );
      if (episode.lifecycle_status !== "open") {
        throw new ReferenceLifecycleConflictError(
          "Reward can only be assessed for an open episode."
        );
      }
      await requireEpisodeRecordBindings(client, [episode.id]);
      const observationResult = await client.query(
        `SELECT * FROM t2k_reference.episode_observations
         WHERE decision_episode_id = $1
         ORDER BY observed_at ASC, id ASC`,
        [episode.id]
      );
      const observations = observationResult.rows.map((row) =>
        camelizeRow<ReferenceObservationRecord>(row)
      );
      const boundObservationSetHash = observationSetHash(
        observations.map((observation) => observation.id)
      );
      const reward = evaluateReferenceReward({
        rewardSpec: episode.learning_contract.rewardSpec,
        observations,
      });
      const id = randomUUID();
      const rewardSpecHash = semanticHash(episode.learning_contract.rewardSpec);
      try {
        const result = await client.query(
          `INSERT INTO t2k_reference.reward_assessments (
             id, decision_episode_id, assessment_key, reward_spec_hash,
             observation_set_hash, dimensions, scalar_reward, evaluation_reward,
             attribution, lifecycle_status, assessed_by_actor_type,
             assessed_by_actor_id
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           RETURNING *`,
          [
            id,
            episode.id,
            requireText(input.assessmentKey, "assessmentKey"),
            rewardSpecHash,
            boundObservationSetHash,
            json(reward.dimensions),
            reward.scalarReward,
            reward.evaluationReward,
            json(input.attribution ?? {}),
            reward.lifecycleStatus,
            actor.actorType,
            actor.actorId,
          ]
        );
        await this.appendEvent(client, {
          eventType: "reward_assessment_computed",
          objectType: "reward_assessment",
          objectId: id,
          actor,
          payload: {
            episodeId: episode.id,
            lifecycleStatus: reward.lifecycleStatus,
            scalarReward: reward.scalarReward,
            evaluationReward: reward.evaluationReward,
            rewardSpecHash,
            observationSetHash: boundObservationSetHash,
            observationCount: observations.length,
          },
        });
        return camelizeRow<ReferenceRewardAssessmentRecord>(result.rows[0]!);
      } catch (error) {
        postgresError(error, "assessmentKey already exists for this episode.");
      }
    });
  }

  async closeEpisode(
    episodeId: string,
    rationale: string,
    actorInput: ReferenceLifecycleActor
  ) {
    const actor = requireHuman(actorInput, "Episode closure");
    return this.transaction(async (client) => {
      const episode = await one<{
        id: string;
        lifecycle_status: string;
        external_effect: boolean;
        learning_contract: DecisionLearningContract;
      }>(
        client,
        `SELECT id, lifecycle_status, external_effect, learning_contract
         FROM t2k_reference.decision_episodes
         WHERE id = $1
         FOR UPDATE`,
        [requireUuid(episodeId, "episodeId")],
        "Decision Episode not found."
      );
      if (episode.lifecycle_status !== "open") {
        throw new ReferenceLifecycleConflictError(
          "Only an open episode can be closed."
        );
      }
      {
        const receipts = await client.query<{
          outcome: string;
          reconciliation_status: string;
        }>(
          `SELECT COALESCE(settlements.outcome, receipts.outcome) AS outcome,
                  CASE WHEN settlements.receipt_id IS NOT NULL THEN 'reconciled'
                       ELSE receipts.reconciliation_status END AS reconciliation_status
           FROM t2k_reference.execution_receipts receipts
           LEFT JOIN t2k_reference.execution_receipt_settlements settlements ON settlements.receipt_id = receipts.id
           WHERE receipts.decision_episode_id = $1`,
          [episode.id]
        );
        if (
          episode.external_effect && !receipts.rows.some(
            (receipt) =>
              receipt.outcome === "succeeded" &&
              receipt.reconciliation_status === "reconciled"
          )
        ) {
          throw new ReferenceLifecycleConflictError(
            "External-effect episodes require a succeeded, reconciled receipt."
          );
        }
        if (
          receipts.rows.some(
            (receipt) =>
              receipt.outcome === "unknown" ||
              receipt.reconciliation_status === "pending" ||
              receipt.reconciliation_status === "mismatch"
          )
        ) {
          throw new ReferenceLifecycleConflictError(
            "Every connector receipt must be resolved before episode closure."
          );
        }
      }
      const assessment = await one<{
        lifecycle_status: string;
        scalar_reward: number | null;
        evaluation_reward: number | null;
        reward_spec_hash: string;
        observation_set_hash: string | null;
        assessed_by_actor_id: string;
      }>(
        client,
        `SELECT lifecycle_status, scalar_reward, evaluation_reward,
                reward_spec_hash, observation_set_hash, assessed_by_actor_id
         FROM t2k_reference.reward_assessments
         WHERE decision_episode_id = $1
         ORDER BY assessed_at DESC, id DESC
         LIMIT 1`,
        [episode.id],
        "Episode closure requires a reward assessment."
      );
      const currentObservations = await client.query<RewardObservationBinding>(
        `SELECT id, measure_ref, observation_window, unit
         FROM t2k_reference.episode_observations
         WHERE decision_episode_id = $1
         ORDER BY id`,
        [episode.id]
      );
      if (!compatibleObservationSet(
        episode.learning_contract.rewardSpec,
        currentObservations.rows,
        assessment
      )) {
        throw new ReferenceLifecycleConflictError(
          "Episode closure requires a reward assessment of the current observation set matching the frozen reward contract and units."
        );
      }
      if (
        !["complete", "guardrail_violation"].includes(
          assessment.lifecycle_status
        ) ||
        assessment.evaluation_reward === null
      ) {
        throw new ReferenceLifecycleConflictError(
          "Episode closure requires complete reward evidence or a terminal guardrail violation."
        );
      }
      const records = await requireEpisodeRecordBindings(client,[episode.id]);
      const recomputed = evaluateReferenceReward({rewardSpec:episode.learning_contract.rewardSpec,observations:records.get(episode.id) ?? []});
      if (recomputed.lifecycleStatus !== assessment.lifecycle_status || recomputed.scalarReward !== assessment.scalar_reward ||
          recomputed.evaluationReward !== assessment.evaluation_reward) {
        throw new ReferenceLifecycleConflictError("Episode observation values no longer reproduce the recorded reward assessment.");
      }
      requireDifferentActor(
        actor.actorId,
        assessment.assessed_by_actor_id,
        "The reward assessor cannot close the same episode."
      );
      const result = await client.query(
        `UPDATE t2k_reference.decision_episodes
         SET lifecycle_status = 'closed', closed_by_actor_id = $2,
             closed_at = NOW(), closure_rationale = $3
         WHERE id = $1
         RETURNING *`,
        [episode.id, actor.actorId, requireText(rationale, "rationale")]
      );
      await this.appendEvent(client, {
        eventType: "decision_episode_closed",
        objectType: "decision_episode",
        objectId: episode.id,
        actor,
        payload: {
          scalarReward: assessment.scalar_reward,
          evaluationReward: assessment.evaluation_reward,
          rewardStatus: assessment.lifecycle_status,
          observationSetHash: assessment.observation_set_hash,
          rationale,
        },
      });
      return camelizeRow<ReferenceEpisodeRecord>(result.rows[0]!);
    });
  }

  async createCandidate(
    input: {
      candidateKey: string;
      policyKey: string;
      sourcePolicyVersionId: string;
      proposedPolicyVersion: string;
      proposedSpecification: JsonObject;
      proposedRewardSpec?: RewardDimensionSpec[];
      trainingEpisodeIds: string[];
      rationale: string;
    },
    actorInput: ReferenceLifecycleActor
  ) {
    const actor = requireActor(actorInput);
    const trainingEpisodeIds = requireEpisodeIds(
      input.trainingEpisodeIds,
      "trainingEpisodeIds"
    );
    const proposedVersion = requireText(
      input.proposedPolicyVersion,
      "proposedPolicyVersion"
    );
    if (!SEMVER_PATTERN.test(proposedVersion)) {
      throw new ReferenceLifecycleValidationError(
        "proposedPolicyVersion must be a semantic version."
      );
    }
    const proposedSpecification = requireObject(
      input.proposedSpecification,
      "proposedSpecification"
    );
    parseReferencePolicySpecification(proposedSpecification);
    return this.transaction(async (client) => {
      const source = await one<ReplayContract & {
        source_id: string;
        source_policy_version: string;
        specification: JsonObject;
      }>(
        client,
        `SELECT policies.id AS policy_id, versions.id AS source_id,
                versions.policy_version AS source_policy_version,
                versions.specification, versions.reward_spec, versions.learning_mode
         FROM t2k_reference.reasoning_policies AS policies
         INNER JOIN t2k_reference.reasoning_policy_versions AS versions
           ON versions.policy_id = policies.id
         WHERE policies.policy_key = $1 AND versions.id = $2`,
        [
          requireText(input.policyKey, "policyKey"),
          requireUuid(input.sourcePolicyVersionId, "sourcePolicyVersionId"),
        ],
        "Source policy version not found."
      );
      assertCandidateEvaluationNotWeaker(
        proposedSpecification,
        source.specification
      );
      if (
        compareSemanticVersions(proposedVersion, source.source_policy_version) <= 0
      ) {
        throw new ReferenceLifecycleValidationError(
          "A candidate policy version must be greater than its source version."
        );
      }
      await replayEvidence(client, source, trainingEpisodeIds, "training");
      const proposedRewardSpec = input.proposedRewardSpec ?? source.reward_spec;
      evaluateReferenceReward({ rewardSpec: proposedRewardSpec, observations: [] });
      if (semanticHash(proposedRewardSpec) !== semanticHash(source.reward_spec)) {
        throw new ReferenceLifecycleValidationError(
          "Reference replay cannot promote a changed rewardSpec from historical rewards."
        );
      }
      const id = randomUUID();
      try {
        const result = await client.query(
          `INSERT INTO t2k_reference.learning_candidates (
             id, candidate_key, policy_id, source_policy_version_id,
             proposed_policy_version, proposed_specification, proposed_reward_spec,
             training_episode_ids, rationale, proposed_by_actor_type,
             proposed_by_actor_id
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::uuid[], $9, $10, $11)
           RETURNING *`,
          [
            id,
            requireText(input.candidateKey, "candidateKey"),
            source.policy_id,
            source.source_id,
            proposedVersion,
            json(proposedSpecification),
            json(proposedRewardSpec),
            trainingEpisodeIds,
            requireText(input.rationale, "rationale"),
            actor.actorType,
            actor.actorId,
          ]
        );
        await this.appendEvent(client, {
          eventType: "learning_candidate_proposed",
          objectType: "learning_candidate",
          objectId: id,
          actor,
          payload: {
            sourcePolicyVersionId: source.source_id,
            proposedPolicyVersion: proposedVersion,
            trainingEpisodeIds,
          },
        });
        return camelizeRow<ReferenceLearningCandidateRecord>(result.rows[0]!);
      } catch (error) {
        postgresError(error, "candidateKey or proposed policy version already exists.");
      }
    });
  }

  async evaluateCandidate(
    candidateId: string,
    input: {
      evaluationKey: string;
      holdoutEpisodeIds: string[];
      evidenceRefs?: string[];
      notes?: string;
    },
    actorInput: ReferenceLifecycleActor
  ) {
    const actor = requireHuman(actorInput, "Policy evaluation");
    const holdoutEpisodeIds = requireEpisodeIds(
      input.holdoutEpisodeIds,
      "holdoutEpisodeIds"
    );
    return this.transaction(async (client) => {
      const candidate = await one<CandidateReplayContract & {
        proposed_by_actor_id: string;
      }>(
        client,
        `SELECT candidates.*, versions.learning_mode, versions.reward_spec,
                versions.specification AS baseline_specification
         FROM t2k_reference.learning_candidates AS candidates
         INNER JOIN t2k_reference.reasoning_policy_versions AS versions
           ON versions.id = candidates.source_policy_version_id
         WHERE candidates.id = $1 AND candidates.lifecycle_status = 'proposed'
         FOR UPDATE OF candidates`,
        [requireUuid(candidateId, "candidateId")],
        "Proposed learning candidate not found."
      );
      requireDifferentActor(
        actor.actorId,
        candidate.proposed_by_actor_id,
        "The candidate proposer cannot evaluate the same candidate."
      );
      const trainingIds = new Set(candidate.training_episode_ids);
      if (holdoutEpisodeIds.some((id) => trainingIds.has(id))) {
        throw new ReferenceLifecycleValidationError(
          "Training and holdout episodes must be disjoint."
        );
      }
      const training = await replayEvidence(
        client, candidate, candidate.training_episode_ids, "training"
      );
      const orderedEvidence = await replayEvidence(
        client, candidate, holdoutEpisodeIds, "holdout"
      );
      const replay = evaluateReferenceReplay({
        candidateSpecification: candidate.proposed_specification,
        baselineSpecification: candidate.baseline_specification,
        episodes: orderedEvidence.map((row) => ({
          episodeId: row.id,
          state: row.state_snapshot,
          loggedAction: row.logged_action,
          scalarReward: row.evaluation_reward,
          learningMode: row.learning_mode,
          behaviorProbability: row.behavior_probability,
          guardrailViolation: row.lifecycle_status === "guardrail_violation",
        })),
      });
      const evidenceHash = replayBinding(candidate, training, orderedEvidence, replay);
      const id = randomUUID();
      try {
        const result = await client.query(
          `INSERT INTO t2k_reference.policy_evaluations (
             id, learning_candidate_id, evaluation_key,
             baseline_policy_version_id, holdout_episode_ids, lifecycle_status,
             metrics, evidence_refs, evaluated_by_actor_id, notes
           ) VALUES ($1, $2, $3, $4, $5::uuid[], $6, $7, $8, $9, $10)
           RETURNING *`,
          [
            id,
            candidate.id,
            requireText(input.evaluationKey, "evaluationKey"),
            candidate.source_policy_version_id,
            holdoutEpisodeIds,
            replay.status,
            json({ ...replay, evidenceHash }),
            json(input.evidenceRefs ?? []),
            actor.actorId,
            input.notes?.trim() ?? "",
          ]
        );
        await this.appendEvent(client, {
          eventType: "policy_replay_computed",
          objectType: "policy_evaluation",
          objectId: id,
          actor,
          payload: {
            candidateId: candidate.id,
            status: replay.status,
            evidenceHash,
            sampleSize: replay.sampleSize,
            estimatedImprovement: replay.estimatedImprovement,
            improvementConfidenceLower: replay.improvementConfidenceLower,
          },
        });
        return camelizeRow<ReferencePolicyEvaluationRecord>(result.rows[0]!);
      } catch (error) {
        postgresError(error, "evaluationKey already exists.");
      }
    });
  }

  async promoteCandidate(
    candidateId: string,
    input: { reviewRationale: string; deploy?: boolean },
    actorInput: ReferenceLifecycleActor
  ) {
    const actor = requireHuman(actorInput, "Candidate promotion");
    return this.transaction(async (client) => {
      const candidate = await one<{
        id: string;
        policy_id: string;
        source_policy_version_id: string;
        proposed_policy_version: string;
        proposed_specification: JsonObject;
        proposed_reward_spec: RewardDimensionSpec[];
        rationale: string;
        lifecycle_status: string;
        proposed_by_actor_id: string;
        learning_mode: DecisionLearningMode;
        parent_content_hash: string;
        policy_key: string;
      }>(
        client,
        `SELECT candidates.*, versions.learning_mode,
                versions.content_hash AS parent_content_hash,
                policies.policy_key
         FROM t2k_reference.learning_candidates AS candidates
         INNER JOIN t2k_reference.reasoning_policy_versions AS versions
           ON versions.id = candidates.source_policy_version_id
         INNER JOIN t2k_reference.reasoning_policies AS policies
           ON policies.id = candidates.policy_id
         WHERE candidates.id = $1
         FOR UPDATE OF candidates`,
        [requireUuid(candidateId, "candidateId")],
        "Learning candidate not found."
      );
      if (candidate.lifecycle_status !== "proposed") {
        throw new ReferenceLifecycleConflictError(
          "Only a proposed candidate can be promoted."
        );
      }
      requireDifferentActor(
        actor.actorId,
        candidate.proposed_by_actor_id,
        "The candidate proposer cannot promote the same candidate."
      );
      const { evaluations } = await this.requireBoundCandidateEvidence(
        client,
        candidate.id,
        "Candidate promotion"
      );
      for (const evaluation of evaluations) {
        requireDifferentActor(
          actor.actorId,
          evaluation.evaluated_by_actor_id,
          "The policy evaluator cannot promote the same candidate."
        );
      }
      const policy = await one<{ active_version_id: string | null }>(
        client,
        `SELECT active_version_id
         FROM t2k_reference.reasoning_policies
         WHERE id = $1
         FOR UPDATE`,
        [candidate.policy_id],
        "Reasoning policy not found."
      );
      if (policy.active_version_id !== candidate.source_policy_version_id) {
        throw new ReferenceLifecycleConflictError(
          "The candidate is stale because its source is no longer the active policy."
        );
      }
      await requireFrozenPolicy(client, candidate.source_policy_version_id);
      const deploy = input.deploy ?? true;
      const versionId = randomUUID();
      const contentHash = semanticHash({
        policyKey: candidate.policy_key,
        policyVersion: candidate.proposed_policy_version,
        learningMode: candidate.learning_mode,
        specification: candidate.proposed_specification,
        rewardSpec: candidate.proposed_reward_spec,
        parentContentHash: candidate.parent_content_hash,
      });
      const evaluationSummary = {
        candidateId: candidate.id,
        evaluationIds: evaluations.map((row) => row.id),
        reviewRationale: input.reviewRationale,
      };
      let versionResult;
      try {
        versionResult = await client.query(
          `INSERT INTO t2k_reference.reasoning_policy_versions (
             id, policy_id, policy_version, learning_mode, specification,
             reward_spec, lifecycle_status, content_hash, parent_version_id,
             rationale, evaluation_summary, proposed_by_actor_type,
             proposed_by_actor_id, reviewed_by_actor_id, reviewed_at, deployed_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
                     $12, $13, $14, NOW(), $15)
           RETURNING *`,
          [
            versionId,
            candidate.policy_id,
            candidate.proposed_policy_version,
            candidate.learning_mode,
            json(candidate.proposed_specification),
            json(candidate.proposed_reward_spec),
            deploy ? "deployed" : "accepted",
            contentHash,
            candidate.source_policy_version_id,
            candidate.rationale,
            json(evaluationSummary),
            "system",
            `candidate:${candidate.id}`,
            actor.actorId,
            deploy ? new Date().toISOString() : null,
          ]
        );
      } catch (error) {
        postgresError(error, "The promoted policy version already exists.");
      }
      if (deploy) {
        await client.query(
          `UPDATE t2k_reference.reasoning_policy_versions
           SET lifecycle_status = 'accepted'
           WHERE id = $1 AND lifecycle_status = 'deployed'`,
          [candidate.source_policy_version_id]
        );
        await client.query(
          `UPDATE t2k_reference.reasoning_policies
           SET active_version_id = $2, updated_at = NOW()
           WHERE id = $1`,
          [candidate.policy_id, versionId]
        );
      }
      await client.query(
        `UPDATE t2k_reference.learning_candidates
         SET lifecycle_status = 'promoted', updated_at = NOW()
         WHERE id = $1`,
        [candidate.id]
      );
      const promotionId = randomUUID();
      const promotionResult = await client.query(
        `INSERT INTO t2k_reference.policy_promotions (
           id, learning_candidate_id, promoted_policy_version_id,
           previous_active_version_id, lifecycle_status, review_rationale,
           promoted_by_actor_id, deployed_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING *`,
        [
          promotionId,
          candidate.id,
          versionId,
          candidate.source_policy_version_id,
          deploy ? "deployed" : "accepted",
          requireText(input.reviewRationale, "reviewRationale"),
          actor.actorId,
          deploy ? new Date().toISOString() : null,
        ]
      );
      await this.appendEvent(client, {
        eventType: deploy ? "candidate_promoted_and_deployed" : "candidate_promoted",
        objectType: "policy_promotion",
        objectId: promotionId,
        actor,
        payload: {
          candidateId: candidate.id,
          fromPolicyVersionId: candidate.source_policy_version_id,
          toPolicyVersionId: versionId,
          contentHash,
        },
      });
      return {
        promotion: camelizeRow<ReferencePolicyPromotionRecord>(
          promotionResult.rows[0]!
        ),
        policyVersion: camelizeRow<ReferencePolicyVersionRecord>(
          versionResult.rows[0]!
        ),
      };
    });
  }

  async deployPromotion(
    promotionId: string,
    actorInput: ReferenceLifecycleActor
  ) {
    const actor = requireHuman(actorInput, "Promotion deployment");
    return this.transaction(async (client) => {
      const promotion = await one<{
        id: string;
        learning_candidate_id: string;
        lifecycle_status: string;
        promoted_policy_version_id: string;
        previous_active_version_id: string;
        policy_id: string;
        active_version_id: string | null;
        version_status: string;
      }>(
        client,
        `SELECT promotions.id, promotions.learning_candidate_id,
                promotions.lifecycle_status,
                promotions.promoted_policy_version_id,
                promotions.previous_active_version_id,
                versions.policy_id, versions.lifecycle_status AS version_status,
                policies.active_version_id
         FROM t2k_reference.policy_promotions AS promotions
         INNER JOIN t2k_reference.reasoning_policy_versions AS versions
           ON versions.id = promotions.promoted_policy_version_id
         INNER JOIN t2k_reference.reasoning_policies AS policies
           ON policies.id = versions.policy_id
         WHERE promotions.id = $1
         FOR UPDATE OF promotions, versions, policies`,
        [requireUuid(promotionId, "promotionId")],
        "Policy promotion not found."
      );
      if (
        promotion.lifecycle_status !== "accepted" ||
        promotion.version_status !== "accepted"
      ) {
        throw new ReferenceLifecycleConflictError(
          "Only an accepted staged promotion can be deployed."
        );
      }
      if (promotion.active_version_id !== promotion.previous_active_version_id) {
        throw new ReferenceLifecycleConflictError(
          "The staged promotion is stale because its source is no longer active."
        );
      }
      await this.requireBoundCandidateEvidence(
        client,
        promotion.learning_candidate_id,
        "Staged promotion deployment",
        promotion.promoted_policy_version_id
      );
      await requireFrozenPolicy(client, promotion.promoted_policy_version_id);
      await requireFrozenPolicy(client, promotion.previous_active_version_id);
      await client.query(
        `UPDATE t2k_reference.reasoning_policy_versions
         SET lifecycle_status = 'accepted'
         WHERE id = $1 AND lifecycle_status = 'deployed'`,
        [promotion.previous_active_version_id]
      );
      await client.query(
        `UPDATE t2k_reference.reasoning_policy_versions
         SET lifecycle_status = 'deployed', deployed_at = NOW()
         WHERE id = $1`,
        [promotion.promoted_policy_version_id]
      );
      await client.query(
        `UPDATE t2k_reference.reasoning_policies
         SET active_version_id = $2, updated_at = NOW()
         WHERE id = $1`,
        [promotion.policy_id, promotion.promoted_policy_version_id]
      );
      const result = await client.query(
        `UPDATE t2k_reference.policy_promotions
         SET lifecycle_status = 'deployed', deployed_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [promotion.id]
      );
      await this.appendEvent(client, {
        eventType: "staged_promotion_deployed",
        objectType: "policy_promotion",
        objectId: promotion.id,
        actor,
        payload: {
          fromPolicyVersionId: promotion.previous_active_version_id,
          toPolicyVersionId: promotion.promoted_policy_version_id,
        },
      });
      return camelizeRow<ReferencePolicyPromotionRecord>(result.rows[0]!);
    });
  }

  async rollbackPromotion(
    promotionId: string,
    rationale: string,
    actorInput: ReferenceLifecycleActor
  ) {
    const actor = requireHuman(actorInput, "Policy rollback");
    return this.transaction(async (client) => {
      const promotion = await one<{
        id: string;
        lifecycle_status: string;
        learning_candidate_id: string;
        promoted_policy_version_id: string;
        previous_active_version_id: string;
        promoted_by_actor_id: string;
        policy_id: string;
        active_version_id: string | null;
      }>(
        client,
        `SELECT promotions.id, promotions.lifecycle_status, promotions.learning_candidate_id,
                promotions.promoted_policy_version_id,
                promotions.previous_active_version_id,
                promotions.promoted_by_actor_id, versions.policy_id,
                policies.active_version_id
         FROM t2k_reference.policy_promotions AS promotions
         INNER JOIN t2k_reference.reasoning_policy_versions AS versions
           ON versions.id = promotions.promoted_policy_version_id
         INNER JOIN t2k_reference.reasoning_policies AS policies
           ON policies.id = versions.policy_id
         INNER JOIN t2k_reference.reasoning_policy_versions AS previous
           ON previous.id = promotions.previous_active_version_id
          AND previous.policy_id = policies.id
         WHERE promotions.id = $1
         FOR UPDATE OF promotions, policies, previous`,
        [requireUuid(promotionId, "promotionId")],
        "Policy promotion not found."
      );
      if (promotion.lifecycle_status !== "deployed") {
        throw new ReferenceLifecycleConflictError(
          "Only a deployed promotion can be rolled back."
        );
      }
      if (promotion.active_version_id !== promotion.promoted_policy_version_id) {
        throw new ReferenceLifecycleConflictError(
          "The promoted version is no longer active and cannot be rolled back."
        );
      }
      requireDifferentActor(
        actor.actorId,
        promotion.promoted_by_actor_id,
        "The promotion reviewer cannot roll back their own promotion."
      );
      const restorationEvidence = await this.requireRestorativeRollbackEvidence(
        client, promotion.id, promotion.promoted_policy_version_id, promotion.previous_active_version_id, promotion.promoted_by_actor_id, promotion.learning_candidate_id
      );
      await client.query(
        `UPDATE t2k_reference.reasoning_policy_versions
         SET lifecycle_status = 'rolled_back'
         WHERE id = $1`,
        [promotion.promoted_policy_version_id]
      );
      await client.query(
        `UPDATE t2k_reference.reasoning_policy_versions
         SET lifecycle_status = 'deployed', deployed_at = NOW()
         WHERE id = $1`,
        [promotion.previous_active_version_id]
      );
      await client.query(
        `UPDATE t2k_reference.reasoning_policies
         SET active_version_id = $2, updated_at = NOW()
         WHERE id = $1`,
        [promotion.policy_id, promotion.previous_active_version_id]
      );
      const result = await client.query(
        `UPDATE t2k_reference.policy_promotions
         SET lifecycle_status = 'rolled_back', rolled_back_by_actor_id = $2,
             rolled_back_at = NOW(), rollback_rationale = $3
         WHERE id = $1
         RETURNING *`,
        [promotion.id, actor.actorId, requireText(rationale, "rationale")]
      );
      await this.appendEvent(client, {
        eventType: "policy_promotion_rolled_back",
        objectType: "policy_promotion",
        objectId: promotion.id,
        actor,
        payload: {
          restoredPolicyVersionId: promotion.previous_active_version_id,
          rolledBackPolicyVersionId: promotion.promoted_policy_version_id,
          restorationEvidence,
          rationale,
        },
      });
      return camelizeRow<ReferencePolicyPromotionRecord>(result.rows[0]!);
    });
  }

  async createReconciliationProposal(
    input: ReferenceReconciliationProposalHashInput & {
      idempotencyKey: string;
      proposalHash: string;
    },
    actorInput: ReferenceLifecycleActor
  ) {
    const actor = requireActor(actorInput);
    const proposalKey = requireText(input.proposalKey, "proposalKey");
    const idempotencyKey = requireText(
      input.idempotencyKey,
      "idempotencyKey"
    );
    const objectType = requireText(input.objectType, "objectType");
    const objectKey = requireText(input.objectKey, "objectKey");
    const baseRevisionId =
      input.baseRevisionId === undefined || input.baseRevisionId === null
        ? null
        : requireUuid(input.baseRevisionId, "baseRevisionId");
    const proposedContent = immutableJsonObjectSnapshot(
      input.proposedContent,
      "proposedContent"
    );
    const evidence = immutableJsonObjectSnapshot(input.evidence, "evidence");
    const executionReceiptIds = normalizeOptionalUniqueUuids(
      input.executionReceiptIds,
      "executionReceiptIds"
    );
    const requiredReviewerRole = requireText(
      input.requiredReviewerRole,
      "requiredReviewerRole"
    );
    const rationale = requireText(input.rationale, "rationale");
    const suppliedProposalHash = requireSha256(
      input.proposalHash,
      "proposalHash"
    );
    const proposalHash = computeReferenceReconciliationProposalHash({
      proposalKey,
      objectType,
      objectKey,
      baseRevisionId,
      proposedContent,
      evidence,
      executionReceiptIds,
      requiredReviewerRole,
      rationale,
    });
    if (proposalHash !== suppliedProposalHash) {
      throw new ReferenceLifecycleValidationError(
        "proposalHash does not match the canonical proposal body."
      );
    }
    const contentHash = semanticHash(proposedContent);

    return this.transaction(async (client) => {
      await this.lockReconciliationIdempotency(
        client,
        idempotencyKey
      );
      const existingIdempotency = await client.query<{
        id: string;
        proposal_hash: string;
        object_type: string;
        object_key: string;
        proposed_by_actor_type: ReferenceActorType;
        proposed_by_actor_id: string;
      }>(
        `SELECT id, proposal_hash, object_type, object_key,
                proposed_by_actor_type, proposed_by_actor_id
         FROM t2k_reference.reconciliation_proposals
         WHERE idempotency_key = $1`,
        [idempotencyKey]
      );
      const existing = existingIdempotency.rows[0];
      if (existing) {
        if (
          existing.proposal_hash !== proposalHash ||
          existing.object_type !== objectType ||
          existing.object_key !== objectKey ||
          existing.proposed_by_actor_type !== actor.actorType ||
          existing.proposed_by_actor_id !== actor.actorId
        ) {
          throw new ReferenceLifecycleConflictError(
            "idempotencyKey is already bound to a different reconciliation proposal."
          );
        }
        return loadReconciliationProposal(client, existing.id);
      }

      const objectId = randomUUID();
      await client.query(
        `INSERT INTO t2k_reference.reconciliation_objects (
           id, object_type, object_key, created_by_actor_type,
           created_by_actor_id
         ) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (object_type, object_key) DO NOTHING`,
        [objectId, objectType, objectKey, actor.actorType, actor.actorId]
      );
      const canonicalObject = await one<{
        id: string;
        active_revision_id: string | null;
      }>(
        client,
        `SELECT id, active_revision_id
         FROM t2k_reference.reconciliation_objects
         WHERE object_type = $1 AND object_key = $2
         FOR UPDATE`,
        [objectType, objectKey],
        "Canonical reconciliation object not found."
      );
      if (!sameNullableId(canonicalObject.active_revision_id, baseRevisionId)) {
        throw new ReferenceLifecycleConflictError(
          "The proposal is stale because baseRevisionId is not the active canonical revision."
        );
      }
      if (baseRevisionId) {
        const base = await one<{ canonical_object_id: string }>(
          client,
          `SELECT canonical_object_id
           FROM t2k_reference.reconciliation_revisions
           WHERE id = $1`,
          [baseRevisionId],
          "baseRevisionId does not identify a canonical reconciliation revision."
        );
        if (base.canonical_object_id !== canonicalObject.id) {
          throw new ReferenceLifecycleConflictError(
            "baseRevisionId belongs to a different canonical object."
          );
        }
      }
      const duplicateContent = await client.query<{ id: string }>(
        `SELECT id
         FROM t2k_reference.reconciliation_revisions
         WHERE canonical_object_id = $1 AND content_hash = $2
         LIMIT 1`,
        [canonicalObject.id, contentHash]
      );
      if (duplicateContent.rows[0]) {
        throw new ReferenceLifecycleConflictError(
          "That exact canonical content already exists; activate the prior revision explicitly instead of silently merging it."
        );
      }
      const receiptResult = await client.query<{
        id: string;
        receipt_snapshot: JsonObject;
      }>(
        `SELECT receipts.id, TO_JSONB(receipts) AS receipt_snapshot
         FROM t2k_reference.execution_receipts AS receipts
         WHERE receipts.id = ANY($1::uuid[])`,
        [executionReceiptIds]
      );
      if (receiptResult.rows.length !== executionReceiptIds.length) {
        throw new ReferenceLifecycleValidationError(
          "Every executionReceiptId must identify a persisted execution receipt."
        );
      }
      const receiptsById = new Map(
        receiptResult.rows.map((receipt) => [receipt.id, receipt.receipt_snapshot])
      );
      const executionReceipts: ReferenceReconciliationExecutionReceiptEvidence[] =
        executionReceiptIds.map((receiptId) => {
          const receiptSnapshot = receiptsById.get(receiptId);
          if (!receiptSnapshot) {
            throw new ReferenceLifecycleValidationError(
              "Every executionReceiptId must identify a persisted execution receipt."
            );
          }
          return {
            receiptId,
            receiptSnapshot,
            receiptDigest:
              computeReferenceReconciliationExecutionReceiptDigest(
                receiptSnapshot
              ),
          };
        });
      const executionEvidenceHash = semanticHash(executionReceipts);

      const proposalId = randomUUID();
      try {
        await client.query(
          `INSERT INTO t2k_reference.reconciliation_proposals (
             id, proposal_key, idempotency_key, canonical_object_id,
             object_type, object_key, base_revision_id, proposed_content,
             content_hash, evidence, execution_evidence_hash,
             required_reviewer_role, rationale, proposal_hash,
             proposed_by_actor_type, proposed_by_actor_id
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
                     $13, $14, $15, $16)`,
          [
            proposalId,
            proposalKey,
            idempotencyKey,
            canonicalObject.id,
            objectType,
            objectKey,
            baseRevisionId,
            json(proposedContent),
            contentHash,
            json(evidence),
            executionEvidenceHash,
            requiredReviewerRole,
            rationale,
            proposalHash,
            actor.actorType,
            actor.actorId,
          ]
        );
        for (const [position, receipt] of executionReceipts.entries()) {
          await client.query(
            `INSERT INTO t2k_reference.reconciliation_proposal_receipts (
               proposal_id, receipt_id, position, receipt_snapshot,
               receipt_digest
             ) VALUES ($1, $2, $3, $4, $5)`,
            [
              proposalId,
              receipt.receiptId,
              position,
              json(receipt.receiptSnapshot),
              receipt.receiptDigest,
            ]
          );
        }
        await this.appendEvent(client, {
          eventType: "reconciliation_proposal_recorded",
          objectType: "reconciliation_proposal",
          objectId: proposalId,
          actor,
          payload: {
            canonicalObjectId: canonicalObject.id,
            objectType,
            objectKey,
            baseRevisionId,
            contentHash,
            proposalHash,
            executionReceiptIds,
            executionEvidenceHash,
          },
        });
        return loadReconciliationProposal(client, proposalId);
      } catch (error) {
        postgresError(
          error,
          "proposalKey, idempotencyKey, or proposalHash already exists."
        );
      }
    });
  }

  async reviewReconciliationProposal(
    proposalId: string,
    input: {
      objectType: string;
      objectKey: string;
      expectedProposalHash: string;
      expectedDispositionVersion: number;
      decision: "approved" | "rejected";
      reviewerRole: string;
      rationale: string;
      idempotencyKey: string;
    },
    actorInput: ReferenceLifecycleActor
  ) {
    const actor = requireHuman(actorInput, "Reconciliation review");
    const normalizedProposalId = requireUuid(proposalId, "proposalId");
    const objectType = requireText(input.objectType, "objectType");
    const objectKey = requireText(input.objectKey, "objectKey");
    const expectedProposalHash = requireSha256(
      input.expectedProposalHash,
      "expectedProposalHash"
    );
    if (
      !Number.isInteger(input.expectedDispositionVersion) ||
      input.expectedDispositionVersion < 0
    ) {
      throw new ReferenceLifecycleValidationError(
        "expectedDispositionVersion must be a non-negative integer."
      );
    }
    if (!(["approved", "rejected"] as const).includes(input.decision)) {
      throw new ReferenceLifecycleValidationError(
        "decision must be approved or rejected."
      );
    }
    const reviewerRole = requireText(input.reviewerRole, "reviewerRole");
    const rationale = requireText(input.rationale, "rationale");
    const idempotencyKey = requireText(
      input.idempotencyKey,
      "idempotencyKey"
    );

    return this.transaction(async (client) => {
      await this.lockReconciliationIdempotency(
        client,
        idempotencyKey
      );
      const proposalBinding = await one<{
        id: string;
        object_type: string;
        object_key: string;
        proposal_hash: string;
        required_reviewer_role: string;
        proposed_by_actor_id: string;
      }>(
        client,
        `SELECT proposals.id, proposals.object_type, proposals.object_key,
                proposals.proposal_hash, proposals.required_reviewer_role,
                proposals.proposed_by_actor_id
         FROM t2k_reference.reconciliation_proposals AS proposals
         INNER JOIN t2k_reference.reconciliation_objects AS objects
           ON objects.id = proposals.canonical_object_id
         WHERE proposals.id = $1
         FOR UPDATE OF proposals, objects`,
        [normalizedProposalId],
        "Reconciliation proposal not found."
      );
      if (
        proposalBinding.object_type !== objectType ||
        proposalBinding.object_key !== objectKey
      ) {
        throw new ReferenceLifecycleConflictError(
          "The proposal identity does not match the requested canonical object."
        );
      }
      if (proposalBinding.proposal_hash !== expectedProposalHash) {
        throw new ReferenceLifecycleConflictError(
          "expectedProposalHash does not match the persisted proposal."
        );
      }
      const proposal = await loadReconciliationProposal(
        client,
        proposalBinding.id
      );
      const persistedHash = computeReferenceReconciliationProposalHash({
        proposalKey: proposal.proposalKey,
        objectType: proposal.objectType,
        objectKey: proposal.objectKey,
        baseRevisionId: proposal.baseRevisionId,
        proposedContent: proposal.proposedContent,
        evidence: proposal.evidence,
        executionReceiptIds: proposal.executionReceiptIds,
        requiredReviewerRole: proposal.requiredReviewerRole,
        rationale: proposal.rationale,
      });
      if (persistedHash !== proposal.proposalHash) {
        throw new ReferenceLifecycleValidationError(
          "The persisted reconciliation proposal failed its self-hash check."
        );
      }
      if (reviewerRole !== proposalBinding.required_reviewer_role) {
        throw new ReferenceLifecycleValidationError(
          "reviewerRole does not satisfy the proposal's required reviewer role."
        );
      }
      requireDifferentActor(
        actor.actorId,
        proposalBinding.proposed_by_actor_id,
        "The reconciliation proposer cannot review the same proposal."
      );

      const priorResult = await client.query(
        `SELECT *
         FROM t2k_reference.reconciliation_dispositions
         WHERE proposal_id = $1`,
        [proposalBinding.id]
      );
      const priorRow = priorResult.rows[0];
      if (priorRow) {
        const prior = camelizeRow<ReferenceReconciliationDispositionRecord>(
          priorRow
        );
        if (prior.idempotencyKey === idempotencyKey) {
          if (
            prior.decision !== input.decision ||
            prior.expectedDispositionVersion !==
              input.expectedDispositionVersion ||
            prior.reviewerRole !== reviewerRole ||
            prior.rationale !== rationale ||
            prior.reviewedByActorId !== actor.actorId
          ) {
            throw new ReferenceLifecycleConflictError(
              "idempotencyKey is already bound to a different disposition."
            );
          }
          return prior;
        }
      }
      const currentVersion = priorRow ? 1 : 0;
      if (input.expectedDispositionVersion !== currentVersion) {
        throw new ReferenceLifecycleConflictError(
          "The reconciliation disposition is stale because its expected version is no longer current."
        );
      }
      if (priorRow) {
        throw new ReferenceLifecycleConflictError(
          "The reconciliation proposal already has a final disposition."
        );
      }

      const dispositionId = randomUUID();
      try {
        const result = await client.query(
          `INSERT INTO t2k_reference.reconciliation_dispositions (
             id, proposal_id, expected_disposition_version, decision,
             reviewer_role, rationale, idempotency_key,
             reviewed_by_actor_type, reviewed_by_actor_id
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'human', $8)
           RETURNING *`,
          [
            dispositionId,
            proposalBinding.id,
            input.expectedDispositionVersion,
            input.decision,
            reviewerRole,
            rationale,
            idempotencyKey,
            actor.actorId,
          ]
        );
        await this.appendEvent(client, {
          eventType: `reconciliation_proposal_${input.decision}`,
          objectType: "reconciliation_disposition",
          objectId: dispositionId,
          actor,
          payload: {
            proposalId: proposalBinding.id,
            canonicalObjectType: objectType,
            canonicalObjectKey: objectKey,
            reviewerRole,
            proposalHash: proposal.proposalHash,
          },
        });
        return camelizeRow<ReferenceReconciliationDispositionRecord>(
          result.rows[0]!
        );
      } catch (error) {
        postgresError(
          error,
          "The proposal was concurrently reviewed or the disposition idempotencyKey already exists."
        );
      }
    });
  }

  async acceptReconciliationProposal(
    proposalId: string,
    input: {
      objectType: string;
      objectKey: string;
      expectedProposalHash: string;
      dispositionId: string;
      expectedActiveRevisionId: string | null;
      acceptedByRole: string;
      rationale: string;
      idempotencyKey: string;
    },
    actorInput: ReferenceLifecycleActor
  ) {
    const actor = requireHuman(actorInput, "Reconciliation acceptance");
    const normalizedProposalId = requireUuid(proposalId, "proposalId");
    const objectType = requireText(input.objectType, "objectType");
    const objectKey = requireText(input.objectKey, "objectKey");
    const expectedProposalHash = requireSha256(
      input.expectedProposalHash,
      "expectedProposalHash"
    );
    const dispositionId = requireUuid(input.dispositionId, "dispositionId");
    const expectedActiveRevisionId =
      input.expectedActiveRevisionId === null
        ? null
        : requireUuid(input.expectedActiveRevisionId, "expectedActiveRevisionId");
    const acceptedByRole = requireText(input.acceptedByRole, "acceptedByRole");
    const rationale = requireText(input.rationale, "rationale");
    const idempotencyKey = requireText(
      input.idempotencyKey,
      "idempotencyKey"
    );

    return this.transaction(async (client) => {
      await this.lockReconciliationIdempotency(
        client,
        idempotencyKey
      );
      const priorActivation = await client.query<{
        id: string;
        activated_revision_id: string;
        source_proposal_id: string | null;
        activation_type: string;
        object_type: string;
        object_key: string;
        activated_by_actor_id: string;
        activated_by_role: string;
        approval_disposition_id: string | null;
        previous_revision_id: string | null;
        rationale: string;
        proposal_hash: string | null;
      }>(
        `SELECT activations.id, activations.activated_revision_id,
                activations.source_proposal_id, activations.activation_type,
                objects.object_type, objects.object_key,
                activations.activated_by_actor_id,
                activations.activated_by_role,
                activations.approval_disposition_id,
                activations.previous_revision_id, activations.rationale,
                proposals.proposal_hash
         FROM t2k_reference.reconciliation_activations AS activations
         INNER JOIN t2k_reference.reconciliation_objects AS objects
           ON objects.id = activations.canonical_object_id
         LEFT JOIN t2k_reference.reconciliation_proposals AS proposals
           ON proposals.id = activations.source_proposal_id
         WHERE activations.idempotency_key = $1`,
        [idempotencyKey]
      );
      const prior = priorActivation.rows[0];
      if (prior) {
        if (
          prior.activation_type !== "acceptance" ||
          prior.source_proposal_id !== normalizedProposalId ||
          prior.object_type !== objectType ||
          prior.object_key !== objectKey ||
          prior.activated_by_actor_id !== actor.actorId ||
          prior.activated_by_role !== acceptedByRole ||
          prior.approval_disposition_id !== dispositionId ||
          !sameNullableId(
            prior.previous_revision_id,
            expectedActiveRevisionId
          ) ||
          prior.rationale !== rationale ||
          prior.proposal_hash !== expectedProposalHash
        ) {
          throw new ReferenceLifecycleConflictError(
            "idempotencyKey is already bound to a different canonical activation."
          );
        }
        return {
          revision: await loadReconciliationRevision(
            client,
            prior.activated_revision_id
          ),
          activation: await loadReconciliationActivation(client, prior.id),
        };
      }

      const binding = await one<{
        canonical_object_id: string;
        object_type: string;
        object_key: string;
        proposal_hash: string;
        base_revision_id: string | null;
        proposed_by_actor_id: string;
        active_revision_id: string | null;
      }>(
        client,
        `SELECT proposals.canonical_object_id, proposals.object_type,
                proposals.object_key, proposals.proposal_hash,
                proposals.base_revision_id, proposals.proposed_by_actor_id,
                objects.active_revision_id
         FROM t2k_reference.reconciliation_proposals AS proposals
         INNER JOIN t2k_reference.reconciliation_objects AS objects
           ON objects.id = proposals.canonical_object_id
         WHERE proposals.id = $1
         FOR UPDATE OF proposals, objects`,
        [normalizedProposalId],
        "Reconciliation proposal not found."
      );
      if (binding.object_type !== objectType || binding.object_key !== objectKey) {
        throw new ReferenceLifecycleConflictError(
          "The proposal identity does not match the requested canonical object."
        );
      }
      if (binding.proposal_hash !== expectedProposalHash) {
        throw new ReferenceLifecycleConflictError(
          "expectedProposalHash does not match the persisted proposal."
        );
      }
      requireDifferentActor(
        actor.actorId,
        binding.proposed_by_actor_id,
        "The reconciliation proposer cannot accept the same proposal."
      );
      const proposal = await loadReconciliationProposal(
        client,
        normalizedProposalId
      );
      const persistedHash = computeReferenceReconciliationProposalHash({
        proposalKey: proposal.proposalKey,
        objectType: proposal.objectType,
        objectKey: proposal.objectKey,
        baseRevisionId: proposal.baseRevisionId,
        proposedContent: proposal.proposedContent,
        evidence: proposal.evidence,
        executionReceiptIds: proposal.executionReceiptIds,
        requiredReviewerRole: proposal.requiredReviewerRole,
        rationale: proposal.rationale,
      });
      if (
        persistedHash !== proposal.proposalHash ||
        semanticHash(proposal.proposedContent) !== proposal.contentHash
      ) {
        throw new ReferenceLifecycleValidationError(
          "The persisted reconciliation proposal failed its self-hash check."
        );
      }

      const dispositionResult = await client.query(
        `SELECT *
         FROM t2k_reference.reconciliation_dispositions
         WHERE proposal_id = $1`,
        [normalizedProposalId]
      );
      if (!dispositionResult.rows[0]) {
        throw new ReferenceLifecycleConflictError(
          "An explicit approved human disposition is required before acceptance."
        );
      }
      const disposition = camelizeRow<ReferenceReconciliationDispositionRecord>(
        dispositionResult.rows[0]
      );
      if (disposition.id !== dispositionId) {
        throw new ReferenceLifecycleConflictError(
          "dispositionId does not belong to this reconciliation proposal."
        );
      }
      if (disposition.decision !== "approved") {
        throw new ReferenceLifecycleConflictError(
          "A rejected reconciliation proposal cannot be accepted."
        );
      }
      requireDifferentActor(
        actor.actorId,
        disposition.reviewedByActorId,
        "The reconciliation reviewer cannot accept the same proposal."
      );
      const existingRevision = await client.query<{ id: string }>(
        `SELECT id
         FROM t2k_reference.reconciliation_revisions
         WHERE proposal_id = $1`,
        [normalizedProposalId]
      );
      if (existingRevision.rows[0]) {
        throw new ReferenceLifecycleConflictError(
          "The reconciliation proposal already created an accepted revision."
        );
      }
      if (
        !sameNullableId(binding.active_revision_id, expectedActiveRevisionId) ||
        !sameNullableId(binding.active_revision_id, binding.base_revision_id)
      ) {
        throw new ReferenceLifecycleConflictError(
          "The acceptance is stale because the active canonical revision changed."
        );
      }

      const nextRevision = await one<{ revision_number: number }>(
        client,
        `SELECT COALESCE(MAX(revision_number), 0)::integer + 1 AS revision_number
         FROM t2k_reference.reconciliation_revisions
         WHERE canonical_object_id = $1`,
        [binding.canonical_object_id],
        "Unable to allocate a canonical revision number."
      );
      const revisionId = randomUUID();
      const revisionResult = await client.query(
        `INSERT INTO t2k_reference.reconciliation_revisions (
           id, canonical_object_id, revision_number, content, content_hash,
           parent_revision_id, proposal_id, approval_disposition_id,
           accepted_by_actor_type, accepted_by_actor_id, accepted_by_role
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'human', $9, $10)
         RETURNING *`,
        [
          revisionId,
          binding.canonical_object_id,
          nextRevision.revision_number,
          json(proposal.proposedContent),
          proposal.contentHash,
          binding.active_revision_id,
          normalizedProposalId,
          disposition.id,
          actor.actorId,
          acceptedByRole,
        ]
      );
      const objectUpdate = await client.query(
        `UPDATE t2k_reference.reconciliation_objects
         SET active_revision_id = $2, updated_at = NOW()
         WHERE id = $1
           AND active_revision_id IS NOT DISTINCT FROM $3::uuid
         RETURNING id`,
        [binding.canonical_object_id, revisionId, expectedActiveRevisionId]
      );
      if (!objectUpdate.rows[0]) {
        throw new ReferenceLifecycleConflictError(
          "The acceptance lost a concurrent active-revision update."
        );
      }
      const activationId = randomUUID();
      await client.query(
        `INSERT INTO t2k_reference.reconciliation_activations (
           id, canonical_object_id, activated_revision_id,
           previous_revision_id, activation_type, source_proposal_id,
           approval_disposition_id, rationale, idempotency_key,
           activated_by_actor_type, activated_by_actor_id, activated_by_role
         ) VALUES ($1, $2, $3, $4, 'acceptance', $5, $6, $7, $8,
                   'human', $9, $10)
         RETURNING id`,
        [
          activationId,
          binding.canonical_object_id,
          revisionId,
          binding.active_revision_id,
          normalizedProposalId,
          disposition.id,
          rationale,
          idempotencyKey,
          actor.actorId,
          acceptedByRole,
        ]
      );
      await this.appendEvent(client, {
        eventType: "reconciliation_revision_accepted",
        objectType: "reconciliation_revision",
        objectId: revisionId,
        actor,
        payload: {
          activationId,
          idempotencyKey,
          canonicalObjectId: binding.canonical_object_id,
          proposalId: normalizedProposalId,
          dispositionId: disposition.id,
          revisionNumber: nextRevision.revision_number,
          previousRevisionId: binding.active_revision_id,
          contentHash: proposal.contentHash,
          acceptedByRole,
        },
      });
      return {
        revision: camelizeRow<ReferenceReconciliationRevisionRecord>(
          revisionResult.rows[0]!
        ),
        activation: await loadReconciliationActivation(client, activationId),
      };
    });
  }

  async rollbackReconciliationRevision(
    input: {
      objectType: string;
      objectKey: string;
      targetRevisionId: string;
      expectedActiveRevisionId: string;
      activatedByRole: string;
      rationale: string;
      idempotencyKey: string;
    },
    actorInput: ReferenceLifecycleActor
  ) {
    const actor = requireHuman(actorInput, "Reconciliation rollback");
    const objectType = requireText(input.objectType, "objectType");
    const objectKey = requireText(input.objectKey, "objectKey");
    const targetRevisionId = requireUuid(
      input.targetRevisionId,
      "targetRevisionId"
    );
    const expectedActiveRevisionId = requireUuid(
      input.expectedActiveRevisionId,
      "expectedActiveRevisionId"
    );
    const activatedByRole = requireText(
      input.activatedByRole,
      "activatedByRole"
    );
    const rationale = requireText(input.rationale, "rationale");
    const idempotencyKey = requireText(
      input.idempotencyKey,
      "idempotencyKey"
    );

    return this.transaction(async (client) => {
      await this.lockReconciliationIdempotency(
        client,
        idempotencyKey
      );
      const priorActivation = await client.query<{
        id: string;
        activated_revision_id: string;
        activation_type: string;
        object_type: string;
        object_key: string;
        activated_by_actor_id: string;
        activated_by_role: string;
        previous_revision_id: string | null;
        rationale: string;
      }>(
        `SELECT activations.id, activations.activated_revision_id,
                activations.activation_type, objects.object_type,
                objects.object_key, activations.activated_by_actor_id,
                activations.activated_by_role,
                activations.previous_revision_id, activations.rationale
         FROM t2k_reference.reconciliation_activations AS activations
         INNER JOIN t2k_reference.reconciliation_objects AS objects
           ON objects.id = activations.canonical_object_id
         WHERE activations.idempotency_key = $1`,
        [idempotencyKey]
      );
      const prior = priorActivation.rows[0];
      if (prior) {
        if (
          prior.activation_type !== "rollback" ||
          prior.activated_revision_id !== targetRevisionId ||
          prior.object_type !== objectType ||
          prior.object_key !== objectKey ||
          prior.activated_by_actor_id !== actor.actorId ||
          prior.activated_by_role !== activatedByRole ||
          prior.previous_revision_id !== expectedActiveRevisionId ||
          prior.rationale !== rationale
        ) {
          throw new ReferenceLifecycleConflictError(
            "idempotencyKey is already bound to a different rollback activation."
          );
        }
        return {
          revision: await loadReconciliationRevision(
            client,
            prior.activated_revision_id
          ),
          activation: await loadReconciliationActivation(client, prior.id),
        };
      }

      const canonicalObject = await one<{
        id: string;
        active_revision_id: string | null;
        latest_activated_by_actor_id: string | null;
      }>(
        client,
        `SELECT objects.id, objects.active_revision_id,
                (
                  SELECT activations.activated_by_actor_id
                  FROM t2k_reference.reconciliation_activations AS activations
                  WHERE activations.canonical_object_id = objects.id
                  ORDER BY activations.sequence DESC
                  LIMIT 1
                ) AS latest_activated_by_actor_id
         FROM t2k_reference.reconciliation_objects AS objects
         WHERE objects.object_type = $1 AND objects.object_key = $2
         FOR UPDATE OF objects`,
        [objectType, objectKey],
        "Canonical reconciliation object not found."
      );
      if (canonicalObject.active_revision_id !== expectedActiveRevisionId) {
        throw new ReferenceLifecycleConflictError(
          "The rollback is stale because the active canonical revision changed."
        );
      }
      if (targetRevisionId === expectedActiveRevisionId) {
        throw new ReferenceLifecycleValidationError(
          "Rollback target must differ from the active revision."
        );
      }
      const revisions = await client.query<{
        id: string;
        canonical_object_id: string;
        accepted_by_actor_id: string;
        proposed_by_actor_id: string;
        reviewed_by_actor_id: string;
      }>(
        `SELECT revisions.id, revisions.canonical_object_id,
                revisions.accepted_by_actor_id,
                proposals.proposed_by_actor_id,
                dispositions.reviewed_by_actor_id
         FROM t2k_reference.reconciliation_revisions AS revisions
         INNER JOIN t2k_reference.reconciliation_proposals AS proposals
           ON proposals.id = revisions.proposal_id
         INNER JOIN t2k_reference.reconciliation_dispositions AS dispositions
           ON dispositions.id = revisions.approval_disposition_id
         WHERE revisions.id = ANY($1::uuid[])`,
        [[targetRevisionId, expectedActiveRevisionId]]
      );
      const target = revisions.rows.find((row) => row.id === targetRevisionId);
      const current = revisions.rows.find(
        (row) => row.id === expectedActiveRevisionId
      );
      if (!target || !current) {
        throw new ReferenceLifecycleNotFoundError(
          "Rollback target or active reconciliation revision was not found."
        );
      }
      if (
        target.canonical_object_id !== canonicalObject.id ||
        current.canonical_object_id !== canonicalObject.id
      ) {
        throw new ReferenceLifecycleConflictError(
          "Rollback revisions must belong to the requested canonical object."
        );
      }
      const ancestor = await client.query<{ id: string }>(
        `WITH RECURSIVE lineage AS (
           SELECT id, parent_revision_id
           FROM t2k_reference.reconciliation_revisions
           WHERE id = $1 AND canonical_object_id = $2
           UNION ALL
           SELECT revisions.id, revisions.parent_revision_id
           FROM t2k_reference.reconciliation_revisions AS revisions
           INNER JOIN lineage
             ON revisions.id = lineage.parent_revision_id
           WHERE revisions.canonical_object_id = $2
         )
         SELECT id FROM lineage WHERE id = $3 AND id <> $1`,
        [expectedActiveRevisionId, canonicalObject.id, targetRevisionId]
      );
      if (!ancestor.rows[0]) {
        throw new ReferenceLifecycleValidationError(
          "Rollback target must be a prior ancestor of the active revision."
        );
      }
      requireDifferentActor(
        actor.actorId,
        current.accepted_by_actor_id,
        "The actor who accepted the active revision cannot review its rollback."
      );
      requireDifferentActor(
        actor.actorId,
        current.proposed_by_actor_id,
        "The active revision's proposer cannot review its rollback."
      );
      requireDifferentActor(
        actor.actorId,
        current.reviewed_by_actor_id,
        "The active revision's approving reviewer cannot review its rollback."
      );
      if (canonicalObject.latest_activated_by_actor_id) {
        requireDifferentActor(
          actor.actorId,
          canonicalObject.latest_activated_by_actor_id,
          "The latest activation actor cannot review the rollback."
        );
      }
      const objectUpdate = await client.query(
        `UPDATE t2k_reference.reconciliation_objects
         SET active_revision_id = $2, updated_at = NOW()
         WHERE id = $1 AND active_revision_id = $3
         RETURNING id`,
        [canonicalObject.id, targetRevisionId, expectedActiveRevisionId]
      );
      if (!objectUpdate.rows[0]) {
        throw new ReferenceLifecycleConflictError(
          "The rollback lost a concurrent active-revision update."
        );
      }
      const activationId = randomUUID();
      await client.query(
        `INSERT INTO t2k_reference.reconciliation_activations (
           id, canonical_object_id, activated_revision_id,
           previous_revision_id, activation_type, source_proposal_id,
           approval_disposition_id, rationale, idempotency_key,
           activated_by_actor_type, activated_by_actor_id, activated_by_role
         ) VALUES ($1, $2, $3, $4, 'rollback', NULL, NULL, $5, $6,
                   'human', $7, $8)
         RETURNING id`,
        [
          activationId,
          canonicalObject.id,
          targetRevisionId,
          expectedActiveRevisionId,
          rationale,
          idempotencyKey,
          actor.actorId,
          activatedByRole,
        ]
      );
      await this.appendEvent(client, {
        eventType: "reconciliation_revision_rolled_back",
        objectType: "reconciliation_revision",
        objectId: targetRevisionId,
        actor,
        payload: {
          activationId,
          idempotencyKey,
          canonicalObjectId: canonicalObject.id,
          restoredRevisionId: targetRevisionId,
          previousRevisionId: expectedActiveRevisionId,
          activatedByRole,
          rationale,
        },
      });
      return {
        revision: await loadReconciliationRevision(client, targetRevisionId),
        activation: await loadReconciliationActivation(client, activationId),
      };
    });
  }

  /**
   * Governed roll-forward to an exact existing revision. This appends an
   * activation only; it never copies, merges, or rewrites canonical content.
   */
  async reactivateReconciliationRevision(
    input: {
      objectType: string;
      objectKey: string;
      targetRevisionId: string;
      expectedActiveRevisionId: string;
      activatedByRole: string;
      rationale: string;
      idempotencyKey: string;
    },
    actorInput: ReferenceLifecycleActor
  ) {
    const actor = requireHuman(actorInput, "Reconciliation reactivation");
    const objectType = requireText(input.objectType, "objectType");
    const objectKey = requireText(input.objectKey, "objectKey");
    const targetRevisionId = requireUuid(
      input.targetRevisionId,
      "targetRevisionId"
    );
    const expectedActiveRevisionId = requireUuid(
      input.expectedActiveRevisionId,
      "expectedActiveRevisionId"
    );
    const activatedByRole = requireText(
      input.activatedByRole,
      "activatedByRole"
    );
    const rationale = requireText(input.rationale, "rationale");
    const idempotencyKey = requireText(
      input.idempotencyKey,
      "idempotencyKey"
    );

    return this.transaction(async (client) => {
      await this.lockReconciliationIdempotency(
        client,
        idempotencyKey
      );
      const priorActivation = await client.query<{
        id: string;
        activated_revision_id: string;
        activation_type: string;
        object_type: string;
        object_key: string;
        activated_by_actor_id: string;
        activated_by_role: string;
        previous_revision_id: string | null;
        rationale: string;
      }>(
        `SELECT activations.id, activations.activated_revision_id,
                activations.activation_type, objects.object_type,
                objects.object_key, activations.activated_by_actor_id,
                activations.activated_by_role,
                activations.previous_revision_id, activations.rationale
         FROM t2k_reference.reconciliation_activations AS activations
         INNER JOIN t2k_reference.reconciliation_objects AS objects
           ON objects.id = activations.canonical_object_id
         WHERE activations.idempotency_key = $1`,
        [idempotencyKey]
      );
      const prior = priorActivation.rows[0];
      if (prior) {
        if (
          prior.activation_type !== "reactivation" ||
          prior.activated_revision_id !== targetRevisionId ||
          prior.object_type !== objectType ||
          prior.object_key !== objectKey ||
          prior.activated_by_actor_id !== actor.actorId ||
          prior.activated_by_role !== activatedByRole ||
          prior.previous_revision_id !== expectedActiveRevisionId ||
          prior.rationale !== rationale
        ) {
          throw new ReferenceLifecycleConflictError(
            "idempotencyKey is already bound to a different reactivation."
          );
        }
        return {
          revision: await loadReconciliationRevision(
            client,
            prior.activated_revision_id
          ),
          activation: await loadReconciliationActivation(client, prior.id),
        };
      }

      const canonicalObject = await one<{
        id: string;
        active_revision_id: string | null;
        latest_activated_by_actor_id: string | null;
      }>(
        client,
        `SELECT objects.id, objects.active_revision_id,
                (
                  SELECT activations.activated_by_actor_id
                  FROM t2k_reference.reconciliation_activations AS activations
                  WHERE activations.canonical_object_id = objects.id
                  ORDER BY activations.sequence DESC
                  LIMIT 1
                ) AS latest_activated_by_actor_id
         FROM t2k_reference.reconciliation_objects AS objects
         WHERE objects.object_type = $1 AND objects.object_key = $2
         FOR UPDATE OF objects`,
        [objectType, objectKey],
        "Canonical reconciliation object not found."
      );
      if (canonicalObject.active_revision_id !== expectedActiveRevisionId) {
        throw new ReferenceLifecycleConflictError(
          "The reactivation is stale because the active revision changed."
        );
      }
      if (targetRevisionId === expectedActiveRevisionId) {
        throw new ReferenceLifecycleValidationError(
          "Reactivation target must differ from the active revision."
        );
      }
      const revisions = await client.query<{
        id: string;
        canonical_object_id: string;
        accepted_by_actor_id: string;
        proposed_by_actor_id: string;
        reviewed_by_actor_id: string;
      }>(
        `SELECT revisions.id, revisions.canonical_object_id,
                revisions.accepted_by_actor_id,
                proposals.proposed_by_actor_id,
                dispositions.reviewed_by_actor_id
         FROM t2k_reference.reconciliation_revisions AS revisions
         INNER JOIN t2k_reference.reconciliation_proposals AS proposals
           ON proposals.id = revisions.proposal_id
         INNER JOIN t2k_reference.reconciliation_dispositions AS dispositions
           ON dispositions.id = revisions.approval_disposition_id
         WHERE revisions.id = ANY($1::uuid[])`,
        [[targetRevisionId, expectedActiveRevisionId]]
      );
      const target = revisions.rows.find((row) => row.id === targetRevisionId);
      const current = revisions.rows.find(
        (row) => row.id === expectedActiveRevisionId
      );
      if (!target || !current) {
        throw new ReferenceLifecycleNotFoundError(
          "Reactivation target or active revision was not found."
        );
      }
      if (
        target.canonical_object_id !== canonicalObject.id ||
        current.canonical_object_id !== canonicalObject.id
      ) {
        throw new ReferenceLifecycleConflictError(
          "Reactivation revisions must belong to the requested object."
        );
      }
      for (const [priorActorId, message] of [
        [target.proposed_by_actor_id, "The target revision's proposer cannot reactivate it."],
        [target.reviewed_by_actor_id, "The target revision's reviewer cannot reactivate it."],
        [target.accepted_by_actor_id, "The target revision's accepter cannot reactivate it."],
        [current.proposed_by_actor_id, "The active revision's proposer cannot reactivate another revision."],
        [current.reviewed_by_actor_id, "The active revision's reviewer cannot reactivate another revision."],
        [current.accepted_by_actor_id, "The active revision's accepter cannot reactivate another revision."],
      ] as const) {
        requireDifferentActor(actor.actorId, priorActorId, message);
      }
      if (canonicalObject.latest_activated_by_actor_id) {
        requireDifferentActor(
          actor.actorId,
          canonicalObject.latest_activated_by_actor_id,
          "The latest activation actor cannot perform the reactivation."
        );
      }

      const objectUpdate = await client.query(
        `UPDATE t2k_reference.reconciliation_objects
         SET active_revision_id = $2, updated_at = NOW()
         WHERE id = $1 AND active_revision_id = $3
         RETURNING id`,
        [canonicalObject.id, targetRevisionId, expectedActiveRevisionId]
      );
      if (!objectUpdate.rows[0]) {
        throw new ReferenceLifecycleConflictError(
          "The reactivation lost a concurrent active-revision update."
        );
      }
      const activationId = randomUUID();
      await client.query(
        `INSERT INTO t2k_reference.reconciliation_activations (
           id, canonical_object_id, activated_revision_id,
           previous_revision_id, activation_type, source_proposal_id,
           approval_disposition_id, rationale, idempotency_key,
           activated_by_actor_type, activated_by_actor_id, activated_by_role
         ) VALUES ($1, $2, $3, $4, 'reactivation', NULL, NULL, $5, $6,
                   'human', $7, $8)`,
        [
          activationId,
          canonicalObject.id,
          targetRevisionId,
          expectedActiveRevisionId,
          rationale,
          idempotencyKey,
          actor.actorId,
          activatedByRole,
        ]
      );
      await this.appendEvent(client, {
        eventType: "reconciliation_revision_reactivated",
        objectType: "reconciliation_revision",
        objectId: targetRevisionId,
        actor,
        payload: {
          activationId,
          idempotencyKey,
          canonicalObjectId: canonicalObject.id,
          reactivatedRevisionId: targetRevisionId,
          previousRevisionId: expectedActiveRevisionId,
          activatedByRole,
          rationale,
        },
      });
      return {
        revision: await loadReconciliationRevision(client, targetRevisionId),
        activation: await loadReconciliationActivation(client, activationId),
      };
    });
  }

  async getReconciliationLineage(
    objectTypeInput: string,
    objectKeyInput: string
  ): Promise<ReferenceReconciliationLineageRecord | null> {
    const objectType = requireText(objectTypeInput, "objectType");
    const objectKey = requireText(objectKeyInput, "objectKey");
    return this.repeatableRead(async (client) => {
      const objectResult = await client.query(
        `SELECT *
         FROM t2k_reference.reconciliation_objects
         WHERE object_type = $1 AND object_key = $2`,
        [objectType, objectKey]
      );
      if (!objectResult.rows[0]) return null;
      const object = camelizeRow<ReferenceReconciliationObjectRecord>(
        objectResult.rows[0]
      );
      const proposalResult = await client.query(
        `SELECT proposals.*,
                COALESCE(
                  (
                    SELECT ARRAY_AGG(links.receipt_id ORDER BY links.position)
                    FROM t2k_reference.reconciliation_proposal_receipts AS links
                    WHERE links.proposal_id = proposals.id
                  ),
                  ARRAY[]::uuid[]
                ) AS execution_receipt_ids,
                COALESCE(
                  (
                    SELECT JSONB_AGG(
                      JSONB_BUILD_OBJECT(
                        'receiptId', links.receipt_id,
                        'receiptDigest', links.receipt_digest,
                        'receiptSnapshot', links.receipt_snapshot
                      ) ORDER BY links.position
                    )
                    FROM t2k_reference.reconciliation_proposal_receipts AS links
                    WHERE links.proposal_id = proposals.id
                  ),
                  '[]'::jsonb
                ) AS execution_receipts
         FROM t2k_reference.reconciliation_proposals AS proposals
         WHERE proposals.canonical_object_id = $1
         ORDER BY proposals.created_at, proposals.id`,
        [object.id]
      );
      const dispositionResult = await client.query(
        `SELECT dispositions.*
         FROM t2k_reference.reconciliation_dispositions AS dispositions
         INNER JOIN t2k_reference.reconciliation_proposals AS proposals
           ON proposals.id = dispositions.proposal_id
         WHERE proposals.canonical_object_id = $1
         ORDER BY dispositions.reviewed_at, dispositions.id`,
        [object.id]
      );
      const revisionResult = await client.query(
        `SELECT *
         FROM t2k_reference.reconciliation_revisions
         WHERE canonical_object_id = $1
         ORDER BY revision_number`,
        [object.id]
      );
      const activationResult = await client.query(
        `SELECT sequence::integer AS sequence, id, canonical_object_id,
                activated_revision_id, previous_revision_id, activation_type,
                source_proposal_id, approval_disposition_id, rationale,
                idempotency_key, activated_by_actor_type,
                activated_by_actor_id, activated_by_role, created_at
         FROM t2k_reference.reconciliation_activations
         WHERE canonical_object_id = $1
         ORDER BY sequence`,
        [object.id]
      );
      const revisions = revisionResult.rows.map((row) =>
        camelizeRow<ReferenceReconciliationRevisionRecord>(row)
      );
      return {
        object,
        activeRevision:
          revisions.find(
            (revision) => revision.id === object.activeRevisionId
          ) ?? null,
        proposals: proposalResult.rows.map((row) =>
          validateReconciliationProposalRecord(
            camelizeRow<ReferenceReconciliationProposalRecord>(row)
          )
        ),
        dispositions: dispositionResult.rows.map((row) =>
          camelizeRow<ReferenceReconciliationDispositionRecord>(row)
        ),
        revisions,
        activations: activationResult.rows.map((row) =>
          camelizeRow<ReferenceReconciliationActivationRecord>(row)
        ),
      };
    });
  }

  async verifyEventChain(anchor?: ReferenceEventChainAnchor): Promise<ReferenceEventChainVerification> {
    if (anchor && (!Number.isSafeInteger(anchor.eventCount) || anchor.eventCount < 0 ||
      !/^[0-9a-f]{64}$/.test(anchor.headHash))) {
      throw new ReferenceLifecycleValidationError("Event chain anchor requires a nonnegative eventCount and lowercase SHA-256 headHash.");
    }
    const anchorSnapshot = anchor ? { eventCount: anchor.eventCount, headHash: anchor.headHash } : undefined;
    const result = await this.pool.query(
      `SELECT *, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at
         FROM t2k_reference.lifecycle_events ORDER BY sequence ASC`
    );
    return verifyLifecycleEventRows(result.rows, anchorSnapshot);
  }

  /** Recompute stored bindings from one consistent application database snapshot. */
  async verifyFrozenArtifacts(): Promise<ReferenceFrozenArtifactVerification> {
    return this.repeatableRead(async (client) => {
      const [versions, contexts] = [await client.query(FROZEN_POLICY_SELECT), await client.query("SELECT * FROM t2k_reference.decision_contexts")];
      const policies = new Map(versions.rows.map(row => { const version = camelizeRow<FrozenPolicyRow>(row); return [version.id, version] as const; }));
      const invalidPolicyVersionIds = [...policies.values()].filter(policy => !policyBindingValid(policy)).map(policy => policy.id).sort(compareCanonicalStrings);
      const invalidPolicies = new Set(invalidPolicyVersionIds);
      const invalidContextIds = contexts.rows.map(row => camelizeRow<ReferenceDecisionContextRecord>(row)).filter(context => {
        const policy = policies.get(context.policyVersionId);
        return !policy || invalidPolicies.has(policy.id) || !contextBindingValid(context, policy);
      }).map(context => context.id).sort(compareCanonicalStrings);
      const episodes = await client.query<EpisodeAuditRow>(EPISODE_AUDIT_SQL);
      const authorizations = await client.query<AuthorizationAuditRow>(AUTHORIZATION_AUDIT_SQL);
      const observations = await client.query<ObservationAuditRow>(OBSERVATION_AUDIT_SQL);
      const sorted = (ids: string[]) => ids.sort(compareCanonicalStrings);
      const invalidEpisodeIds = sorted(episodes.rows.filter(row => !episodeBindingValid(row)).map(row => row.id as string));
      const legacyUnboundEpisodeEffectIds = sorted(episodes.rows.filter(row => episodeBindingValid(row) &&
        !Object.hasOwn(row.episode_receipts[0]!.payload, "externalEffect")).map(row => row.id as string));
      const invalidAuthorizationIds = sorted(authorizations.rows.filter(row => authorizationBindingStatus(row) === "invalid").map(row => row.id as string));
      const invalidObservationIds = sorted(observations.rows.filter(row => observationBindingStatus(row) === "invalid").map(row => row.id as string));
      const legacyUnboundAuthorizationIds = sorted(authorizations.rows.filter(row => authorizationBindingStatus(row) === "legacy_unbound").map(row => row.id as string));
      const legacyUnboundObservationIds = sorted(observations.rows.filter(row => observationBindingStatus(row) === "legacy_unbound").map(row => row.id as string));
      const history = await client.query(`SELECT *, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at
        FROM t2k_reference.lifecycle_events ORDER BY sequence ASC`);
      const eventChainValid = verifyLifecycleEventRows(history.rows).valid;
      const episodeIds = new Set(episodes.rows.map(row=>row.id));
      const orphanEpisodeEventIds = sorted(history.rows.filter(row=>row.object_type==="decision_episode" && row.event_type==="decision_episode_opened" && !episodeIds.has(row.object_id)).map(row=>row.id as string));
      const authorizationIds = new Set(authorizations.rows.map(row=>row.id)), observationIds = new Set(observations.rows.map(row=>row.id));
      const orphanAuthorizationEventIds = sorted(history.rows.filter(row=>row.object_type==="authorized_decision" && row.event_type==="decision_authorized" && !authorizationIds.has(row.object_id)).map(row=>row.id as string));
      const orphanObservationEventIds = sorted(history.rows.filter(row=>row.object_type==="episode_observation" && row.event_type==="episode_observation_recorded" && !observationIds.has(row.object_id)).map(row=>row.id as string));
      const valid = eventChainValid && [invalidPolicyVersionIds,invalidContextIds,invalidEpisodeIds,orphanEpisodeEventIds,invalidAuthorizationIds,invalidObservationIds,orphanAuthorizationEventIds,orphanObservationEventIds].every(ids=>ids.length===0);
      return { valid, policyVersionCount: policies.size, contextCount: contexts.rows.length, invalidPolicyVersionIds, invalidContextIds,
        episodeCount: episodes.rows.length, invalidEpisodeIds, orphanEpisodeEventIds, legacyUnboundEpisodeEffectIds,
        authorizationCount:authorizations.rows.length,observationCount:observations.rows.length,invalidAuthorizationIds,invalidObservationIds,
        legacyUnboundAuthorizationIds,legacyUnboundObservationIds,orphanAuthorizationEventIds,orphanObservationEventIds,eventChainValid,
        fullyBound:valid&&legacyUnboundEpisodeEffectIds.length===0&&legacyUnboundAuthorizationIds.length===0&&legacyUnboundObservationIds.length===0 };
    });
  }

  /** Page one policy's record collection. The caller must authorize the
   * policy scope independently. Continuation is an event-bounded membership
   * walk, not an as-of historical view of mutable row contents. */
  async snapshotPage(input:{
    policyKey:string;
    collection:ReferenceSnapshotPageCollection;
    limit?:number;
    cursor?:ReferenceSnapshotPageCursor;
  }, limits?:{maxRows:number;maxBytes:number}):Promise<ReferenceSnapshotPage> {
    const policyKey=requireText(input.policyKey,"policyKey");
    const collection=input.collection;
    if (policyKey.length>1024 || typeof collection!=="string" || !Object.hasOwn(pageSpecs,collection)) {
      throw new ReferenceLifecycleValidationError("A valid policyKey and supported snapshot collection are required.");
    }
    const bound = limits ? {...limits} : REFERENCE_SNAPSHOT_PAGE_LIMITS;
    if (!Number.isSafeInteger(bound.maxRows) || bound.maxRows<1 || bound.maxRows>REFERENCE_SNAPSHOT_PAGE_LIMITS.maxRows ||
        !Number.isSafeInteger(bound.maxBytes) || bound.maxBytes<1 || bound.maxBytes>REFERENCE_SNAPSHOT_PAGE_LIMITS.maxBytes) {
      throw new ReferenceLifecycleValidationError("Scoped snapshot limits may only tighten documented defaults.");
    }
    const limit=input.limit??Math.min(50,bound.maxRows);
    if (!Number.isSafeInteger(limit)||limit<1||limit>bound.maxRows) {
      throw new ReferenceLifecycleValidationError("Snapshot page limit is outside the configured row bound.");
    }
    const supplied=input.cursor;
    let cursor:ReferenceSnapshotPageCursor|undefined;
    if (supplied!==undefined) {
      if (!supplied||typeof supplied!=="object"||Array.isArray(supplied)||
          Object.keys(supplied).sort().join(",")!=="afterEventSequence,collection,policyId,throughEventSequence,version"||
          supplied.version!=="t2k.lifecycle-page.v1"||supplied.collection!==collection||
          !validPageSequence(supplied.afterEventSequence)||!validPageSequence(supplied.throughEventSequence)||
          BigInt(supplied.afterEventSequence)<1n||BigInt(supplied.afterEventSequence)>BigInt(supplied.throughEventSequence)) {
        throw new ReferenceLifecycleValidationError("Invalid scoped snapshot continuation cursor.");
      }
      cursor={...supplied,policyId:requireUuid(supplied.policyId,"cursor policyId")};
    }
    const spec=pageSpecs[collection];
    return this.repeatableRead(async client=>{
      const policy=await one<{id:string;policy_key:string}>(client,
        "SELECT id,policy_key FROM t2k_reference.reasoning_policies WHERE policy_key=$1",
        [policyKey],"Scoped snapshot policy not found.");
      const head=await client.query<{head:string}>("SELECT COALESCE(MAX(sequence),0)::text AS head FROM t2k_reference.lifecycle_events");
      const readAtEventSequence=head.rows[0]!.head;
      const throughEventSequence=cursor?.throughEventSequence??readAtEventSequence;
      const after=cursor?.afterEventSequence??"0";
      if (cursor && (cursor.policyId!==policy.id || BigInt(throughEventSequence)>BigInt(readAtEventSequence))) {
        throw new ReferenceLifecycleValidationError("Snapshot continuation does not belong to this policy or current event history.");
      }
      const scoped=`WITH scoped AS (${spec.scope}),
        creation AS (SELECT r.id, MIN(e.sequence) AS seq, COUNT(e.id) AS n
          FROM scoped r LEFT JOIN t2k_reference.lifecycle_events e ON (${spec.event}) GROUP BY r.id)`;
      // Refuse ambiguous/missing creation evidence rather than omit records
      // that cannot be included consistently in an event-bounded page.
      const integrity=await client.query<{invalid:boolean;anchor:boolean;duplicate_sequence:boolean}>(scoped+`
        SELECT EXISTS(SELECT 1 FROM creation WHERE n<>1) AS invalid,
          ($2::bigint=0 OR EXISTS(SELECT 1 FROM creation WHERE n=1 AND seq=$2::bigint)) AS anchor,
          EXISTS(SELECT 1 FROM creation WHERE n=1 GROUP BY seq HAVING count(*)>1) AS duplicate_sequence`,[policy.id,after]);
      if (integrity.rows[0]!.invalid || integrity.rows[0]!.duplicate_sequence) throw new ReferenceLifecycleConflictError(
        "Scoped snapshot requires exactly one unambiguous persisted creation event per record; incomplete historical evidence cannot be silently omitted.");
      if (!integrity.rows[0]!.anchor) throw new ReferenceLifecycleValidationError("Snapshot continuation does not anchor a record in this collection.");
      const pageSql=scoped+`, page AS (
        SELECT r.*, c.seq::text AS page_event_sequence FROM creation c
        JOIN t2k_reference.${spec.table} r ON r.id=c.id
        WHERE c.seq>$2::bigint AND c.seq<=$3::bigint
        ORDER BY c.seq LIMIT $4
      )`;
      const parameters=[policy.id,after,throughEventSequence,limit];
      // Look ahead on sequence IDs only, never materialize the next row's
      // content as part of this page's byte budget.
      const sized=await client.query<{bytes:string;more:boolean}>(pageSql+`
        SELECT COALESCE((SELECT SUM(octet_length(row_to_json(page)::text)) FROM page),0)::text AS bytes,
          (SELECT COUNT(*)>$4 FROM (SELECT seq FROM creation WHERE seq>$2::bigint AND seq<=$3::bigint
              ORDER BY seq LIMIT $5) AS lookahead) AS more`,[...parameters,limit+1]);
      if (Number(sized.rows[0]!.bytes)>bound.maxBytes) throw new ReferenceLifecycleValidationError(
        "Scoped snapshot page exceeds the byte bound; retry with a smaller page size. No partial rows returned.");
      const result=await client.query(pageSql+" SELECT * FROM page ORDER BY page_event_sequence::bigint",parameters);
      const more=sized.rows[0]!.more;
      const rows=result.rows.map(({page_event_sequence,...row})=>({
        eventSequence:String(page_event_sequence),
        record:camelizeRow<ReferenceSnapshotPage["rows"][number]["record"]>(row),
      }));
      const response:ReferenceSnapshotPage={
        scope:{policyKey:policy.policy_key,policyId:policy.id,collection},
        consistency:"event-bounded-membership-current-row-values",
        throughEventSequence,readAtEventSequence,rows,
        nextCursor:more?{version:"t2k.lifecycle-page.v1",policyId:policy.id,collection,throughEventSequence,
          afterEventSequence:rows[rows.length-1]!.eventSequence}:null
      };
      if (Buffer.byteLength(JSON.stringify(response,null,2),"utf8")>bound.maxBytes) throw new ReferenceLifecycleValidationError(
        "Scoped snapshot page exceeds the byte bound; retry with a smaller page size. No partial rows returned.");
      return response;
    });
  }

  async snapshot(limits?: { maxRows: number; maxBytes: number }): Promise<ReferenceLifecycleSnapshot> {
    const bound = limits ? { ...limits } : undefined;
    if (bound && (!Number.isSafeInteger(bound.maxRows) || bound.maxRows < 1 ||
        !Number.isSafeInteger(bound.maxBytes) || bound.maxBytes < 1)) {
      throw new ReferenceLifecycleValidationError("Snapshot limits must be positive safe integers.");
    }
    const tooLarge = () => new ReferenceLifecycleValidationError(
      "Lifecycle snapshot exceeds configured row or byte limits; no partial snapshot is returned. Use get_active_policy for a specific decision type or get_lifecycle_snapshot_page for a specific policy and collection with an authorized application."
    );
    return this.repeatableRead(async (client) => {
      if (bound) {
        // Count all rows the snapshot might materialize, including source
        // observations and assessments needed for reward aggregate verification.
        // Fixed table names, same repeatable-read snapshot, bounded scans.
        const tables = ["reasoning_policies","reasoning_policy_versions","decision_contexts","decision_episodes",
          "learning_candidates","policy_evaluations","policy_promotions","episode_observations",
          "reward_assessments","lifecycle_events"] as const;
        let rows = 0, bytes = 0;
        for (const table of tables) {
          const result = await client.query<{row_count:string;byte_count:string}>(
            `SELECT count(*)::text AS row_count, COALESCE(sum(octet_length(row_to_json(bounded)::text)),0)::text AS byte_count
             FROM (SELECT * FROM t2k_reference.${table} LIMIT $1) AS bounded`, [bound.maxRows-rows+1]);
          rows += Number(result.rows[0]!.row_count);
          bytes += Number(result.rows[0]!.byte_count);
          if (rows > bound.maxRows || bytes > bound.maxBytes) throw tooLarge();
        }
      }
      const policies = await client.query(
        "SELECT * FROM t2k_reference.reasoning_policies ORDER BY created_at"
      );
      const versions = await client.query(
        "SELECT * FROM t2k_reference.reasoning_policy_versions ORDER BY created_at"
      );
      const contexts = await client.query(
        "SELECT * FROM t2k_reference.decision_contexts ORDER BY created_at"
      );
      const episodes = await client.query(
        "SELECT * FROM t2k_reference.decision_episodes ORDER BY opened_at"
      );
      const candidates = await client.query(
        "SELECT * FROM t2k_reference.learning_candidates ORDER BY created_at"
      );
      const evaluations = await client.query(
        "SELECT * FROM t2k_reference.policy_evaluations ORDER BY created_at"
      );
      const promotions = await client.query(
        "SELECT * FROM t2k_reference.policy_promotions ORDER BY created_at"
      );
      const rewardRows = await client.query<{
        episode_id: string;
        policy_version_id: string;
        scalar_reward: number | null;
        evaluation_reward: number;
        lifecycle_status: string;
        reward_spec: RewardDimensionSpec[];
        reward_spec_hash: string;
        observation_set_hash: string;
        observations: RewardObservationBinding[];
      }>(
        `SELECT episodes.id AS episode_id, episodes.policy_version_id, assessments.scalar_reward, assessments.evaluation_reward,
                assessments.lifecycle_status, versions.reward_spec,
                assessments.reward_spec_hash, assessments.observation_set_hash,
                ${observationBindingsSql(false)} AS observations
         FROM t2k_reference.decision_episodes AS episodes
         INNER JOIN t2k_reference.reasoning_policy_versions AS versions
           ON versions.id = episodes.policy_version_id
         INNER JOIN LATERAL (
           SELECT scalar_reward, evaluation_reward, lifecycle_status, observation_set_hash,
                  reward_spec_hash
           FROM t2k_reference.reward_assessments
           WHERE decision_episode_id = episodes.id
           ORDER BY assessed_at DESC, id DESC
           LIMIT 1
         ) AS assessments ON TRUE
         WHERE episodes.lifecycle_status = 'closed'
           AND versions.learning_mode = episodes.learning_mode
           AND episodes.learning_contract->>'mode' = versions.learning_mode
           AND episodes.learning_contract->'rewardSpec' = versions.reward_spec
           AND assessments.lifecycle_status IN ('complete', 'guardrail_violation')
           AND assessments.evaluation_reward IS NOT NULL
           AND assessments.observation_set_hash IS NOT NULL`
      );
      const eventRows = await client.query(
        `SELECT *, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at
         FROM t2k_reference.lifecycle_events ORDER BY sequence ASC`
      );
      const compatibleRewards = rewardRows.rows.filter(row=>compatibleObservationSet(row.reward_spec,row.observations,row));
      const recordedByEpisode = new Map(compatibleRewards.map(row=>[row.episode_id,row]));
      const rewardEvidence = episodes.rows.filter(row=>row.lifecycle_status==="closed").map((row):ReferenceRewardEvidenceSample=>{
        const assessment=recordedByEpisode.get(row.id);
        if (assessment?.lifecycle_status==="complete" && typeof assessment.scalar_reward==="number" &&
            Number.isFinite(assessment.scalar_reward) && assessment.scalar_reward>=-1 && assessment.scalar_reward<=1 &&
            assessment.scalar_reward===assessment.evaluation_reward) {
          return {policyVersionId:row.policy_version_id,status:"complete",scalarReward:assessment.scalar_reward,evaluationReward:assessment.evaluation_reward};
        }
        if (assessment?.lifecycle_status==="guardrail_violation") {
          // Preserve the recorded categorical breach even if the stored
          // utility is inconsistent; do not silently substitute a penalty.
          return {policyVersionId:row.policy_version_id,status:"guardrail_violation",scalarReward:null,
            evaluationReward:assessment.scalar_reward===null && assessment.evaluation_reward===-1?-1:null};
        }
        // Missing, incompatible or malformed assessment is not a zero reward
        // or proof that no guardrail occurred. Keep it in the denominator.
        return {policyVersionId:row.policy_version_id,status:"unknown",scalarReward:null,evaluationReward:null};
      });
      const snapshot = {
        schemaVersion: REFERENCE_LIFECYCLE_SCHEMA_VERSION,
        policies: policies.rows.map((row) =>
          camelizeRow<ReferencePolicyRecord>(row)
        ),
        policyVersions: versions.rows.map((row) =>
          camelizeRow<ReferencePolicyVersionRecord>(row)
        ),
        contexts: contexts.rows.map((row) =>
          camelizeRow<ReferenceDecisionContextRecord>(row)
        ),
        episodes: episodes.rows.map((row) =>
          camelizeRow<ReferenceEpisodeRecord>(row)
        ),
        candidates: candidates.rows.map((row) =>
          camelizeRow<ReferenceLearningCandidateRecord>(row)
        ),
        evaluations: evaluations.rows.map((row) =>
          camelizeRow<ReferencePolicyEvaluationRecord>(row)
        ),
        promotions: promotions.rows.map((row) =>
          camelizeRow<ReferencePolicyPromotionRecord>(row)
        ),
        rewardAggregates: aggregatePolicyRewards(
          compatibleRewards.map((row) => ({
              policyVersionId: row.policy_version_id,
              scalarReward: row.evaluation_reward,
              guardrailViolation: row.lifecycle_status === "guardrail_violation",
            }))
        ),
        rewardEvidenceSummaries: summarizeReferenceRewardEvidence(rewardEvidence),
        eventChain: verifyLifecycleEventRows(eventRows.rows),
      };
      if (bound && Buffer.byteLength(JSON.stringify(snapshot,null,2),"utf8") > bound.maxBytes) throw tooLarge();
      return snapshot;
    });
  }
}

export {
  REFERENCE_LIFECYCLE_SCHEMA_SQL,
  REFERENCE_LIFECYCLE_SCHEMA_VERSION,
};
