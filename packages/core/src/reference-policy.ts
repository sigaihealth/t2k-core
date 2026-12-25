import { canonicalJson, compareCanonicalStrings } from "./compiler.js";
import { unloggedChanceWarning } from "./reference-replay-warnings.js";
import { REFERENCE_GUARDRAIL_EVALUATION_PENALTY } from "./reference-reward.js";
import {
  DECISION_LEARNING_MODES,
  type DecisionLearningMode,
  type JsonObject,
  type JsonValue,
} from "./types.js";

export const REFERENCE_POLICY_OPERATORS = [
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "contains",
  "exists",
] as const;

export type ReferencePolicyOperator = (typeof REFERENCE_POLICY_OPERATORS)[number];

export interface ReferencePolicyCondition {
  path: string;
  operator: ReferencePolicyOperator;
  value?: JsonValue;
}

export interface ReferencePolicyRule {
  all: ReferencePolicyCondition[];
  action: string;
}

export interface ReferencePolicySpecification {
  rules: ReferencePolicyRule[];
  defaultAction: string;
  evaluation: {
    minimumEpisodes: number;
    minimumImprovement: number;
    confidenceZ: number;
    minimumCoverage: number;
  };
}

export interface ReferenceReplayEpisode {
  episodeId: string;
  state: JsonObject;
  loggedAction: string;
  scalarReward: number;
  learningMode: DecisionLearningMode;
  behaviorProbability: number | null;
  guardrailViolation: boolean;
}

export interface ReferencePolicyEstimate {
  estimatedReward: number;
  standardError: number;
  confidenceLower: number;
  confidenceUpper: number;
  matchingEpisodes: number;
  coverage: number;
  guardrailViolations: number;
}

/** Logged support within a slice with the same baseline→challenger action change.
 * Pair coverage is empirical overlap, not proof of exchangeability or positivity in every state. */
export interface ReferenceChangedActionSupport {
  baselineAction: string;
  candidateAction: string;
  episodeCount: number;
  baselineMatchingEpisodes: number;
  candidateMatchingEpisodes: number;
  baselineCoverage: number;
  candidateCoverage: number;
  sufficient: boolean;
}

export interface ReferenceReplayResult {
  method: "inverse_propensity_score";
  sampleSize: number;
  minimumEpisodes: number;
  minimumCoverage: number;
  statisticallyWeak: boolean;
  candidate: ReferencePolicyEstimate;
  baseline: ReferencePolicyEstimate;
  estimatedImprovement: number;
  improvementStandardError: number;
  improvementConfidenceLower: number;
  improvementConfidenceUpper: number;
  actionChanges: number;
  changedActionSupport: ReferenceChangedActionSupport[];
  status: "passed" | "failed" | "needs_review";
  warnings: string[];
  episodeResults: Array<{
    episodeId: string;
    loggedAction: string;
    candidateAction: string;
    baselineAction: string;
    scalarReward: number;
    behaviorProbability: number;
    guardrailViolation: boolean;
  }>;
}

export interface PolicyRewardAggregate {
  policyVersionId: string;
  episodeCount: number;
  meanReward: number;
  standardError: number;
  confidenceLower: number;
  confidenceUpper: number;
  guardrailViolations: number;
}

export class ReferencePolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReferencePolicyError";
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function assertOnlyKeys(
  value: Record<string, unknown>,
  allowed: string[],
  label: string
) {
  const unexpected = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unexpected.length > 0) {
    throw new ReferencePolicyError(
      `${label} contains unsupported fields: ${unexpected.join(", ")}.`
    );
  }
}

function requireAction(value: unknown, label: string) {
  if (typeof value !== "string" || !value.trim()) {
    throw new ReferencePolicyError(`${label} must be a non-empty action string.`);
  }
  return value.trim();
}

function optionalFiniteNumber(
  value: unknown,
  label: string,
  fallback: number,
  options?: { minimum?: number; maximum?: number; integer?: boolean }
) {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ReferencePolicyError(`${label} must be a finite number.`);
  }
  if (options?.integer && !Number.isInteger(value)) {
    throw new ReferencePolicyError(`${label} must be an integer.`);
  }
  if (options?.minimum !== undefined && value < options.minimum) {
    throw new ReferencePolicyError(
      `${label} must be at least ${options.minimum}.`
    );
  }
  if (options?.maximum !== undefined && value > options.maximum) {
    throw new ReferencePolicyError(
      `${label} must be at most ${options.maximum}.`
    );
  }
  return value;
}

