const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { githubLinks, modulePage } = require("./readme-links");

// `--check` writes nothing: it builds each module page and fails when the one of pages/Modules differs
const check = process.argv.includes("--check");
const problems = [];

const readmeDir = fs.mkdtempSync(path.join(os.tmpdir(), "webda-typedoc-"));

/**
 * Copy a package README with its relative links turned into GitHub URLs, see githubLinks.
 * @param {string} packageName - folder under ../packages
 * @returns {string|undefined} the rewritten README path, or undefined when the package has none
 */
function linkSafeReadme(packageName) {
  const source = `../packages/${packageName}/README.md`;
  if (!fs.existsSync(source)) return undefined;
  const target = path.join(readmeDir, `${packageName}.md`);
  fs.writeFileSync(target, githubLinks(fs.readFileSync(source, "utf8"), packageName));
  return target;
}

// Clean dir
function cleanDir(dir) {
  if (fs.existsSync(dir)) {
    console.log(`Cleaning ${dir}`);
    fs.rmSync(dir, {
      recursive: true,
      force: true
    });
  }
}

function readPackageName(packageName) {
  const pkgPath = `../packages/${packageName}/package.json`;
  if (!fs.existsSync(pkgPath)) return `@webda/${packageName}`;
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  return typeof pkg.name === "string" ? pkg.name : `@webda/${packageName}`;
}

function extractVideoBlock(filePath) {
  if (!fs.existsSync(filePath)) return "";
  const existing = fs.readFileSync(filePath, "utf8");
  const match = existing.match(/<!--\s*webda-video:[^\n]+-->[\s\S]*?<!--\s*\/webda-video\s*-->/);
  return match ? `\n\n${match[0]}\n` : "";
}

function resolveEntry(packageName) {
  if (fs.existsSync(`../packages/${packageName}/src/index.ts`)) {
    return `../packages/${packageName}/src/index.ts`;
  }
  const pkgPath = `../packages/${packageName}/package.json`;
  if (!fs.existsSync(pkgPath)) return undefined;
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  if (typeof pkg.main === "string") {
    const candidate = pkg.main.replace(/^(\.\/)?(lib|dist)\//, "src/").replace(/\.js$/, ".ts");
    if (fs.existsSync(`../packages/${packageName}/${candidate}`)) {
      return `../packages/${packageName}/${candidate}`;
    }
  }
  return undefined;
}

fs.readdirSync("../packages")
  .filter(
    i =>
      !i.startsWith(".") &&
      resolveEntry(i) &&
      fs.existsSync(`../packages/${i}/node_modules`) &&
      // private packages (the shared debug UI) are not published, so they have no API page
      !JSON.parse(fs.readFileSync(`../packages/${i}/package.json`, "utf8")).private
  )
  .map(packageName => {
    const entry = resolveEntry(packageName);
    const out = check ? path.join(readmeDir, "out", packageName) : `typedoc/${packageName}`;
    cleanDir(out);
    console.log(`Building typedoc for ${packageName}`);
    try {
      const readme = linkSafeReadme(packageName);
      // The packages build with TypeScript 7, which typedoc does not support yet: it compiles with its own
      // TypeScript 5, whose diagnostics can differ. Type checking is the build's job, not the docs'.
      const typedocBin = path.join(path.dirname(require.resolve("typedoc/package.json")), "bin", "typedoc");
      execFileSync(
        process.execPath,
        [
          typedocBin,
          "--plugin",
          "typedoc-plugin-markdown",
          "--out",
          out,
          "--exclude",
          "**/*+(index|.spec|.e2e).ts",
          "--excludePrivate",
          "--hideBreadcrumbs",
          "--skipErrorChecking",
          ...(readme ? ["--readme", readme] : []),
          "--tsconfig",
          `../packages/${packageName}/tsconfig.json`,
          entry
        ],
        { stdio: "inherit" }
      );
    } catch (e) {
      console.warn(`Skipping ${packageName}: typedoc build failed`);
      problems.push(`${packageName}: typedoc build failed`);
      return;
    }
    if (!fs.existsSync(`${out}/README.md`)) {
      console.warn(`Skipping ${packageName}: no README.md produced`);
      problems.push(`${packageName}: no README.md produced`);
      return;
    }
    const targetPage = `pages/Modules/${packageName}/README.md`;
    const page = modulePage(fs.readFileSync(`${out}/README.md`, "utf8"), {
      packageName,
      npmName: readPackageName(packageName),
      videoBlock: extractVideoBlock(targetPage),
      hasPage: name => fs.existsSync(`../packages/${name}/README.md`) && fs.existsSync(`pages/Modules/${name}`)
    });
    if (check) {
      if (!fs.existsSync(targetPage) || fs.readFileSync(targetPage, "utf8") !== page.site) {
        problems.push(`${targetPage} is not the page generated from packages/${packageName}/README.md`);
      }
      return;
    }
    if (fs.existsSync(`../packages/${packageName}/CHANGELOG.md`)) {
      console.log(`Copying CHANGELOG for ${packageName}`);
      fs.copyFileSync(`../packages/${packageName}/CHANGELOG.md`, `typedoc/${packageName}/CHANGELOG.md`);
    }
    fs.mkdirSync(`pages/Modules/${packageName}`, { recursive: true });
    fs.writeFileSync(targetPage, page.site);
    let newReadme = page.typedoc;
    // Add globals to the README
    if (fs.existsSync(`typedoc/${packageName}/globals.md`)) {
      const globals = fs.readFileSync(`typedoc/${packageName}/globals.md`, "utf8").toString();
      newReadme += `\n\n${globals.split("\n").slice(6).join("\n")}`;
      // console.log("Removed globals.md for", packageName);
      //fs.unlinkSync(`typedoc/${packageName}/globals.md`);
    }

    console.log("Updating README for", packageName);
    fs.writeFileSync(`typedoc/${packageName}/README.md`, newReadme);
  });

if (check) {
  fs.rmSync(readmeDir, { recursive: true, force: true });
  if (problems.length) {
    console.error(problems.join("\n"));
    console.error("Edit packages/<package>/README.md, then run `pnpm run update:typedoc` in docs and commit both");
    process.exit(1);
  }
  console.log("The module pages are the ones generated from the package READMEs");
  process.exit(0);
}

// Need to replace ${ in all files but for now handle a case by case
["typedoc/core/interfaces/KeysRegistry.md"].forEach(file => {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW);
  } catch (err) {
    if (err.code === "ENOENT") return;
    throw err;
  }
  try {
    const content = fs.readFileSync(fd, "utf8").replace(/\$\{/g, "$\\{");
    fs.ftruncateSync(fd, 0);
    fs.writeSync(fd, content, 0, "utf8");
  } finally {
    fs.closeSync(fd);
  }
});
