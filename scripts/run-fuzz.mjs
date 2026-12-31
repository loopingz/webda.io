#!/usr/bin/env node
/**
 * Change-gated fuzzing runner for Webda.io security-critical parsers and sanitizers.
 *
 * Usage:
 *   node scripts/run-fuzz.mjs --all --iterations=300
 *   node scripts/run-fuzz.mjs --since=<git-sha> --iterations=2500
 *   node scripts/run-fuzz.mjs --targets=ql,cloudevents --seed=42
 */
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { runTarget } from "./fuzz/engine.mjs";
import { loadFuzzTargets } from "./fuzz/targets.mjs";

const HARNESS_PATHS = ["scripts/fuzz/", "scripts/run-fuzz.mjs"];

/**
 * Parse CLI flags.
 * @param {string[]} argv
 */
function parseArgs(argv) {
  const opts = {
    all: false,
    since: undefined,
    targets: undefined,
    iterations: 500,
    seed: (Date.now() ^ (process.pid << 16)) >>> 0,
    crashDir: resolve(".webda/fuzz-crashes"),
    json: false
  };
  for (const arg of argv) {
    if (arg === "--all") opts.all = true;
    else if (arg === "--json") opts.json = true;
    else if (arg.startsWith("--since=")) opts.since = arg.slice("--since=".length) || undefined;
    else if (arg.startsWith("--targets=")) {
      opts.targets = arg
        .slice("--targets=".length)
        .split(",")
        .map(s => s.trim())
        .filter(Boolean);
    } else if (arg.startsWith("--iterations=")) {
      const n = Number.parseInt(arg.slice("--iterations=".length), 10);
      if (Number.isFinite(n) && n > 0) opts.iterations = n;
    } else if (arg.startsWith("--seed=")) {
      const n = Number.parseInt(arg.slice("--seed=".length), 10);
      if (Number.isFinite(n)) opts.seed = n >>> 0;
    } else if (arg.startsWith("--crash-dir=")) {
      opts.crashDir = resolve(arg.slice("--crash-dir=".length));
    }
  }
  return opts;
}

/**
 * Return changed file paths between `sinceSha` and `HEAD`, or null if `sinceSha` is invalid/unavailable.
 * @param {string | undefined} sinceSha
 * @returns {string[] | null}
 */
function getChangedFiles(sinceSha) {
  if (!sinceSha) return null;
  try {
    execFileSync("git", ["cat-file", "-e", `${sinceSha}^{commit}`], { stdio: "ignore" });
    const out = execFileSync("git", ["diff", "--name-only", `${sinceSha}..HEAD`], { encoding: "utf8" });
    return out
      .split("\n")
      .map(s => s.trim())
      .filter(Boolean);
  } catch {
    return null;
  }
}

/**
 * Check if any changed file matches a target's watch paths or the fuzz harness itself.
 * @param {string[]} changedFiles
 * @param {string[]} watchPaths
 */
function targetChanged(changedFiles, watchPaths) {
  const watched = [...HARNESS_PATHS, ...watchPaths];
  return changedFiles.some(file => watched.some(prefix => file === prefix || file.startsWith(prefix)));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const allTargets = await loadFuzzTargets();
  let selected = allTargets;
  const skipped = [];

  if (opts.targets?.length) {
    const wanted = new Set(opts.targets);
    selected = allTargets.filter(t => wanted.has(t.name));
    const missing = opts.targets.filter(n => !allTargets.some(t => t.name === n));
    if (missing.length) {
      console.error(`Unknown fuzz target(s): ${missing.join(", ")}`);
      process.exit(2);
    }
  } else if (!opts.all && opts.since) {
    const changed = getChangedFiles(opts.since);
    if (changed === null) {
      console.log(`Base SHA '${opts.since}' unavailable in git history — running all targets.`);
    } else if (changed.length === 0) {
      selected = [];
      skipped.push(...allTargets.map(t => t.name));
    } else {
      selected = [];
      for (const target of allTargets) {
        if (targetChanged(changed, target.watchPaths)) {
          selected.push(target);
        } else {
          skipped.push(target.name);
        }
      }
    }
  }

  if (!opts.json) {
    console.log(
      `Webda Fuzz Runner | seed=${opts.seed} iterations=${opts.iterations} | running=${selected.length} skipped=${skipped.length}`
    );
    if (skipped.length) {
      console.log(`Skipped unchanged targets: ${skipped.join(", ")}`);
    }
  }

  const results = [];
  let failed = false;
  for (let idx = 0; idx < selected.length; idx++) {
    const target = selected[idx];
    const res = await runTarget({
      name: target.name,
      generate: target.generate,
      run: target.run,
      maxMsPerInput: target.maxMsPerInput,
      iterations: opts.iterations,
      seed: (opts.seed + idx * 7919) >>> 0,
      crashDir: opts.crashDir
    });
    results.push(res);
    if (!opts.json) {
      const status = res.passed ? "PASS" : "FAIL";
      console.log(
        `  [${status}] ${res.name.padEnd(14)} ${String(res.iterations).padStart(5)} iters  total=${res.durationMs.toFixed(0)}ms  max=${res.maxInputMs.toFixed(1)}ms`
      );
      if (!res.passed) {
        console.error(`    Error: ${res.error}`);
        if (res.reproducerFile) {
          console.error(`    Reproducer saved: ${res.reproducerFile}`);
        }
      }
    }
    if (!res.passed) failed = true;
  }

  if (opts.json) {
    console.log(JSON.stringify({ seed: opts.seed, iterations: opts.iterations, skipped, results }, null, 2));
  }

  if (failed) {
    process.exit(1);
  }
}

await main();