/** Parse the executable subset of a reasoning policy specification. */
export function parseReferencePolicySpecification(
  specification: JsonObject
): ReferencePolicySpecification {
  const raw = specification.referencePolicy;
  if (!isObject(raw)) {
    throw new ReferencePolicyError(
      "specification.referencePolicy is required for computed replay evaluation."
    );
  }
  assertOnlyKeys(raw, ["rules", "defaultAction", "evaluation"], "referencePolicy");
  if (!Array.isArray(raw.rules)) {
    throw new ReferencePolicyError("referencePolicy.rules must be an array.");
  }
  const rules = raw.rules.map((item, ruleIndex): ReferencePolicyRule => {
    if (!isObject(item) || !Array.isArray(item.all)) {
      throw new ReferencePolicyError(
        `referencePolicy.rules[${ruleIndex}].all must be an array.`
      );
    }
    assertOnlyKeys(item, ["all", "action"], `referencePolicy.rules[${ruleIndex}]`);
    const all = item.all.map((condition, conditionIndex): ReferencePolicyCondition => {
      if (!isObject(condition)) {
        throw new ReferencePolicyError(
          `referencePolicy.rules[${ruleIndex}].all[${conditionIndex}] must be an object.`
        );
      }
      assertOnlyKeys(
        condition,
        ["path", "operator", "value"],
        `referencePolicy.rules[${ruleIndex}].all[${conditionIndex}]`
      );
      const path = typeof condition.path === "string" ? condition.path.trim() : "";
      const operator = condition.operator;
      if (!path) {
        throw new ReferencePolicyError(
          `referencePolicy.rules[${ruleIndex}].all[${conditionIndex}].path is required.`
        );
      }
      if (
        path.split(".").some((segment) =>
          ["__proto__", "prototype", "constructor"].includes(segment)
        )
      ) {
        throw new ReferencePolicyError(
          `referencePolicy.rules[${ruleIndex}].all[${conditionIndex}].path is unsafe.`
        );
      }
      if (
        typeof operator !== "string" ||
        !REFERENCE_POLICY_OPERATORS.includes(operator as ReferencePolicyOperator)
      ) {
        throw new ReferencePolicyError(
          `referencePolicy.rules[${ruleIndex}].all[${conditionIndex}].operator is unsupported.`
        );
      }
      if (operator !== "exists" && condition.value === undefined) {
        throw new ReferencePolicyError(
          `referencePolicy.rules[${ruleIndex}].all[${conditionIndex}].value is required.`
        );
      }
      if (
        operator === "exists" &&
        condition.value !== undefined &&
        typeof condition.value !== "boolean"
      ) {
        throw new ReferencePolicyError(
          `referencePolicy.rules[${ruleIndex}].all[${conditionIndex}].value must be boolean for exists.`
        );
      }
      return {
        path,
        operator: operator as ReferencePolicyOperator,
        ...(condition.value === undefined ? {} : { value: condition.value as JsonValue }),
      };
    });
    return {
      all,
      action: requireAction(item.action, `referencePolicy.rules[${ruleIndex}].action`),
    };
  });
  if (raw.evaluation !== undefined && !isObject(raw.evaluation)) {
    throw new ReferencePolicyError("referencePolicy.evaluation must be an object.");
  }
  const evaluation = isObject(raw.evaluation) ? raw.evaluation : {};
  assertOnlyKeys(
    evaluation,
    ["minimumEpisodes", "minimumImprovement", "confidenceZ", "minimumCoverage"],
    "referencePolicy.evaluation"
  );
  const minimumEpisodes = optionalFiniteNumber(
    evaluation.minimumEpisodes,
    "referencePolicy.evaluation.minimumEpisodes",
    20,
    { minimum: 1, integer: true }
  );
  const minimumImprovement = optionalFiniteNumber(
    evaluation.minimumImprovement,
    "referencePolicy.evaluation.minimumImprovement",
    0
  );
  const confidenceZ = optionalFiniteNumber(
    evaluation.confidenceZ,
    "referencePolicy.evaluation.confidenceZ",
    1.96,
    { minimum: Number.EPSILON }
  );
  const minimumCoverage = optionalFiniteNumber(
    evaluation.minimumCoverage,
    "referencePolicy.evaluation.minimumCoverage",
    0.2,
    { minimum: Number.EPSILON, maximum: 1 }
  );

  return {
    rules,
    defaultAction: requireAction(raw.defaultAction, "referencePolicy.defaultAction"),
    evaluation: {
      minimumEpisodes,
      minimumImprovement,
      confidenceZ,
      minimumCoverage,
    },
  };
}

