const fs = require("fs");

// `--check` writes nothing: it fails when a README does not have the current header and footer
const check = process.argv.includes("--check");
const stale = [];
const header = fs.readFileSync("README.header.md", "utf8");
const footer = fs.readFileSync("README.footer.md", "utf8");
function updateReadme(content, package, isRoot = false) {
  // A private package (the repository root) is not on npm: no npm badge
  let template = package.private ? header.replace(/^\[!\[npm\].*\n/m, "") : header;
  if (isRoot) {
    template = template
      .replace(/^# \{\{name\}\} module/m, "# Webda.io")
      .replace(/^This module is part of Webda Application Framework that /m, "Webda Application Framework ");
  }
  const newHeader = template.replace(/{{name}}/g, package.name).replace(/{{description}}/g, package.description);
  const newFooter = footer.replace(/{{name}}/g, package.name);
  // Markers are matched with any surrounding blank lines, so the output stays stable after prettier
  const headerMatch = content.match(/\n*<!-- README_HEADER -->\n*/);
  if (headerMatch) {
    content = content.substring(headerMatch.index + headerMatch[0].length);
  }
  // Remove title if exists
  if (content.startsWith(`# ${package.name}\n`)) {
    content = content.substring(package.name.length + 3).replace(/^\n+/, "");
  }
  const footerMatch = content.match(/\n*<!-- README_FOOTER -->\n*/);
  if (footerMatch) {
    content = content.substring(0, footerMatch.index);
  }
  content = content.replace(/\s+$/, "");
  return `${newHeader}\n<!-- README_HEADER -->\n\n${content}\n\n<!-- README_FOOTER -->\n\n${newFooter}`;
}

function handleReadme(packagePath, isRoot = false) {
  const package = require(`${packagePath}/package.json`);
  if (!isRoot && package.private) return;
  let readme = "";
  if (fs.existsSync(`${packagePath}/README.md`)) {
    readme = fs.readFileSync(`${packagePath}/README.md`, "utf8").toString();
  }
  const newReadme = updateReadme(readme, package, isRoot);
  if (readme !== newReadme) {
    if (check) {
      stale.push(`${packagePath}/README.md`);
      return;
    }
    console.log(`Updating ${packagePath}/README.md`);
    fs.writeFileSync(`${packagePath}/README.md`, newReadme);
  }
}

fs.readdirSync("../packages")
  .filter(i => !i.startsWith(".") && fs.existsSync(`../packages/${i}/package.json`))
  .map(packageName => {
    handleReadme(`../packages/${packageName}`);
  });
handleReadme(`..`, true);

if (stale.length) {
  console.error(`Not generated with the current header and footer:\n${stale.join("\n")}`);
  console.error("Run `pnpm run update:readme` in docs and commit the result");
  process.exit(1);
}
