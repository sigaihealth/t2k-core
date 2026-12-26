import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";
import { preservedDistTag, selectReleaseChannel } from "./release-channel.mjs";
import { verifyRegistryCoreDependency } from "./verify-core-registry-dependency.mjs";

const packages = [
  ["@t2kai/core", "core-v", "core"],
  ["@t2kai/mcp", "mcp-v", "mcp"],
  ["create-t2k", "create-t2k-v", "create-t2k"],
];
for (const [packageName, prefix, workspace] of packages) {
  test(`${packageName} publishes canonical stable versions only to latest`, () => {
    for (const version of ["0.5.0", "0.4.0", "1.0.0"]) {
      assert.equal(selectReleaseChannel({ packageName, version, tag: prefix + version }), "latest");
    }
  });
  test(`${packageName} publishes every prerelease only to next`, () => {
    for (const version of ["0.5.0-rc.1", "0.5.0-beta.2", "1.0.0-0", "1.0.0-preview-a.9"]) {
      assert.equal(selectReleaseChannel({ packageName, version, tag: prefix + version }), "next");
    }
  });
  test(`${packageName} rejects missing, mismatched and noncanonical release identities`, () => {
    for (const version of [undefined, "", "v0.5.0", "0.5", "00.5.0", "0.5.00", "0.5.0-01", "0.5.0-rc..1", "0.5.0+build", "0.5.0\n", "9007199254740992.5.0", "0.5.0-" + "a".repeat(251)]) {
      assert.throws(() => selectReleaseChannel({ packageName, version, tag: prefix + version }));
    }
    for (const tag of [undefined, "latest", prefix + "0.5.0", prefix + "0.5.0-rc.2"]) {
      assert.throws(() => selectReleaseChannel({ packageName, version: "0.5.0-rc.1", tag }));
    }
  });
  test(`${packageName} workflow binds an explicit publish channel and retains trust gates`, async () => {
    const source = await fs.readFile(new URL(`../.github/workflows/release-${workspace}.yml`, import.meta.url), "utf8");
    assert.match(source, new RegExp(`node scripts/release-channel\\.mjs packages/${workspace}/package\\.json`));
    assert.match(source, /npm publish[^\n]+--tag "\$RELEASE_CHANNEL"[^\n]+--provenance/);
    assert.match(source, /RELEASE_CHANNEL: \$\{\{ steps\.release-channel\.outputs\.channel \}\}/);
    assert.match(source, /tag\.verification\?\.verified/);
    assert.match(source, /T2K_RELEASE_MAIN_REF: refs\/remotes\/origin\/main/);
    assert.match(source, /T2K_RELEASE_TAG_OBJECT_SHA: \$\{\{ steps\.github-release-tag\.outputs\.tag-object-sha \}\}/);
  });
}

test("unknown package cannot select a publishing channel", () => {
  assert.throws(() => selectReleaseChannel({ packageName: "other", version: "0.5.0", tag: "core-v0.5.0" }));
});

const publishedCoreFixture=()=>({
  dependentManifest:{name:"@t2kai/mcp",version:"0.6.0-rc.1",dependencies:{"@t2kai/core":"0.11.0-rc.2"}},
  dependentTag:"mcp-v0.6.0-rc.1",coreManifest:{name:"@t2kai/core",version:"0.11.0-rc.2"},
  registryCore:{name:"@t2kai/core",version:"0.11.0-rc.2",gitHead:"a".repeat(40),dist:{
    integrity:"sha512-"+Buffer.alloc(64).toString("base64"),attestations:{url:"https://registry.npmjs.org/-/npm/v1/attestations/core",provenance:{predicateType:"https://slsa.dev/provenance/v1"}}
  }},coreTags:{next:"0.11.0-rc.2",latest:"0.10.0"},coreTagType:"tag",coreTagCommit:"a".repeat(40)
});
test("verified downstream prerelease requires pinned, tagged, published and attested Core",()=>{
  assert.equal(verifyRegistryCoreDependency(publishedCoreFixture()).channel,"next");
  for(const mutate of [
    v=>v.dependentManifest.dependencies["@t2kai/core"]="^0.11.0-rc.2",
    v=>{v.dependentManifest.version="0.6.0";v.dependentTag="mcp-v0.6.0";},
    v=>v.registryCore.gitHead="b".repeat(40),v=>v.coreTagType="commit",v=>v.registryCore.dist.integrity="sha512-bad",
    v=>delete v.registryCore.dist.attestations,v=>v.coreTags.next="0.10.0",
    v=>v.registryCore.version="0.10.0"
  ]) {const input=publishedCoreFixture();mutate(input);assert.throws(()=>verifyRegistryCoreDependency(input));}
  const scaffold=publishedCoreFixture();
  scaffold.dependentManifest={name:"create-t2k",version:"0.7.0-rc.1"};scaffold.dependentTag="create-t2k-v0.7.0-rc.1";
  scaffold.templatePins=["0.11.0-rc.2","0.11.0-rc.2"];
  assert.equal(verifyRegistryCoreDependency(scaffold).channel,"next");
  scaffold.templatePins[1]="0.8.0";assert.throws(()=>verifyRegistryCoreDependency(scaffold));
});
test("both downstream workflows verify Core registry preflight before publication",async()=>{
  for(const pkg of ["mcp","create-t2k"]) {
    const source=await fs.readFile(new URL(`../.github/workflows/release-${pkg}.yml`,import.meta.url),"utf8");
    const gate=source.indexOf(`node scripts/verify-core-registry-dependency.mjs packages/${pkg}/package.json`);
    assert.ok(gate>=0&&gate<source.indexOf("npm publish"));
  }
});