function valueAtPath(value: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((current, segment) => {
    if (Array.isArray(current) && /^\d+$/.test(segment)) {
      const index = Number(segment);
      return Object.hasOwn(current, index) ? current[index] : undefined;
    }
    if (isObject(current)) {
      return Object.hasOwn(current, segment) ? current[segment] : undefined;
    }
    return undefined;
  }, value);
}

function equivalent(left: unknown, right: unknown) {
  if (left === right) return true;
  if (
    (Array.isArray(left) || isObject(left)) &&
    (Array.isArray(right) || isObject(right))
  ) {
    return canonicalJson(left) === canonicalJson(right);
  }
  return false;
}

function conditionMatches(state: JsonObject, condition: ReferencePolicyCondition) {
  const actual = valueAtPath(state, condition.path);
  const expected = condition.value;
  switch (condition.operator) {
    case "eq":
      return equivalent(actual, expected);
    case "neq":
      return !equivalent(actual, expected);
    case "gt":
      return typeof actual === "number" && typeof expected === "number" && actual > expected;
    case "gte":
      return typeof actual === "number" && typeof expected === "number" && actual >= expected;
    case "lt":
      return typeof actual === "number" && typeof expected === "number" && actual < expected;
    case "lte":
      return typeof actual === "number" && typeof expected === "number" && actual <= expected;
    case "in":
      return Array.isArray(expected) && expected.some((item) => equivalent(actual, item));
    case "contains":
      return Array.isArray(actual) && actual.some((item) => equivalent(item, expected));
    case "exists":
      return expected === false ? actual === undefined : actual !== undefined;
  }
}

export function evaluateReferencePolicy(
  specification: JsonObject | ReferencePolicySpecification,
  state: JsonObject
) {
  const policy = "referencePolicy" in specification
    ? parseReferencePolicySpecification(specification as JsonObject)
    : (specification as ReferencePolicySpecification);
  return (
    policy.rules.find((rule) =>
      rule.all.every((condition) => conditionMatches(state, condition))
    )?.action ?? policy.defaultAction
  );
}

function mean(values: number[]) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function standardError(values: number[]) {
  if (values.length <= 1) return 0;
  const average = mean(values);
  const variance =
    values.reduce((total, value) => total + (value - average) ** 2, 0) /
    (values.length - 1);
  return Math.sqrt(variance / values.length);
}

function replayContributions(
  actions: string[],
  episodes: Array<ReferenceReplayEpisode & { probability: number }>
) {
  return episodes.map((episode, index) =>
    actions[index] === episode.loggedAction
      ? episode.scalarReward / episode.probability
      : 0
  );
}

function estimate(
  actions: string[],
  episodes: Array<ReferenceReplayEpisode & { probability: number }>,
  confidenceZ: number
): ReferencePolicyEstimate {
  const contributions = replayContributions(actions, episodes);
  const estimatedReward = mean(contributions);
  const estimateStandardError = standardError(contributions);
  const matchingEpisodes = actions.filter(
    (action, index) => action === episodes[index]?.loggedAction
  ).length;
  const guardrailViolations = actions.filter(
    (action, index) =>
      action === episodes[index]?.loggedAction && episodes[index]?.guardrailViolation
  ).length;
  return {
    estimatedReward,
    standardError: estimateStandardError,
    confidenceLower: estimatedReward - confidenceZ * estimateStandardError,
    confidenceUpper: estimatedReward + confidenceZ * estimateStandardError,
    matchingEpisodes,
    coverage: matchingEpisodes / episodes.length,
    guardrailViolations,
  };
}

