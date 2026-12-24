# Composite Answer release candidate plan (not released)

Scope: additive experimental module originally staged on Core 0.10.0, now
integrated into the unpublished [0.11.0-rc.2 candidate](0.11.0-rc.2.md). The
public stable package remains 0.10.0. No publication has occurred.

1. Review the independent component receipts and scope binding, rooted lookup,
   freshness, RDF coverage, source-unit binding, exact replay, and limits.
   Preserve legacy v1 receipt wire format and import paths. Compare exported
   schema definitions against the unchanged base receipt schema.
2. Run clean Core typecheck, full Core tests, conformance and offline First
   Answer smoke tests; execute positive and adversarial composite tests. Verify
   the built package exports JavaScript, declarations and both schemas. Use
   an actual packed tarball import before publication. Record environment
   and exact candidate commit; PostgreSQL-dependent tests require the normal
   separate database gate if relevant to the wider release.
3. Choose a separately authorized next package version and provenance-backed
   publish, with a migration note listing old vs new entry points. Do not
   overwrite or mislabel a published 0.10.0 build. Existing clients can stay
   pinned: new APIs are additive but must not be assumed available in older
   packages. Review MCP/scaffold compatibility and independently repin only
   after integration verification; they do not automatically receive this API.
4. Studio/Benefits Lab integration is a separate rollout with an explicit
   reviewer-selected migration path and backward-compatible routing. Check
   live expected answers, old dental proofs, new composite proof and tamper
   rejection; verify no cross-tenant data exposure or automatic write path.
   Keep the exact prior executable and package pin for rollback. Existing
   source/model/production data must not be rewritten during receipt migration.

None of the release, pin changes, production actions, or uploads above are
performed by this candidate. See
[Composite answer receipts](../COMPOSITE_ANSWER_RECEIPTS.md) for precise limits.
