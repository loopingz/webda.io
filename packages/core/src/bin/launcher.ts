#!/usr/bin/env node
/**
 * Global launcher for the `webda` CLI.
 *
 * When installed globally, this script detects a local @webda/core in the
 * current working directory and delegates to its CLI. If no local version
 * is found, it exits with an error.
 */
import { createRequire } from "node:module";
import { resolve, join } from "node:path";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { constants } from "node:os";
import { enableCompileCache } from "./compilecache.js";
import { isFolderUsed, markFolderUsed } from "./usedfolders.js";

const cwd = process.cwd();

// The shell asks for completions on Tab: the user did not ask to run the code of the folder
const completion = process.argv.includes("--get-yargs-completions");
if (completion && !isFolderUsed(cwd)) {
  process.exit(0);
}

// Try to find a local @webda/core bin
let localBin: string | undefined;

try {
  // Use createRequire from the cwd to resolve the local package
  const localRequire = createRequire(join(cwd, "package.json"));
  const corePath = localRequire.resolve("@webda/core");
  // corePath points to lib/index.js, navigate to lib/bin/cli.js
  const coreDir = resolve(corePath, "../..");
  const candidate = join(coreDir, "lib", "bin", "cli.js");
  if (existsSync(candidate)) {
    localBin = candidate;
  }
} catch {
  // @webda/core not resolvable from cwd
}

if (!localBin) {
  process.stderr.write(
    "This is not a Webda project folder (no local @webda/core found).\n" +
      "Make sure you are in a directory with @webda/core installed in node_modules.\n"
  );
  process.exit(1);
}

if (!completion) {
  markFolderUsed(cwd);
}

// Cache the compiled modules in <app>/.webda/compile-cache, the CLI child inherits it (opt out: WEBDA_COMPILE_CACHE=false)
enableCompileCache(cwd);

// Delegate to the local CLI with the same arguments
const child = spawn(process.execPath, [localBin, ...process.argv.slice(2)], {
  stdio: "inherit",
  cwd
});

// Forward stop signals: the CLI stops the application then exits (Kubernetes sends SIGTERM to PID 1 only)
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    child.kill(signal);
  });
}

child.on("exit", (code, signal) => {
  process.exit(code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 0));
});
