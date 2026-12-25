#!/usr/bin/env node
// Independent public-registry verification. No publish, tag, override, or local pack.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const args = process.argv.slice(2);
const target = Object.create(null);
for (let i=0; i<args.length; i+=2) {
  if (!/^--(?:core|core-commit|mcp|mcp-commit|scaffold|scaffold-commit|channel)$/.test(args[i]) ||
      !args[i+1] || Object.hasOwn(target,args[i].slice(2))) throw new Error("Invalid or repeated option.");
  target[args[i].slice(2)] = args[i+1];
}
const releaseVersion = /^\d+\.\d+\.\d+(?:-rc\.[1-9]\d*)?$/;
const sha = /^[a-f0-9]{40}$/;
assert.ok(["next","latest"].includes(target.channel), "Specify --channel next or latest.");
const packages = [
  { key:"core", name:"@t2kai/core", latestBefore:"0.10.0", coordinatedStable:"0.11.0", coordinatedRc:"0.11.0-rc.2", replayRc:"0.12.0-rc.1", replayRc2:"0.12.0-rc.2", replayRc3:"0.12.0-rc.3" },
  { key:"mcp", name:"@t2kai/mcp", latestBefore:"0.5.0", coordinatedStable:"0.6.0", coordinatedRc:"0.6.0-rc.1", replayRc:"0.7.0-rc.1", replayRc2:"0.7.0-rc.2", replayRc3:"0.7.0-rc.3" },
  { key:"scaffold", name:"create-t2k", latestBefore:"0.6.0", coordinatedStable:"0.7.0", coordinatedRc:"0.7.0-rc.1", replayRc:"0.8.0-rc.1", replayRc2:"0.8.0-rc.2", replayRc3:"0.8.0-rc.3" }
].filter(p => target[p.key]);
assert.equal(packages[0]?.key,"core","Core must be verified first.");
for (const p of packages) {
  p.version=target[p.key]; p.commit=target[p.key+"-commit"];
  assert.match(p.version,releaseVersion);
  assert.match(p.commit,sha);
  assert.equal(p.version.includes("-rc."),target.channel==="next","Do not mix stable and prerelease artifacts.");
}
for (const p of ["mcp","scaffold"]) assert.ok(!target[p+"-commit"] || target[p], "Commit supplied without package version.");
const temp=fs.mkdtempSync(path.join(os.tmpdir(),"t2k-registry-cohort-"));
const config=path.join(temp,"npmrc"), globalConfig=path.join(temp,"global-npmrc");
fs.writeFileSync(config,"");fs.writeFileSync(globalConfig,"");
const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^(?:npm_config_|npm_token$|node_auth_token$|node_options$)/i.test(key)));
Object.assign(env,{npm_config_userconfig:config,npm_config_globalconfig:globalConfig,npm_config_registry:"https://registry.npmjs.org/",npm_config_cache:path.join(temp,"cache")});
const npm=(argv,cwd=temp)=>execFileSync("npm",argv,{cwd,env,encoding:"utf8",maxBuffer:24*1024*1024,timeout:180_000});
const node=(argv,cwd=temp)=>execFileSync(process.execPath,argv,{cwd,env,encoding:"utf8",maxBuffer:24*1024*1024,timeout:180_000});
const read=(file)=>JSON.parse(fs.readFileSync(file,"utf8"));
const print=(name,object)=>console.log(JSON.stringify({check:name,...object}));
try {
  // Read exact public metadata, require immutable release commit and provenance.
  for(const p of packages) {
    const metadata=JSON.parse(npm(["view",p.name+"@"+p.version,"--json"]));
    const tags=JSON.parse(npm(["view",p.name,"dist-tags","--json"]));
    assert.equal(metadata.version,p.version);
    assert.equal(metadata.gitHead,p.commit,"Published package is not from expected commit.");
    assert.match(metadata.dist?.integrity??"",/^sha512-/);
    assert.equal(metadata.dist?.attestations?.provenance?.predicateType,"https://slsa.dev/provenance/v1");
    assert.equal(new URL(metadata.dist.attestations.url).origin,"https://registry.npmjs.org");
    assert.equal(tags[target.channel],p.version,"Expected package channel does not point to the exact version.");
    if(target.channel==="next") {
      assert.ok([p.coordinatedRc,p.replayRc,p.replayRc2,p.replayRc3].includes(p.version),"Unknown prerelease preservation contract.");
      assert.equal(tags.latest,[p.replayRc,p.replayRc2,p.replayRc3].includes(p.version)?p.coordinatedStable:p.latestBefore,"Prerelease unexpectedly changed stable latest.");
    }
    if(target.channel==="latest"&&p.version===p.coordinatedStable)assert.equal(tags.next,p.coordinatedRc,"Stable publication unexpectedly changed the coordinated RC next tag.");
    if(p.key==="mcp") assert.equal(metadata.dependencies?.["@t2kai/core"],target.core,"MCP registry dependency is not exact Core candidate.");
    print("registry",{package:p.name,version:p.version,gitHead:p.commit,integrity:metadata.dist.integrity,provenance:metadata.dist.attestations.url,tags});
  }
  const install=path.join(temp,"installation");fs.mkdirSync(install);
  fs.writeFileSync(path.join(install,"package.json"),JSON.stringify({name:"t2k-registry-cohort",version:"1.0.0",private:true}));
  npm(["install",...packages.map(p=>p.name+"@"+p.version),"--save-exact","--ignore-scripts","--no-audit","--no-fund"],install);
  const locked=read(path.join(install,"package-lock.json"));
  const req=createRequire(path.join(install,"package.json"));
  for(const p of packages) {
    const local=path.join(install,"node_modules",p.name,"package.json");
    assert.equal(read(local).version,p.version);
    const lockedEntry=locked.packages["node_modules/"+p.name];
    const integrity=JSON.parse(npm(["view",p.name+"@"+p.version,"dist.integrity","--json"]));
    assert.equal(lockedEntry.version,p.version);assert.equal(lockedEntry.integrity,integrity);
  }
  const nestedCore=Object.entries(locked.packages).filter(([name])=>/(?:^|\/)node_modules\/@t2kai\/core$/.test(name));
  assert.ok(nestedCore.length>0);for(const [,entry] of nestedCore) assert.equal(entry.version,target.core);
  if(target.mcp) {
    const fromMcp=createRequire(req.resolve("@t2kai/mcp/package.json"));
    assert.equal(read(fromMcp.resolve("@t2kai/core/package.json")).version,target.core);
    assert.equal(read(req.resolve("@t2kai/mcp/package.json")).dependencies["@t2kai/core"],target.core);
  }
  // npm verifies registry signatures and available provenance attestations from
  // the actual locked clean install. Do not continue on verification failure.
  print("signature-audit",{output:npm(["audit","signatures"],install).trim()});
  const coreSmoke=path.join(install,"core-smoke.mjs");
  fs.writeFileSync(coreSmoke,`import assert from "node:assert/strict"; import {evaluateReferencePolicy} from "@t2kai/core"; assert.equal(evaluateReferencePolicy({referencePolicy:{rules:[],defaultAction:"hold",evaluation:{minimumEpisodes:20}}},{}),"hold");`);
  node([coreSmoke],install);
  if (["0.12.0-rc.1", "0.12.0-rc.2", "0.12.0-rc.3"].includes(target.core)) {
    const replaySmoke=path.join(install,"replay-v2-smoke.mjs");
    fs.writeFileSync(replaySmoke,`import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {readFileSync} from "node:fs";
import {evaluateReferenceReplayV2 as rootReplay} from "@t2kai/core";
import {REFERENCE_REPLAY_V2_FORMAT,evaluateReferenceReplayV2,hashReferenceReplayV2Inputs,hashReferenceReplayV2ReviewedBaseline,verifyReferenceReplayV2Result} from "@t2kai/core/reference-replay-v2";
const req=createRequire(import.meta.url),manifest=JSON.parse(readFileSync(req.resolve("@t2kai/core/package.json"),"utf8"));
assert.equal(rootReplay,evaluateReferenceReplayV2);
assert.match(manifest.t2kReasoningBuild.buildHash,/^[a-f0-9]{64}$/);
const evaluation={minimumEpisodes:20,minimumImprovement:0,confidenceZ:1.96,minimumCoverage:.2};
const policy=defaultAction=>({referencePolicy:{rules:[],defaultAction,evaluation}});
const inputs={baselineSpecification:policy("old"),candidateSpecification:policy("new"),episodes:Array.from({length:20},(_,i)=>({episodeId:"synthetic-"+i,state:{},loggedAction:i%2?"new":"old",scalarReward:i%2?1:-1,learningMode:"supervised_feedback",behaviorProbability:.5,guardrailViolation:false}))};
const hashes=hashReferenceReplayV2Inputs(inputs),reviewedBaseline={baselineSpecificationHash:hashes.baselineSpecificationHash,evaluation,reviewArtifactHash:"a".repeat(64)};
const engineIdentity={packageName:"@t2kai/core",version:manifest.version,buildHash:manifest.t2kReasoningBuild.buildHash};
const envelope={format:REFERENCE_REPLAY_V2_FORMAT,mode:"strict",...inputs,hashes,reviewedBaseline,reviewedBaselineHash:hashReferenceReplayV2ReviewedBaseline(reviewedBaseline),engineIdentity};
const receipt=evaluateReferenceReplayV2(envelope);
assert.equal(receipt.eligibleForReview,true);assert.equal(receipt.authorization,"not_authorized");
assert.equal(verifyReferenceReplayV2Result(envelope,receipt,{engineIdentity,contractHash:receipt.contractHash,resultHash:receipt.resultHash}),true);
assert.equal(verifyReferenceReplayV2Result(envelope,{...receipt,authorization:"authorized"}),false);
console.log(JSON.stringify({version:manifest.version,buildHash:engineIdentity.buildHash,authorization:receipt.authorization}));`);
    print("replay-v2-clean-registry",JSON.parse(node([replaySmoke],install)));
  }
  if(target.mcp) {
    const mcpSmoke=path.join(install,"mcp-smoke.mjs"), mcpManifest=read(req.resolve("@t2kai/mcp/package.json"));
    const mcpBin=path.join(path.dirname(req.resolve("@t2kai/mcp/package.json")),mcpManifest.bin["t2k-mcp"]);
    fs.writeFileSync(mcpSmoke,`import assert from "node:assert/strict"; import {Client} from "@modelcontextprotocol/sdk/client/index.js"; import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js"; const c=new Client({name:"cohort-verifier",version:"1"}); const t=new StdioClientTransport({command:process.execPath,args:[process.argv[2]],env:{PATH:process.env.PATH??""},stderr:"pipe"}); try {await c.connect(t);const names=(await c.listTools()).tools.map(x=>x.name);assert.ok(names.includes("evaluate_reference_policy"));assert.ok(!names.includes("authorize_recommendation"));const result=await c.callTool({name:"evaluate_reference_policy",arguments:{specification:{referencePolicy:{rules:[],defaultAction:"hold",evaluation:{minimumEpisodes:20}}},state:{}}});assert.equal(result.structuredContent.result,"hold");} finally {await c.close();}`);
    node([mcpSmoke,mcpBin],install);
    print("mcp-clean-stdio",{version:target.mcp,core:target.core,readOnly:true});
  }
  if(target.scaffold) {
    const scaffoldRoot=path.join(install,"node_modules","create-t2k");
    const scaffoldBin=path.join(scaffoldRoot,read(path.join(scaffoldRoot,"package.json")).bin["create-t2k"]);
    for(const profile of ["decision-loop","integration-hub"]) {
      const generated=path.join(temp,profile);
      node([scaffoldBin,generated,"--profile",profile,"--no-install"],temp);
      const manifest=read(path.join(generated,"package.json"));
      assert.equal(manifest.dependencies["@t2kai/core"],target.core);
      npm(["install","--ignore-scripts","--no-audit","--no-fund"],generated);
      const lock=read(path.join(generated,"package-lock.json"));
      assert.equal(lock.packages["node_modules/@t2kai/core"].version,target.core);
      assert.equal(read(path.join(generated,"node_modules","@t2kai","core","package.json")).version,target.core);
      print("scaffold-signature-audit",{profile,output:npm(["audit","signatures"],generated).trim()});
      npm(["run","check"],generated);
      print("scaffold-clean-profile",{profile,version:target.scaffold,core:target.core});
    }
  }
  print("cohort-verified",{channel:target.channel,core:target.core,mcp:target.mcp,scaffold:target.scaffold});
} finally {
  fs.rmSync(temp,{recursive:true,force:true});
}
