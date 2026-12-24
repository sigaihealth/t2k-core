// Downstream publisher preflight: verify the already-published exact Core.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { selectReleaseChannel } from "./release-channel.mjs";

export function verifyRegistryCoreDependency({
  dependentManifest, dependentTag, coreManifest, templatePins,
  registryCore, coreTags, coreTagType, coreTagCommit,
}) {
  assert.ok(["@t2kai/mcp","create-t2k"].includes(dependentManifest.name),"Expected a downstream T2K release.");
  assert.equal(coreManifest.name,"@t2kai/core");
  const coreVersion=coreManifest.version;
  const downstreamChannel=selectReleaseChannel({packageName:dependentManifest.name,version:dependentManifest.version,tag:dependentTag});
  const coreChannel=selectReleaseChannel({packageName:coreManifest.name,version:coreVersion,tag:`core-v${coreVersion}`});
  assert.equal(downstreamChannel,coreChannel,"Stable and prerelease dependency channels must not mix.");
  if (dependentManifest.name === "@t2kai/mcp") {
    assert.equal(dependentManifest.dependencies?.["@t2kai/core"],coreVersion,"MCP must pin the exact workspace Core version.");
  } else {
    assert.equal(templatePins?.length,2,"Both scaffold profiles must declare their Core dependency.");
    for(const pin of templatePins) assert.equal(pin,coreVersion,"Scaffold must pin exact workspace Core in both profiles.");
  }
  assert.equal(coreTagType,"tag","Published Core release must have an annotated tag.");
  assert.match(coreTagCommit,/^[a-f0-9]{40}$/,"Expected exact peeled Core release commit.");
  assert.equal(registryCore.name,"@t2kai/core");
  assert.equal(registryCore.version,coreVersion,"Registry Core artifact version mismatch.");
  assert.equal(registryCore.gitHead,coreTagCommit,"Registry Core commit must match the peeled release tag.");
  assert.equal(coreTags[coreChannel],coreVersion,"Registry Core dist-tag must point to the intended exact release.");
  const integrity=registryCore.dist?.integrity;
  assert.match(integrity??"",/^sha512-[A-Za-z0-9+/]+=*$/,"Registry Core must declare SHA-512 tarball integrity.");
  assert.equal(Buffer.from(integrity.slice(7),"base64").length,64,"Invalid SHA-512 integrity.");
  assert.equal(registryCore.dist.attestations?.provenance?.predicateType,"https://slsa.dev/provenance/v1","Missing published Core provenance metadata.");
  assert.equal(new URL(registryCore.dist.attestations.url).origin,"https://registry.npmjs.org");
  return {dependent:dependentManifest.name,dependentVersion:dependentManifest.version,channel:downstreamChannel,
    coreVersion,coreTag:`core-v${coreVersion}`,coreTagCommit,integrity,provenance:registryCore.dist.attestations.url};
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    assert.equal(process.argv.length,3,"Usage: node scripts/verify-core-registry-dependency.mjs packages/{mcp|create-t2k}/package.json");
    const root=path.join(path.dirname(fileURLToPath(import.meta.url)),"..");
    const read=(name)=>JSON.parse(fs.readFileSync(path.resolve(root,name),"utf8"));
    const dependentManifest=read(process.argv[2]), coreManifest=read("packages/core/package.json");
    const git=(args)=>execFileSync("git",args,{cwd:root,encoding:"utf8"}).trim();
    const npm=(args)=>JSON.parse(execFileSync("npm",[...args,"--registry=https://registry.npmjs.org/"],{cwd:root,encoding:"utf8",timeout:60_000}));
    const tagRef=`refs/tags/core-v${coreManifest.version}`;
    const templatePins=dependentManifest.name==="create-t2k" ? ["template","template-integration-hub"].map(profile=>read(`packages/create-t2k/${profile}/package.json.template`).dependencies?.["@t2kai/core"]) : undefined;
    const result=verifyRegistryCoreDependency({dependentManifest,dependentTag:process.env.GITHUB_REF_NAME,coreManifest,templatePins,
      registryCore:npm(["view",`@t2kai/core@${coreManifest.version}`,"--json"]),
      coreTags:npm(["view","@t2kai/core","dist-tags","--json"]),
      coreTagType:git(["cat-file","-t",tagRef]),coreTagCommit:git(["rev-parse",`${tagRef}^{commit}`])});
    console.log(JSON.stringify(result));
  } catch(error) {
    console.error(error instanceof Error?error.message:String(error));
    process.exitCode=1;
  }
}
