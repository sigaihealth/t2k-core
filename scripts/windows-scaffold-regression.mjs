/**
 * CI-only real Windows regression for the automatic create-t2k install.
 * Exercise the candidate checkout alongside the exact released cohort in
 * disposable directories, without Docker, credentials or package publishing.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const windows = process.platform === "win32";
assert.ok(windows || process.argv.slice(2).join(" ") === "--portable-preflight",
  "Real Windows acceptance requires a Windows runner; portable preflight is not acceptance.");

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const candidateRoot = path.join(repoRoot, "packages/create-t2k");
const versions = Object.freeze({ create: "0.7.0", core: "0.11.0" });
const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "t2k-win-"));
const marker = "windows-injection-marker";

function run(command, args, cwd, env) {
  return execFileSync(command, args, { cwd, env, encoding: "utf8", shell: false,
    timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] });
}

// Shell command strings are fixed literals. No directory, file path, or other
// caller-provided argument is interpolated into cmd.exe.
function npmInstall(cwd, env) {
  return windows
    ? run("cmd.exe", ["/d", "/s", "/c", "npm.cmd install"], cwd, env)
    : run("npm", ["install"], cwd, env);
}
function npmStart(cwd, env) {
  return windows
    ? run("cmd.exe", ["/d", "/s", "/c", "npm.cmd start --silent"], cwd, env)
    : run("npm", ["start", "--silent"], cwd, env);
}
async function readJson(file) {
  return JSON.parse(await fs.readFile(file, "utf8"));
}
async function absent(file) {
  await assert.rejects(fs.access(file), { code: "ENOENT" });
}
async function assertNoMarker(directory) {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    assert.notEqual(entry.name.toLowerCase(), marker, "Unexpected shell marker");
    if (entry.isDirectory() && !["node_modules", "npm-cache"].includes(entry.name)) {
      await assertNoMarker(path.join(directory, entry.name));
    }
  }
}
function assertRegistryLock(lock, name, version) {
  const entry = lock.packages?.[`node_modules/${name}`];
  assert.equal(entry?.version, version);
  const resolved = new URL(entry.resolved);
  assert.equal(resolved.origin, "https://registry.npmjs.org");
  assert.match(entry.integrity, /^sha512-/);
}

try {
  const userConfig = path.join(scratch, "empty.npmrc");
  await fs.writeFile(userConfig, "");
  const env = {
    ...process.env,
    npm_config_registry: "https://registry.npmjs.org/",
    npm_config_userconfig: userConfig,
    npm_config_cache: path.join(scratch, "npm-cache"),
    npm_config_audit: "false",
    npm_config_fund: "false",
    // Dependency lifecycle hooks are not necessary to test automatic install;
    // keep them disabled. Explicit npm start still runs the generated example.
    npm_config_ignore_scripts: "true",
  };
  const publishedRoot = path.join(scratch, "published");
  await fs.mkdir(publishedRoot);
  await fs.writeFile(path.join(publishedRoot, "package.json"), JSON.stringify({
    name: "windows-scaffold-regression-fixture", private: true,
    dependencies: { "create-t2k": versions.create },
  }));
  npmInstall(publishedRoot, env);
  const releasedRoot = path.join(publishedRoot, "node_modules/create-t2k");
  assertRegistryLock(await readJson(path.join(publishedRoot, "package-lock.json")),
    "create-t2k", versions.create);
  assert.equal((await readJson(path.join(releasedRoot, "package.json"))).version, versions.create);

  // Also exercise npm's actual Windows-generated .cmd shim, using a fixed
  // invocation. Project paths below are passed as literal argv to Node instead.
  if (windows) {
    assert.equal(run("cmd.exe", ["/d", "/s", "/c", "node_modules\\.bin\\create-t2k.cmd --version"],
      publishedRoot, env).trim(), versions.create);
  }

  for (const [label, packageRoot] of [["candidate", candidateRoot], ["published", releasedRoot]]) {
    const bin = path.join(packageRoot, "bin/create-t2k.mjs");
    const expected = (await readJson(path.join(packageRoot, "package.json"))).version;
    assert.equal(run(process.execPath, [bin, "--version"], scratch, env).trim(), expected);

    // All characters in this parent are legal Windows path characters. Its
    // basename is NOT a package name. The child basename is valid, and a
    // shell must never interpret the parent as a command.
    const literalParent = path.join(scratch, `${label} space & mkdir ${marker} & rem (literal)`);
    const forbidden = path.join(scratch, `${label} & mkdir ${marker} & rem`);
    assert.throws(() => run(process.execPath, [bin, forbidden], scratch, env), error => {
      assert.equal(error.status, 1);
      assert.match(String(error.stderr), /project directory name must use lowercase/i);
      return true;
    });
    await absent(forbidden);

    for (const profile of ["decision-loop", "integration-hub"]) {
      const target = path.join(literalParent, profile);
      // Intentionally do not pass --no-install: this executes the candidate's
      // real child-process installation path on Node 20 and 22 for Windows.
      const created = run(process.execPath, [bin, target, "--profile", profile], scratch, env);
      assert.match(created, /Installing dependencies/);
      const manifest = await readJson(path.join(target, "package.json"));
      assert.equal(manifest.name, profile);
      assert.equal(manifest.dependencies["@t2kai/core"], versions.core);
      const installed = await readJson(path.join(target, "node_modules/@t2kai/core/package.json"));
      assert.equal(installed.version, versions.core);
      assertRegistryLock(await readJson(path.join(target, "package-lock.json")),
        "@t2kai/core", versions.core);

      const result = JSON.parse(npmStart(target, env));
      if (profile === "decision-loop") {
        assert.equal(result.replay.status, "passed");
        assert.equal(result.authorization.status, "not_authorized");
      } else {
        assert.equal(result.coreRuntime.packageVersion, versions.core);
        assert.equal(result.humanReview.status, "pending_human_review");
        assert.equal(result.boundaries.acceptedTruthCreated, false);
      }
      // A second invocation must refuse to overwrite that generated project.
      const keep = path.join(target, "keep.txt");
      await fs.writeFile(keep, "keep exact contents");
      assert.throws(() => run(process.execPath, [bin, target, "--profile", profile], scratch, env),
        error => {
          assert.equal(error.status, 1);
          assert.match(String(error.stderr), /target directory is not empty/i);
          return true;
        });
      assert.equal(await fs.readFile(keep, "utf8"), "keep exact contents");
      await assertNoMarker(scratch);
      console.log(`${label} ${profile}: installed exact Core and ran safely from literal path`);
    }
  }
  console.log(windows ? "Real Windows npm.cmd scaffold regression passed."
    : "Portable preflight passed; Windows acceptance remains unverified.");
} finally {
  await fs.rm(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
