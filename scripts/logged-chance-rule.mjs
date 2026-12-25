/** The one intended difference between this evaluator and published Core 0.11.0: a changed action whose logged action
 * has no chance below 1 needs review. Written apart from the evaluator, so that a comparison does not check the code
 * with itself. */
export function withLoggedChanceRule(published, episodes) {
  const chance = new Map(episodes.map((episode) => [episode.episodeId, episode.behaviorProbability ?? 1]));
  const changed = published.episodeResults.filter((episode) => episode.candidateAction !== episode.baselineAction);
  const unlogged = changed.filter((episode) => chance.get(episode.episodeId) === 1).length;
  if (unlogged === 0) return published;
  return {
    ...published,
    status: published.candidate.guardrailViolations > 0 ? "failed" : "needs_review",
    warnings: [
      ...published.warnings,
      `In ${unlogged} of ${changed.length} episodes with a changed action, the logged action has no behavior probability below 1. The estimate then mixes how good an action was with how often it was used, and does not support promotion.`,
    ],
  };
}
