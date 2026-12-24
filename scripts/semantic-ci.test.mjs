import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

const dir = mkdtempSync(join(tmpdir(), "t2k-semantic-ci-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const gen = spawnSync(process.execPath, ["examples/semantic-ci/make-manifest.mjs"], { encoding: "utf8" });
assert.equal(gen.status, 0, gen.stderr);
const baseline = gen.stdout;
const pinned = readFileSync("examples/semantic-ci/reviewed.sha256", "utf8").trim();
const sha = (input) => createHash("sha256").update(input).digest("hex");
function run(edit, pin = "recompute") {
  const file = join(dir, "review.json");
  const json = JSON.parse(baseline);
  if (edit) edit(json);
  const payload = edit ? JSON.stringify(json) : baseline;
  writeFileSync(file, payload);
  const child = spawnSync(process.execPath, ["scripts/semantic-ci.mjs", file, "--reviewed-sha256",
    pin === "recompute" ? sha(payload) : pin], { encoding: "utf8" });
  assert.ok(child.stdout, child.stderr);
  return { code: child.status, report: JSON.parse(child.stdout) };
}

test("reviewed synthetic change: assertion diff, lost/gained/changed and business answers", () => {
  const { code, report } = run(null, pinned);
  assert.equal(code, 0);
  assert.equal(report.status, "passed");
  assert.equal(report.authorization, "not_authorized");
  assert.deepEqual(Object.fromEntries(Object.entries(report.delta).map(([key, rows]) => [key, rows.length])),
    { assertedAdded: 2, assertedRemoved: 1, gained: 1, lost: 1, changed: 1 });
  const cases = new Map(report.cases.map(row => [row.caseId, row]));
  assert.equal(cases.get("capacity").answerChanged, true);
  assert.equal(cases.get("capacity").before.value.length, 1);
  assert.equal(cases.get("capacity").after.value.length, 2);
  assert.equal(cases.get("missing").after.status, "needs_review");
  assert.equal(cases.get("missing").after.value, null);
  assert.deepEqual(cases.get("high-demand").after.value, []);
  assert.equal(report.before.passed, 3);
  assert.equal(report.after.passed, 3);
});

test("tampered manifest cannot use original reviewed pin", () => {
  const { code, report } = run(j => { j.reviewId = "different-review"; }, pinned);
  assert.equal(code, 2);
  assert.equal(report.status, "invalid");
  assert.match(report.reason, /independently reviewed/);
});

test("new source assertion violates explicitly reviewed ontology impact", () => {
  const { code, report } = run(j => { j.after.rdf.push({ ...j.after.rdf[2],
    subject: { termType: "NamedNode", value: "https://example.org/dispatch/crew-unreviewed" } }); });
  assert.equal(code, 1);
  assert.equal(report.status, "failed");
  assert.ok(report.unexpectedDelta.includes("assertedAdded"));
  assert.ok(report.unexpectedDelta.includes("gained"));
});

test("business answer regression does not pass merely because RDF impact matches", () => {
  const { code, report } = run(j => { j.after.suite.cases.find(c => c.caseId === "capacity").graph.claims
    .find(c => c.claimId === "crew-b.capacity_hours").value = 1; });
  assert.equal(code, 1);
  assert.equal(report.status, "failed");
  assert.deepEqual(report.unexpectedDelta, []);
  assert.equal(report.cases.find(c => c.caseId === "capacity").after.passed, false);
});

test("unexpected unresolved answer fails the candidate", () => {
  const { code, report } = run(j => { const g = j.after.suite.cases.find(c => c.caseId === "capacity").graph;
    g.claims = g.claims.filter(c => c.claimId !== "crew-a.available"); });
  assert.equal(code, 1);
  assert.equal(report.status, "failed");
  assert.equal(report.cases.find(c => c.caseId === "capacity").after.status, "needs_review");
});

test("unexpected confident answer fails instead of satisfying an expected abstention", () => {
  const { code, report } = run(j => {
    const g = j.after.suite.cases.find(c => c.caseId === "missing").graph;
    const source = j.before.suite.cases.find(c => c.caseId === "capacity").graph.claims
      .find(c => c.claimId === "crew-a.available");
    g.claims.push({ ...source, revision: "2" });
  });
  assert.equal(code, 1);
  assert.equal(report.status, "failed");
  assert.equal(report.cases.find(c => c.caseId === "missing").after.status, "complete");
  assert.equal(report.cases.find(c => c.caseId === "missing").after.passed, false);
});

test("weak threshold and cross-graph RDF are invalid", () => {
  const weak = run(j => { j.after.suite.thresholds.minimumAccuracy = 0.5; });
  assert.equal(weak.code, 2);
  const cross = run(j => { for (const q of j.after.rdf) q.graph = { termType: "NamedNode", value: "https://example.org/other" }; });
  assert.equal(cross.code, 2);
  assert.match(cross.report.reason, /scopes differ/);
});

test("missing reviewed case is not silently removed", () => {
  const { code, report } = run(j => { j.after.suite.cases.pop(); j.after.suite.thresholds.minimumCases = 2; });
  assert.equal(code, 2);
  assert.match(report.reason, /identifiers must match/);
});
