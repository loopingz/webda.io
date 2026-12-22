// Require the latest security release of every supported Node.js line in `engines.node`.
//
//   node scripts/update-node-engines.mjs           rewrite the package.json files
//   node scripts/update-node-engines.mjs --check   fail when a package.json is behind
//
// A release must not declare support for a Node.js version with a known vulnerability:
// the range starts at the last security release of each LTS line, from MIN_MAJOR on.
// Lines that are not LTS (odd majors) are only accepted above the newest LTS line.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Oldest Node.js major supported by Webda */
const MIN_MAJOR = 24;
const INDEX = "https://nodejs.org/dist/index.json";
const root = join(import.meta.dirname, "..");

/**
 * Compute the `engines.node` range from the Node.js release index
 * @param releases - content of https://nodejs.org/dist/index.json, newest first
 * @returns the range, e.g. `^24.24.0 || >=26.15.0`
 */
export function nodeRange(releases) {
  const floors = new Map();
  for (const release of releases) {
    const major = Number(release.version.slice(1).split(".")[0]);
    // The index is sorted newest first: the first security release found is the latest of its line
    if (major < MIN_MAJOR || !release.lts || !release.security || floors.has(major)) continue;
    floors.set(major, release.version.slice(1));
  }
  const majors = [...floors.keys()].sort((a, b) => a - b);
  if (!majors.length) throw new Error(`No LTS security release found from Node.js ${MIN_MAJOR}`);
  return majors.map((major, i) => `${i === majors.length - 1 ? ">=" : "^"}${floors.get(major)}`).join(" || ");
}

/**
 * Apply the range to every tracked package.json declaring `engines.node`
 * @param range - the range to declare
 * @param check - report the outdated files instead of rewriting them
 * @returns the files that were, or have to be, updated
 */
export function applyRange(range, check) {
  const files = execFileSync("git", ["ls-files", "package.json", "*/package.json"], { cwd: root, encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
  const outdated = [];
  for (const file of files) {
    const path = join(root, file);
    const content = readFileSync(path, "utf8");
    // Keep the formatting of the file: only the value changes
    const updated = content.replace(/("engines":\s*\{[^}]*?"node":\s*")[^"]*(")/, `$1${range}$2`);
    if (updated === content) continue;
    outdated.push(file);
    if (!check) writeFileSync(path, updated);
  }
  return outdated;
}

if (import.meta.main) {
  const check = process.argv.includes("--check");
  const response = await fetch(INDEX);
  if (!response.ok) throw new Error(`Cannot read ${INDEX}: ${response.status}`);
  const range = nodeRange(await response.json());
  const outdated = applyRange(range, check);
  console.log(`engines.node: ${range}`);
  for (const file of outdated) console.log(`${check ? "outdated" : "updated"}: ${file}`);
  if (check && outdated.length) {
    console.error("Run `node scripts/update-node-engines.mjs` to require the latest Node.js security releases");
    process.exit(1);
  }
}
