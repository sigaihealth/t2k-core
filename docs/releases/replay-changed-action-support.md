# Replay support correction (patch candidate)

The published Core 0.10.0 evaluator already refuses a challenger with zero
overall logged-action coverage. However, unchanged choices can meet that global
coverage gate while a changed action has never been logged in the states in
which the candidate selects it. If the previous action received negative
rewards, unmatched inverse-propensity-score (IPS) zero contributions can
incorrectly appear to improve it. This is not evidence of a new action's
outcome. See the decision-learning contract in spec §10.

The reference evaluator retains the existing numeric IPS diagnostics for
wire compatibility, but now also reports `changedActionSupport`, grouped by
the exact (baseline action, candidate action) pair on the holdout. Both
alternatives require at least two logged matches within each such group and
must meet the configured minimum coverage **within that group**, in addition
to the global coverage gate. No support cannot be borrowed from unchanged
states or a different action-change pair. Inadequate support yields
`needs_review` before applying numeric confidence/improvement gates;
an observed candidate guardrail violation still fails. A nonfinite
calculation, invalid reward or missing logged/guardrail/probability evidence
is rejected. A no-change candidate or nonpositive improvement over the
configured threshold cannot pass. Two matches is a conservative minimum,
not a statistical sufficiency guarantee, causal identification, contextual
positivity, or proof of safety. The measured improvement is still a bounded,
noncausal illustrative IPS calculation.

The Postgres lifecycle re-executes each relevant stored passing replay over
the independently bound source/holdout evidence using the current evaluator
before promotion, staged deployment and reactivation. A prior unsupported
pass or edited metrics do not authorize action. Legacy supported receipts
with identical prior metric fields may still qualify if the current replay
passes; otherwise independently re-evaluate before promotion. Existing active
deployments are not automatically changed, rolled back or certified.

The fixed synthetic golden-style fixture has 20 held-out episodes: ten
overtime, six rebalances, four unchanged holds. The genuine challenger
matches six high-pressure rebalance cases; the cold-start challenger matches
only four unchanged holds overall. Despite a positive nominal improvement,
the latter has zero changed-action support and is withheld.

Studio's deployed replay evaluator is a separate fork in studio-contracts,
although its OWL/executable Core dependency is 0.10.0. Studio must update its
own evaluator and promotion/deployment replay guard independently; swapping
only the npm Core version does not fix Studio's historical replay service.
MCP/scaffold published versions remain separately pinned. No npm release or
production change is authorized by this document.
