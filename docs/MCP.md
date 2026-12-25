# MCP Adapter Guide

> The 0.6.0 MCP and 0.7.0 scaffold commands below use the verified stable cohort with Core 0.11.0. The next replay v2 candidate is separately versioned and requires registry verification.

`@t2kai/mcp` makes the open T2K contracts available to any local MCP host over
stdio. It is intentionally an adapter, not a second reasoning implementation:
every tool delegates to `@t2kai/core`, so direct SDK calls and MCP calls follow
the same schema, policy, reward, and lifecycle rules.

## Choose the Weakest Sufficient Mode

| Mode | Configuration | Intended use |
| --- | --- | --- |
| Semantic-only | No environment variables | Validate packs and compute policy, replay, reward, mapping, reconciliation, entity-link, and purpose-access results |
| Lifecycle read-only | `T2K_DATABASE_URL` | Inspect deployed policy, lifecycle state, aggregate evidence, and the event chain |
| Agent mutation | Database URL, mutation opt-in, fixed actor ID | Propose and record machine-authored lifecycle facts without impersonating a human |

Start in semantic-only mode. Add a database only to inspect or use the separate
governed lifecycle, and enable mutation only for a host whose tool permissions
and prompts you control. A database setting does not make semantic-only
integration results persistent.

Lifecycle snapshots are complete or rejected, not silently truncated. Both
`get_lifecycle_snapshot` and `t2k://lifecycle/snapshot` use a consistent
read-only snapshot with a 5,000 aggregate inspected-row and 4,000,000-byte
budget (source rows plus serialized result checks). The capabilities resource
advertises the limit, and embedding hosts may tighten it. On an oversized
database, use `get_active_policy` for a specific decision type or a separately
authorized application query against a dedicated scoped reference database.
The complete snapshot remains unchanged. To page a larger dedicated local
reference database, the read-only `get_lifecycle_snapshot_page` tool requires
an explicit `policyKey` and one collection: policyVersions, contexts, episodes,
candidates, evaluations, or promotions. The maximum page size is 100 rows and
2,000,000 serialized bytes (a host may tighten it). Pass the returned
`nextCursor` unchanged with the same scope; null means done. It pins membership
to persisted creation events at the first page and rejects ambiguous or
missing creation evidence. Row values and lifecycle status are current at each
page read, not a historical frozen copy; newer creations are excluded.
Oversized pages fail closed, so retry with a smaller limit. This is a local
trusted-application API, not a multi-tenant authorization or historical
snapshot service; verify policy permission before disclosing results.
Cursor event sequence numbers are decimal strings and not security tokens.

## Install and Check

```bash
npx -y @t2kai/mcp@0.6.0 --help
```

Add the server to the host's MCP server map:

```json
{
  "mcpServers": {
    "t2k": {
      "command": "npx",
      "args": ["-y", "@t2kai/mcp@0.6.0"]
    }
  }
}
```

After reconnecting the host, read `t2k://capabilities`. It is the authoritative
runtime declaration of enabled tools, actor identity, and omitted human
operations.

## First Semantic Workflow

1. Call `validate_ontology_pack` with a manifest and fix every schema error.
2. Call `compile_ontology_pack_set` with all local manifests and explicit root
   requirements. Use `mode: "deployment"` for any release-bound resolution;
   only accepted packs are eligible. The compiler never fetches undeclared
   dependencies.
3. Call `evaluate_reference_policy` with a policy specification and current
   state to compute the proposed action.
4. Call `evaluate_reference_reward` only after observations are available. New
   integrations should use `evidenceMode: "strict"` and provide the
   method-specific evidence references.
5. Call `evaluate_reference_replay` with disjoint held-out episodes before a
   human considers promotion. Where the two policies choose different actions,
   give the logged action's `behaviorProbability`, below 1. Without it the
   result is `needs_review`. `contextual_bandit` and `sequential_rl` episodes
   without any `behaviorProbability` are rejected.

For an integration workflow, call `map_governed_source_record` for each
caller-supplied immutable envelope, then pass the complete results and an
explicit authority policy to `propose_canonical_reconciliation`.
`propose_entity_link` independently evaluates candidate evidence, and
`evaluate_purpose_limited_access` independently evaluates an access request and
policy. Those are separate branches, not later stages in one automatic
pipeline. All four tools are read-only in every mode and do not fetch sources,
use credentials, persist evidence, merge entities, accept truth, authenticate
principals, or enforce disclosure.

Access-policy selector strings remain exact across transport. MCP does not
trim roles, purposes, relationships, data categories, or jurisdictions into a
match that direct Core evaluation would deny.

Tool results contain both human-readable JSON text and `structuredContent`, so
hosts can display the result or pass it to another tool without scraping prose.
Every tool call is bounded by the limits published in `t2k://capabilities`;
the current public ceiling includes 8,192 characters per property key,
1,000,000 per string value, and 2,000,000 total characters across property
keys and string values. Oversized or excessively nested calls fail as invalid
MCP parameters before semantic evaluation.

See the [integration-hub tutorial](INTEGRATION_HUB_TUTORIAL.md) for the generated
two-source profile, the three-source browser demo, and the human-plus-AI
operating boundary.

Setting `T2K_DATABASE_URL` does not change these integration tools or store
their outputs. Persisting a reviewable reconciliation proposal, recording an
authenticated human disposition, and activating an accepted canonical revision
are trusted-application operations through `PostgresReferenceLifecycle`, not
MCP integration operations.

## Local Closed-Loop Workflow

The MCP adapter cannot complete the entire governed loop by itself. That is
intentional:

```text
agent proposes policy version
human accepts and deploys it outside MCP
agent creates context and computes recommendation
human authorizes the decision outside MCP
agent records episode, execution, observations, and reward
human closes the evidence-complete episode outside MCP
agent proposes a candidate
independent humans evaluate and promote it outside MCP
```

This split ensures that an instruction-injected model cannot approve its own
policy, authorize its own action, close its own evidence record, or promote its
own candidate merely by changing tool arguments.

## Database Setup

The adapter uses the `t2k_reference` Postgres schema from `@t2kai/core`.
Automatic migration is disabled by default:

```bash
export T2K_DATABASE_URL='postgresql://postgres:postgres@127.0.0.1:5432/t2k'
export T2K_MCP_AUTO_MIGRATE=true
npx -y @t2kai/mcp@0.6.0
```

For production-like use, run migration in a controlled deployment step and
omit `T2K_MCP_AUTO_MIGRATE` from the long-running server.

## Agent Mutation Setup

```bash
export T2K_MCP_ALLOW_MUTATIONS=true
export T2K_MCP_ACTOR_ID='agent:decision-assistant'
```

The actor ID is fixed at process startup, appears in the capabilities resource,
and is written to the append-only lifecycle ledger. Run separate processes when
separate agent identities are required; do not multiplex identities through one
MCP server.

## Production Conversion

The open adapter is a local reference path. When moving to the hosted T2K
control plane, keep the ontology packs, Decision Context shape, policy and
reward contracts, and agent/human separation. Replace local database ownership
with authenticated hosted API calls, organization roles, managed registry
versions, and managed audit exports. The hosted control plane is deliberately
not selected by an environment switch in this package; that keeps local MCP
credentials from silently becoming tenant-wide credentials.

## Verification

Repository contributors can run:

```bash
npm run test --workspace @t2kai/mcp
npm run pack:mcp
T2K_TEST_DATABASE_URL=postgresql://... npm run check:postgres
```

The tests connect through the MCP protocol, assert the advertised boundary in
all three modes, execute a clean packed stdio server, and verify the Postgres
event chain when a test database is configured.