// The total-policy coverage gate can be satisfied solely by unchanged actions.
// Evaluate both logged alternatives inside each changed-action pair instead.
// A minimum of two observed matches per side prevents a single observation
// from being mistaken for a stable comparison; no statistical sufficiency is claimed.
function changedActionSupportFor(
  candidate: string[],
  baseline: string[],
  episodes: ReferenceReplayEpisode[],
  minimumCoverage: number
): ReferenceChangedActionSupport[] {
  const slices = new Map<string, ReferenceChangedActionSupport>();
  for (let i = 0; i < episodes.length; i++) {
    const candidateAction = candidate[i]!;
    const baselineAction = baseline[i]!;
    if (candidateAction === baselineAction) continue;
    const key = JSON.stringify([baselineAction, candidateAction]);
    const slice = slices.get(key) ?? {
      baselineAction, candidateAction, episodeCount: 0,
      baselineMatchingEpisodes: 0, candidateMatchingEpisodes: 0,
      baselineCoverage: 0, candidateCoverage: 0, sufficient: false,
    };
    slice.episodeCount++;
    if (episodes[i]!.loggedAction === baselineAction) slice.baselineMatchingEpisodes++;
    if (episodes[i]!.loggedAction === candidateAction) slice.candidateMatchingEpisodes++;
    slices.set(key, slice);
  }
  return [...slices.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, slice]) => {
    const baselineCoverage = slice.baselineMatchingEpisodes / slice.episodeCount;
    const candidateCoverage = slice.candidateMatchingEpisodes / slice.episodeCount;
    return { ...slice, baselineCoverage, candidateCoverage,
      sufficient: slice.baselineMatchingEpisodes >= 2 && slice.candidateMatchingEpisodes >= 2 &&
        baselineCoverage >= minimumCoverage && candidateCoverage >= minimumCoverage,
    };
  });
}

