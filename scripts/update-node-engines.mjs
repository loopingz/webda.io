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
/** The only shape a computed range can have */
const RANGE = /^(\^\d+\.\d+\.\d+ \|\| )*>=\d+\.\d+\.\d+$/;

/**
 * Compute the `engines.node` range from the Node.js release index
 *
 * The index comes from the network and the range ends up in the package.json files: a version is
 * only taken as three integers, and written back from those numbers, never from the text received.
 * @param releases - content of https://nodejs.org/dist/index.json, newest first
 * @returns the range, e.g. `^24.24.0 || >=26.15.0`
 */
export function nodeRange(releases) {
  if (!Array.isArray(releases)) throw new Error("The Node.js release index is not a list");
  const floors = new Map();
  for (const release of releases) {
    const match = /^v(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/.exec(release?.version);
    if (!match) continue;
    const [major, minor, patch] = match.slice(1).map(Number);
    // The index is sorted newest first: the first security release found is the latest of its line
    if (major < MIN_MAJOR || !release.lts || release.security !== true || floors.has(major)) continue;
    floors.set(major, [major, minor, patch]);
  }
  const majors = [...floors.keys()].sort((a, b) => a - b);
  if (!majors.length) throw new Error(`No LTS security release found from Node.js ${MIN_MAJOR}`);
  const range = majors
    .map((major, i) => `${i === majors.length - 1 ? ">=" : "^"}${floors.get(major).join(".")}`)
    .join(" || ");
  if (!RANGE.test(range)) throw new Error(`Unexpected Node.js range: ${range}`);
  return range;
}

/**
 * Apply the range to every tracked package.json declaring `engines.node`
 * @param range - the range to declare
 * @param check - report the outdated files instead of rewriting them
 * @returns the files that were, or have to be, updated
 */
export function applyRange(range, check) {
  if (!RANGE.test(range)) throw new Error(`Unexpected Node.js range: ${range}`);
  const files = execFileSync("git", ["ls-files", "package.json", "*/package.json"], { cwd: root, encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
  const outdated = [];
  for (const file of files) {
    const path = join(root, file);
    const content = readFileSync(path, "utf8");
    // Published packages under packages/ must declare `engines.node` so security floors cannot be silently skipped
    if (file.startsWith("packages/")) {
      const pkg = JSON.parse(content);
      if (!pkg.private && !pkg.engines?.node) {
        outdated.push(file);
        if (!check) {
          const patched = content.replace(/\n\}\s*$/, `,\n  "engines": {\n    "node": "${range}"\n  }\n}\n`);
          writeFileSync(path, patched);
        }
        continue;
      }
    }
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
