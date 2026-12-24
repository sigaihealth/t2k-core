# Verify authorization and observation content, not only event hashes

The frozen-artifact verifier now compares policy/context records, persisted
human authorized actions and episode observations with the corresponding
lifecycle events. New authorization receipts bind the action, recommendation,
rationale, conditions and human actor. New observation receipts bind the
record identity, episode, measure/window, exact observed and baseline
values, unit, source references, structured provenance, attribution
confidence, recorder and observation instant. Database-generated storage
timestamps are not part of these content hashes. Neither receipt needs a
schema migration or copies the raw protected values into the event ledger.

`verifyFrozenArtifacts()` reports invalid authorization/observation IDs,
orphan creation events, event chain validity and separate legacy-unbound IDs.
`valid` means no detected mismatch in these checks; `fullyBound` must also
be true to claim full coverage of these content bindings. It does not mean
all possible operational records or source claims were authenticated.
Already stored legacy observations lack an original full content hash;
they remain explicitly unverified, not silently signed or rewritten.
Legacy authorization events bind the selected action and recommendation
identity but not the entire authorization body. New lifecycle operations
check the recorded authorization/action and observation binding before
using the evidence. Closure and replay also recompute effective reward from
the current observation set and reject a mismatch with stored assessments,
including when a legacy observation event lacks a content hash.

A matching legacy score is not proof that the historical observation value
or provenance is unaltered (different values can yield the same clamped
score). No backfill or recovery of missing historical content is attempted.
New replay still binds exact evidence at evaluation; restoration of the
separately reviewed legacy policy remains governed by historical receipt
and current safety checks. Ordinary application row edits can now be
detected even when the event chain itself remains intact; resistance to a
database owner who can rewrite all records and unkeyed chain hashes requires
an independently retained anchor and external trusted source evidence.

Regression exercises actual disposable PostgreSQL: edits selected action
and observed value without touching event history, detects both separately,
blocks reward assessment, restores original facts and verifies both again.
The actual public v0.10.0 cross-version test also verifies legacy-unbound
reporting and reward-recomputation rejection after a legacy observation edit.