/** Compute a deterministic held-out replay comparison; no caller-supplied verdict is accepted. */
export function evaluateReferenceReplay(input: {
  candidateSpecification: JsonObject;
  baselineSpecification: JsonObject;
  episodes: ReferenceReplayEpisode[];
}): ReferenceReplayResult {
  const candidate = parseReferencePolicySpecification(input.candidateSpecification);
  const baseline = parseReferencePolicySpecification(input.baselineSpecification);
  if (!Array.isArray(input.episodes) || input.episodes.length === 0) {
    throw new ReferencePolicyError("Computed replay requires at least one held-out episode.");
  }
  const warnings: string[] = [];
  const episodeIdentities = new Map<string, string>();
  const episodes = input.episodes.map((episode, index) => {
    if (!episode || typeof episode !== "object" || Array.isArray(episode)) {
      throw new ReferencePolicyError(
        `Replay episode ${index + 1} must be an object.`
      );
    }
    const episodeId =
      typeof episode.episodeId === "string" ? episode.episodeId.trim() : "";
    if (!episodeId) {
      throw new ReferencePolicyError("Every replay episode requires a nonblank episode ID.");
    }
    const episodeHash = canonicalJson({ ...episode, episodeId });
    const existingEpisodeHash = episodeIdentities.get(episodeId);
    if (existingEpisodeHash !== undefined) {
      throw new ReferencePolicyError(
        existingEpisodeHash === episodeHash
          ? `Replay episode ID ${episodeId} is duplicated.`
          : `Replay episode ID ${episodeId} identifies conflicting episode evidence.`
      );
    }
    episodeIdentities.set(episodeId, episodeHash);
    if (typeof episode.loggedAction !== "string" || !episode.loggedAction.trim() || typeof episode.guardrailViolation !== "boolean") {
      throw new ReferencePolicyError(`Episode ${episodeId} requires a logged action and explicit guardrail status.`);
    }
    if (!Number.isFinite(episode.scalarReward)) {
      throw new ReferencePolicyError(
        `Episode ${episode.episodeId} does not have a finite scalar reward.`
      );
    }
    if (!DECISION_LEARNING_MODES.includes(episode.learningMode)) {
      throw new ReferencePolicyError(
        `Episode ${episode.episodeId} has an invalid learning mode.`
      );
    }
    if (
      (episode.learningMode === "contextual_bandit" ||
        episode.learningMode === "sequential_rl") &&
      (!Object.hasOwn(episode, "behaviorProbability") ||
        episode.behaviorProbability == null)
    ) {
      throw new ReferencePolicyError(
        `Episode ${episode.episodeId} requires a behavior probability in (0, 1].`
      );
    }
    const probability = episode.behaviorProbability ?? 1;
    if (!Number.isFinite(probability) || probability <= 0 || probability > 1) {
      throw new ReferencePolicyError(
        `Episode ${episode.episodeId} has an invalid behavior probability.`
      );
    }
    return { ...episode, episodeId, probability };
  });
  const candidateActions = episodes.map((episode) =>
    evaluateReferencePolicy(candidate, episode.state)
  );
  const baselineActions = episodes.map((episode) =>
    evaluateReferencePolicy(baseline, episode.state)
  );
  const confidenceZ = Math.max(baseline.evaluation.confidenceZ, candidate.evaluation.confidenceZ);
  const candidateEstimate = estimate(candidateActions, episodes, confidenceZ);
  const baselineEstimate = estimate(baselineActions, episodes, confidenceZ);
  const estimatedImprovement =
    candidateEstimate.estimatedReward - baselineEstimate.estimatedReward;
  const candidateContributions = replayContributions(candidateActions, episodes);
  const baselineContributions = replayContributions(baselineActions, episodes);
  const improvementContributions = candidateContributions.map(
    (value, index) => value - (baselineContributions[index] ?? 0)
  );
  const improvementStandardError = standardError(improvementContributions);
  const improvementConfidenceLower =
    estimatedImprovement - confidenceZ * improvementStandardError;
  const improvementConfidenceUpper =
    estimatedImprovement + confidenceZ * improvementStandardError;
  const minimumEpisodes = Math.max(baseline.evaluation.minimumEpisodes, candidate.evaluation.minimumEpisodes);
  const minimumCoverage = Math.max(baseline.evaluation.minimumCoverage, candidate.evaluation.minimumCoverage);
  const minimumImprovement = Math.max(baseline.evaluation.minimumImprovement, candidate.evaluation.minimumImprovement);
  if (minimumEpisodes !== candidate.evaluation.minimumEpisodes || minimumCoverage !== candidate.evaluation.minimumCoverage ||
      confidenceZ !== candidate.evaluation.confidenceZ || minimumImprovement !== candidate.evaluation.minimumImprovement) {
    warnings.push(`Baseline evaluation gates cannot be weakened: effective minimumEpisodes=${minimumEpisodes}, minimumCoverage=${minimumCoverage}, confidenceZ=${confidenceZ}, minimumImprovement=${minimumImprovement}.`);
  }
  const statisticallyWeak = episodes.length < Math.max(minimumEpisodes, 20);
  if (episodes.length < 20) {
    warnings.push(
      "Fewer than 20 held-out episodes: treat this estimate as directional evidence, not statistical generalization; this sample cannot authorize promotion."
    );
  }
  const coverageInsufficient =
    candidateEstimate.coverage < minimumCoverage ||
    baselineEstimate.coverage < minimumCoverage;
  if (coverageInsufficient) {
    warnings.push(
      `Replay coverage is below the ${(minimumCoverage * 100).toFixed(0)}% policy threshold; the logged policy does not support promotion.`
    );
  }
  const changedActionSupport = changedActionSupportFor(
    candidateActions, baselineActions, episodes, minimumCoverage
  );
  const changedSupportInsufficient = changedActionSupport.some((slice) => !slice.sufficient);
  if (changedSupportInsufficient) {
    warnings.push(
      "At least one changed-action pair lacks logged support for both alternatives (two matches per side and the policy coverage threshold); unmatched IPS zero contributions are not observed outcomes and do not support promotion."
    );
  }
  // Inverse-propensity weights compare two actions only where the logged one was drawn by chance and that chance is
  // known. A certain action says nothing about its alternative, and a missing chance was counted as 1 above.
  const changedEpisodes = episodes.filter((_episode, index) => candidateActions[index] !== baselineActions[index]);
  const unloggedChances = changedEpisodes.filter((episode) => episode.probability === 1).length;
  if (unloggedChances > 0) {
    warnings.push(unloggedChanceWarning(unloggedChances, changedEpisodes.length));
  }
  if (![candidateEstimate.estimatedReward, candidateEstimate.standardError, candidateEstimate.confidenceLower,
        candidateEstimate.confidenceUpper, baselineEstimate.estimatedReward, baselineEstimate.standardError,
        baselineEstimate.confidenceLower, baselineEstimate.confidenceUpper, estimatedImprovement,
        improvementStandardError, improvementConfidenceLower, improvementConfidenceUpper].every(Number.isFinite)) {
    throw new ReferencePolicyError("Replay reward or confidence statistics are not finite; review probability and reward evidence.");
  }
  let status: ReferenceReplayResult["status"] = "needs_review";
  if (candidateEstimate.guardrailViolations > 0) {
    status = "failed";
  } else if (coverageInsufficient || changedSupportInsufficient || unloggedChances > 0) {
    status = "needs_review";
  } else if (episodes.length >= minimumEpisodes) {
    if (changedActionSupport.length === 0) {
      status = "failed";
      warnings.push("The challenger produced no action changes on the held-out set; replay provides no evidence for promotion.");
    } else if (
      improvementConfidenceUpper < minimumImprovement ||
      estimatedImprovement <= minimumImprovement
    ) {
      status = "failed";
    } else if (
      improvementConfidenceLower > minimumImprovement
    ) {
      // A permissive declared minimum may support diagnostics, but evidence
      // the runtime itself labels statistically weak cannot pass promotion.
      if (!statisticallyWeak) status = "passed";
    } else {
      warnings.push(
        "The paired improvement interval crosses the promotion threshold; independent review is required."
      );
    }
  }

  return {
    method: "inverse_propensity_score",
    sampleSize: episodes.length,
    minimumEpisodes,
    minimumCoverage,
    statisticallyWeak,
    candidate: candidateEstimate,
    baseline: baselineEstimate,
    estimatedImprovement,
    improvementStandardError,
    improvementConfidenceLower,
    improvementConfidenceUpper,
    actionChanges: changedEpisodes.length,
    changedActionSupport,
    status,
    warnings,
    episodeResults: episodes.map((episode, index) => ({
      episodeId: episode.episodeId,
      loggedAction: episode.loggedAction,
      candidateAction: candidateActions[index] ?? "",
      baselineAction: baselineActions[index] ?? "",
      scalarReward: episode.scalarReward,
      behaviorProbability: episode.probability,
      guardrailViolation: episode.guardrailViolation,
    })),
  };
}

