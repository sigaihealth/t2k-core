import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const releasePrefixes = new Map([
  ["@t2kai/core", "core-v"],
  ["@t2kai/mcp", "mcp-v"],
  ["create-t2k", "create-t2k-v"],
]);

// Publishing moves one npm tag. The other one keeps the version named here:
// latest for a candidate, next for a stable release.
const preservedDistTags = new Map([
  ["@t2kai/core@0.11.0-rc.2", "0.10.0"],
  ["@t2kai/core@0.11.0", "0.11.0-rc.2"],
  ["@t2kai/core@0.12.0-rc.1", "0.11.0"],
  ["@t2kai/core@0.12.0-rc.2", "0.11.0"],
  ["@t2kai/core@0.12.0-rc.3", "0.11.0"],
  ["@t2kai/core@0.12.0", "0.12.0-rc.3"],
  ["@t2kai/mcp@0.6.0-rc.1", "0.5.0"],
  ["@t2kai/mcp@0.6.0", "0.6.0-rc.1"],
  ["@t2kai/mcp@0.7.0-rc.1", "0.6.0"],
  ["@t2kai/mcp@0.7.0-rc.2", "0.6.0"],
  ["@t2kai/mcp@0.7.0-rc.3", "0.6.0"],
  ["@t2kai/mcp@0.7.0", "0.7.0-rc.3"],
  ["create-t2k@0.7.0-rc.1", "0.6.0"],
  ["create-t2k@0.7.0", "0.7.0-rc.1"],
  ["create-t2k@0.8.0-rc.1", "0.7.0"],
  ["create-t2k@0.8.0-rc.2", "0.7.0"],
  ["create-t2k@0.8.0-rc.3", "0.7.0"],
  ["create-t2k@0.8.0", "0.8.0-rc.3"],
  ["@t2kai/core@0.12.1-rc.1", "0.12.0"],
  ["@t2kai/mcp@0.7.1-rc.1", "0.7.0"],
  ["create-t2k@0.8.1-rc.1", "0.8.0"],
  ["@t2kai/core@0.12.1", "0.12.1-rc.1"],
  ["@t2kai/mcp@0.7.1", "0.7.1-rc.1"],
  ["create-t2k@0.8.1", "0.8.1-rc.1"],
]);

/** The version that npm's other tag keeps when this release is published. */
export function preservedDistTag(packageName, version) {
  const preserved = preservedDistTags.get(`${packageName}@${version}`);
  if (!preserved) throw new Error(`Record which npm tag ${packageName}@${version} leaves unchanged.`);
  return preserved;
}

/** Reject ambiguous versions and mismatched tags before choosing any npm channel. */
export function selectReleaseChannel({ packageName, version, tag }) {
  const prefix = releasePrefixes.get(packageName);
  if (!prefix) throw new Error("Unknown publishable T2K package.");
  const match = typeof version === "string" &&
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(version);
  if (!match || version.length > 256 ||
      match.slice(1, 4).some((part) => !Number.isSafeInteger(Number(part))) ||
      match[4]?.split(".").some((part) => /^0\d+$/.test(part))) {
    throw new Error("Release version must be canonical SemVer without build metadata.");
  }
  if (tag !== `${prefix}${version}`) {
    throw new Error(`Release tag must exactly match ${prefix}${version}.`);
  }
  return match[4] ? "next" : "latest";
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 3) throw new Error("Usage: node scripts/release-channel.mjs package.json");
    const manifest = JSON.parse(await fs.readFile(process.argv[2], "utf8"));
    console.log(selectReleaseChannel({
      packageName: manifest.name,
      version: manifest.version,
      tag: process.env.GITHUB_REF_NAME,
    }));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