// Current release identity checks; keep historical release fixtures unchanged.
test("coordinated 0.12.1 patch candidate manifests, both template pins and lock agree exactly",async()=>{
  const read=async(file)=>JSON.parse(await fs.readFile(new URL("../"+file,import.meta.url),"utf8"));
  const root=await read("package.json"),core=await read("packages/core/package.json"),
    mcp=await read("packages/mcp/package.json"),scaffold=await read("packages/create-t2k/package.json"),lock=await read("package-lock.json");
  assert.equal(root.version,"0.12.1-rc.1");assert.equal(core.version,"0.12.1-rc.1");assert.equal(mcp.version,"0.7.1-rc.1");assert.equal(scaffold.version,"0.8.1-rc.1");
  assert.equal(mcp.dependencies["@t2kai/core"],core.version);
  for(const profile of ["template","template-integration-hub"]){
    assert.equal((await read(`packages/create-t2k/${profile}/package.json.template`)).dependencies["@t2kai/core"],core.version);
  }
  assert.equal(lock.version,root.version);assert.equal(lock.packages[""].version,root.version);
  assert.equal(lock.packages["packages/core"].version,core.version);
  assert.equal(lock.packages["packages/mcp"].version,mcp.version);
  assert.equal(lock.packages["packages/mcp"].dependencies["@t2kai/core"],core.version);
  assert.equal(lock.packages["packages/create-t2k"].version,scaffold.version);
  for(const [manifest,prefix] of [[core,"core-v"],[mcp,"mcp-v"],[scaffold,"create-t2k-v"]]){
    assert.equal(selectReleaseChannel({packageName:manifest.name,version:manifest.version,tag:prefix+manifest.version}),"next");
  }
  // The registry check has to know what the candidates' tag keeps.
  assert.deepEqual([core,mcp,scaffold].map(({name,version})=>preservedDistTag(name,version)),["0.12.0","0.7.0","0.8.0"]);
});
test("a release whose untouched npm tag is not recorded cannot be verified",()=>{
  assert.equal(preservedDistTag("@t2kai/core","0.12.0-rc.3"),"0.11.0");
  for(const [name,version] of [["@t2kai/core","0.12.1"],["@t2kai/core","0.7.0"],["create-t2k","0.12.0"],["other","0.12.0"]]) {
    assert.throws(()=>preservedDistTag(name,version),/leaves unchanged/);
  }
});
test("coordinated stable downstream publication requires exact stable latest Core, not the RC",()=>{
  const stable=publishedCoreFixture();
  stable.dependentManifest={name:"@t2kai/mcp",version:"0.6.0",dependencies:{"@t2kai/core":"0.11.0"}};
  stable.dependentTag="mcp-v0.6.0";
  stable.coreManifest={name:"@t2kai/core",version:"0.11.0"};
  stable.registryCore.version="0.11.0";
  stable.coreTags={next:"0.11.0-rc.2",latest:"0.11.0"};
  assert.equal(verifyRegistryCoreDependency(stable).channel,"latest");
  for(const mutate of [
    v=>v.coreTags.latest="0.10.0",
    v=>v.registryCore.version="0.11.0-rc.2",
    v=>v.dependentManifest.dependencies["@t2kai/core"]="0.11.0-rc.2",
    v=>v.registryCore.gitHead="b".repeat(40)
  ]) {const input=structuredClone(stable);mutate(input);assert.throws(()=>verifyRegistryCoreDependency(input));}
  const scaffold=structuredClone(stable);
  scaffold.dependentManifest={name:"create-t2k",version:"0.7.0"};scaffold.dependentTag="create-t2k-v0.7.0";
  scaffold.templatePins=["0.11.0","0.11.0"];
  assert.equal(verifyRegistryCoreDependency(scaffold).channel,"latest");
  scaffold.templatePins[1]="0.11.0-rc.2";assert.throws(()=>verifyRegistryCoreDependency(scaffold));
});