export function aggregatePolicyRewards(
  samples: Array<{
    policyVersionId: string;
    scalarReward: number;
    guardrailViolation: boolean;
  }>,
  confidenceZ = 1.96
): PolicyRewardAggregate[] {
  const grouped = new Map<string, typeof samples>();
  for (const sample of samples) {
    if (!Number.isFinite(sample.scalarReward)) continue;
    const values = grouped.get(sample.policyVersionId) ?? [];
    values.push(sample);
    grouped.set(sample.policyVersionId, values);
  }
  return Array.from(grouped, ([policyVersionId, values]) => {
    const rewards = values.map((item) => item.scalarReward);
    const meanReward = mean(rewards);
    const variance =
      rewards.length > 1
        ? rewards.reduce((total, value) => total + (value - meanReward) ** 2, 0) /
          (rewards.length - 1)
        : 0;
    const standardError = Math.sqrt(variance / rewards.length);
    return {
      policyVersionId,
      episodeCount: rewards.length,
      meanReward,
      standardError,
      confidenceLower: meanReward - confidenceZ * standardError,
      confidenceUpper: meanReward + confidenceZ * standardError,
      guardrailViolations: values.filter((item) => item.guardrailViolation).length,
    };
  }).sort((left, right) =>
    compareCanonicalStrings(left.policyVersionId, right.policyVersionId)
  );
}

/** Versioned reporting contract; does not reinterpret prior persisted v1 replay
 * receipts or their diagnostic IPS statistics. No inferential confidence
 * interval is asserted from ordinary logged outcomes. */
