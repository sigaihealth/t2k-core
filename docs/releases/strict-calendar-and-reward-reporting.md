# Strict calendar and honest reward reporting

The opt-in source mapping datatype profile and shared reference timestamp
parser already reject nonexistent dates, implicit timezone timestamps and
nonzero sub-millisecond precision. The reviewed database-compatible calendar
profile now explicitly supports positive years 0001–9999; an explicit offset
must also normalize to a UTC instant in that range. Year zero and rollover
to an expanded/zero UTC year cannot be accepted and later fail SQL or strict
receipt replay. `iso_date` still emits a timestamp; a reviewed date-only
datatype without that normalization keeps its date lexical format.

## New versioned descriptive report

Use `summarizeReferenceRewardEvidence` and
`summarizeReferenceReplayEvidence` (profile
`t2k.reference-reward-report.v1`) for human-facing evidence rather than
interpreting legacy algorithm diagnostics as measured business outcomes.
The existing `ReferenceReplayResult`, legacy `rewardAggregates` and numeric
IPS fields are unchanged to preserve stored receipts and historical replay.
The lifecycle snapshot now includes additive `rewardEvidenceSummaries`
based on closed episodes and their current recorded compatible assessments.
This is a descriptive report, not independent source authentication.

- A complete measured scalar zero is a genuine zero. A guardrail breach
  has **no observed scalar reward**, an explicit categorical violation and
  separate evaluation-utility penalty (-1). It does not average into observed
  reward as 0. An absent or incompatible recorded assessment is unknown,
  remains in the closed-episode count and has no invented numeric reward.
  A compatible recorded categorical violation with malformed stored utility
  remains a counted violation, while its utility is marked unknown rather
  than silently replaced. Utility and observed-reward denominators are explicit.
- In v1 IPS, an unmatched action's zero is a mathematical placeholder, not
  an actual observed zero outcome. The reporting projection counts matched,
  unmatched, observed non-violating and matched violating episodes separately.
  An input guardrail violation is categorical even if a legacy caller supplied
  zero evaluation utility. V1 estimates remain descriptive algorithm output;
  their old receipts are not retroactively changed.
- No inferential confidence interval is asserted for ordinary logged
  observations. The report distinguishes insufficient observed samples
  (<20), zero dispersion, and unverified sampling assumptions. Even nonzero
  variability and ≥20 observations alone do not establish independent or
  representative evidence. Authorization remains `not_authorized`.
- A reported zero count of *observed* violations is not evidence that unknown
  outcomes or unobserved actions were safe. The current strict promotion
  gate retains independent sample, coverage, changed-action and categorical
  safety checks.

## Categorical guardrail arithmetic correction

For newly computed reward assessments, determine range/target/directional
guardrail violations by their declared comparisons, not the sign of a
rounded/scaled score. For example, a value just below 0 with a very wide
allowed range previously normalized to negative zero and failed the
`score < 0` test. It now remains a terminal guardrail violation with null
scalar reward and penalty -1. Extreme nonfinite aggregates, scores or
weighted totals fail rather than create a complete nonfinite result.
Stored historical reward assessments are not rewritten. A closure or replay
that no longer reproduces an earlier assessment blocks for review; the
runtime will not silently promote a numerically inconsistent historical
result.

Regression covers malformed ordinary/calendar-edge dates, actual source
mapping rejections, categorical negative-zero underflow, overflow,
genuine zero vs violation vs unknown, IPS placeholders and unavailable
confidence intervals. PostgreSQL tests cover a real closed terminal
guardrail and unknown assessments excluded from legacy aggregate but retained
in the new report denominator. The broader strict versioned replay contract
and real external validation remain distinct work.
