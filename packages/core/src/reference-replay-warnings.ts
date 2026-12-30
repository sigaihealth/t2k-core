// Shared by the evaluator and the restorative rollback check. Not a public export.
export function unloggedChanceWarning(unlogged: number, changed: number) {
  return `In ${unlogged} of ${changed} episodes with a changed action, the logged action has no behavior probability below 1. The estimate then mixes how good an action was with how often it was used, and does not support promotion.`;
}