export const REFERENCE_REWARD_REPORT_PROFILE = "t2k.reference-reward-report.v1" as const;
export interface ReferenceRewardEvidenceSample {
  policyVersionId: string;
  status: "complete" | "guardrail_violation" | "unknown";
  /** Observed scalar outcome. A categorical violation has no scalar reward. */
  scalarReward: number | null;
  /** Explicit policy evaluation utility, not an observed reward. */
  evaluationReward: number | null;
}
export interface ReferenceRewardEvidenceSummary {
  profile: typeof REFERENCE_REWARD_REPORT_PROFILE;
  policyVersionId: string;
  episodeCount: number;
  observedRewardCount: number;
  guardrailViolationCount: number;
  unknownOutcomeCount: number;
  evaluationUtilityCount: number;
  unknownUtilityCount: number;
  observedRewardMean: number | null;
  penalizedEvaluationUtilityMean: number | null;
  confidenceInterval: null;
  intervalStatus: "insufficient_observed_samples" | "zero_dispersion" | "sampling_assumptions_unverified";
  authorization: "not_authorized";
}
function intervalStatus(values: number[]): ReferenceRewardEvidenceSummary["intervalStatus"] {
  if (values.length < 20) return "insufficient_observed_samples";
  return values.every(value=>value===values[0]) ? "zero_dispersion" : "sampling_assumptions_unverified";
}
const safeReportMean = (values:number[]) => values.length ? mean(values) : null;
function reportNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= -1 && value <= 1;
}
export function summarizeReferenceRewardEvidence(samples: ReferenceRewardEvidenceSample[]): ReferenceRewardEvidenceSummary[] {
  const grouped = new Map<string,ReferenceRewardEvidenceSample[]>();
  for (const sample of samples) {
    if (!sample || typeof sample.policyVersionId!=="string" || !sample.policyVersionId.trim() ||
        (sample.status==="complete" ? !reportNumber(sample.scalarReward) || sample.evaluationReward!==sample.scalarReward
          : sample.status==="guardrail_violation" ? sample.scalarReward!==null || (sample.evaluationReward!==null && sample.evaluationReward!==REFERENCE_GUARDRAIL_EVALUATION_PENALTY)
          : sample.status==="unknown" ? sample.scalarReward!==null || sample.evaluationReward!==null : true)) {
      throw new ReferencePolicyError("Reward reporting requires exact observed, guardrail penalty, or unknown evidence.");
    }
    const list=grouped.get(sample.policyVersionId)??[]; list.push(sample); grouped.set(sample.policyVersionId,list);
  }
  return Array.from(grouped,([policyVersionId,rows])=>{
    const observed=rows.filter(row=>row.status==="complete").map(row=>row.scalarReward!);
    const utility=rows.flatMap(row=>row.evaluationReward===null?[]:[row.evaluationReward]);
    return {profile:REFERENCE_REWARD_REPORT_PROFILE,policyVersionId,episodeCount:rows.length,observedRewardCount:observed.length,
      guardrailViolationCount:rows.filter(row=>row.status==="guardrail_violation").length,
      unknownOutcomeCount:rows.filter(row=>row.status==="unknown").length,
      evaluationUtilityCount:utility.length,unknownUtilityCount:rows.length-utility.length,
      observedRewardMean:safeReportMean(observed),penalizedEvaluationUtilityMean:safeReportMean(utility),
      confidenceInterval:null,intervalStatus:intervalStatus(observed),authorization:"not_authorized" as const};
  }).sort((a,b)=>compareCanonicalStrings(a.policyVersionId,b.policyVersionId));
}
/** Make v1 IPS placeholders and categorical failures explicit for display.
 * A nonmatching action contributes a mathematical zero, not an observed
 * outcome. A matched violation never counts as a normal observed reward. */
export function summarizeReferenceReplayEvidence(replay: ReferenceReplayResult) {
  if (!Array.isArray(replay.episodeResults)||replay.episodeResults.length!==replay.sampleSize||replay.sampleSize<1) {
    throw new ReferencePolicyError("Replay reporting requires exact episode evidence.");
  }
  function side(action:"candidateAction"|"baselineAction") {
    const matched = replay.episodeResults.filter(row=>row[action]===row.loggedAction);
    const observed = matched.filter(row=>!row.guardrailViolation).map(row=>row.scalarReward);
    if (matched.some(row=>typeof row.guardrailViolation!=="boolean"||!reportNumber(row.scalarReward))) {
      throw new ReferencePolicyError("Replay reporting requires explicit guardrail and finite logged reward evidence.");
    }
    return { matchedEpisodeCount:matched.length,unmatchedZeroPlaceholderCount:replay.sampleSize-matched.length,
      observedRewardCount:observed.length,matchedGuardrailViolationCount:matched.filter(row=>row.guardrailViolation).length,
      observedMatchedRewardMean:safeReportMean(observed),confidenceInterval:null,intervalStatus:intervalStatus(observed) };
  }
  return {profile:REFERENCE_REWARD_REPORT_PROFILE,sampleSize:replay.sampleSize,candidate:side("candidateAction"),
    baseline:side("baselineAction"),authorization:"not_authorized" as const};
}
