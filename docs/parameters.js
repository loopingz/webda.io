/**
 * Write the parameter tables of the services from the schemas of their module.
 *
 * A table is asked for by a pair of comments, in the README of a package or in a page of `docs/pages`:
 *
 *     <!-- webda-parameters: aws Webda/CloudFormationDeployer -->
 *     <!-- /webda-parameters -->
 *
 * The first word is the folder of the package under `packages`, the second the type of the service, the deployer or
 * the bean in its `webda.module.json`. What is between the comments is replaced by a table with the name, the type,
 * the default and the description of each parameter, as the build wrote them from the source: a table never names a
 * parameter that the service does not have, nor a default that is not the one of the code.
 *
 * `only=a,b` keeps these parameters, `except=a,b` leaves these out (the ones a page describes at length elsewhere):
 *
 *     <!-- webda-parameters: mailer Webda/Mailer except=sender,templates -->
 *
 * Usage: node parameters.js [--check] [file ...] (defaults to the package READMEs and the pages of ./pages)
 *   --check  write nothing, fail when a table is not the generated one
 */
const fs = require("fs");
const path = require("path");

const MARKER =
  /(<!--\s*webda-parameters:\s*([^\s]+)\s+([^\s]+)((?:\s+(?:only|except)=[^\s]+)*)\s*-->)([\s\S]*?)(<!--\s*\/webda-parameters\s*-->)/g;

/** Parameters every service has: they say nothing about one of them */
const COMMON = new Set(["type", "openapi"]);

/**
 * Name of a schema type for a reader.
 *
 * @param {object} schema - the schema of a parameter
 * @returns {string} its type
 */
function typeOf(schema) {
  if (Array.isArray(schema.enum)) return schema.enum.map(value => JSON.stringify(value)).join(" \\| ");
  if (schema.anyOf || schema.oneOf) {
    return [...new Set((schema.anyOf || schema.oneOf).map(typeOf))].join(" \\| ");
  }
  if (Array.isArray(schema.type)) return schema.type.join(" \\| ");
  if (schema.type === "array") {
    const items = schema.items && !Array.isArray(schema.items) ? typeOf(schema.items) : "any";
    return items.includes("|") ? `(${items})[]` : `${items}[]`;
  }
  if (schema.type) return schema.type;
  return schema.$ref ? "object" : "any";
}

/**
 * Text of a description in a table cell: its first paragraph, on one line.
 *
 * @param {string} description - the description of the schema
 * @returns {string} the cell
 */
function describe(description = "") {
  return description
    .split(/\n\s*\n/)[0]
    .replace(/\s+/g, " ")
    .replace(/\{@link\s+([^}\s]+)[^}]*\}/g, "`$1`")
    .replace(/[\\|]/g, "\\$&")
    .replace(/([<{}])(?=(?:[^`]*`[^`]*`)*[^`]*$)/g, "\\$1")
    .trim();
}

/**
 * Build the table of the parameters of a schema.
 *
 * @param {object} schema - the schema of the parameters of a service
 * @param {{only?: string[], except?: string[]}} [filter] - the parameters to keep or to leave out
 * @returns {string} the Markdown table
 * @throws when the filter names a parameter that the schema does not have
 */
function parametersTable(schema, filter = {}) {
  const properties = schema.properties || {};
  for (const name of [...(filter.only || []), ...(filter.except || [])]) {
    if (!properties[name]) throw new Error(`'${name}' is not a parameter`);
  }
  const required = new Set(schema.required || []);
  const rows = Object.keys(properties)
    .filter(name => !COMMON.has(name))
    .filter(name => !filter.only || filter.only.includes(name))
    .filter(name => !filter.except || !filter.except.includes(name))
    .sort((a, b) => a.localeCompare(b))
    .map(name => {
      const property = properties[name];
      const fallback = property.default === undefined ? (required.has(name) ? "required" : "—") : null;
      const value = fallback ?? `\`${JSON.stringify(property.default)}\``;
      return `| \`${name}\` | ${typeOf(property)} | ${value.replace(/[\\|]/g, "\\$&")} | ${describe(property.description)} |`;
    });
  return ["| Parameter | Type | Default | Description |", "| --- | --- | --- | --- |", ...rows].join("\n");
}

/**
 * Schema of the parameters of a service of a package.
 *
 * @param {string} packagesDir - the `packages` folder
 * @param {string} packageName - folder of the package
 * @param {string} type - type of the service: `Webda/Mailer`
 * @returns {object} the schema
 * @throws when the module of the package does not have the service
 */
function schemaOf(packagesDir, packageName, type) {
  const file = path.join(packagesDir, packageName, "webda.module.json");
  if (!fs.existsSync(file)) throw new Error(`packages/${packageName} has no webda.module.json`);
  const module = JSON.parse(fs.readFileSync(file, "utf8"));
  const service = { ...module.beans, ...module.deployers, ...module.moddas }[type];
  if (!service || !service.Schema) throw new Error(`packages/${packageName} has no service ${type}`);
  return service.Schema;
}

/**
 * Fill the parameter tables of a document.
 *
 * @param {string} content - the Markdown source
 * @param {string} packagesDir - the `packages` folder
 * @returns {string} the document with its tables written again
 */
function fillParameters(content, packagesDir) {
  return content.replace(MARKER, (_match, open, packageName, type, options, _former, close) => {
    const filter = {};
    for (const option of options.trim().split(/\s+/).filter(Boolean)) {
      const [key, value] = option.split("=");
      filter[key] = value.split(",");
    }
    return `${open}\n\n${parametersTable(schemaOf(packagesDir, packageName, type), filter)}\n\n${close}`;
  });
}

/**
 * List the documents that may hold a table: the README of the packages and the pages, the module pages aside since
 * they are written from the READMEs.
 *
 * @param {string} root - the repository
 * @returns {string[]} the files
 */
function documents(root) {
  const walk = folder =>
    fs.readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) return ["node_modules", "typedoc"].includes(entry.name) ? [] : walk(full);
      return /\.mdx?$/.test(entry.name) ? [full] : [];
    });
  const generated = name =>
    /^README\.md$/.test(path.basename(name)) && /pages[\\/]Modules[\\/][^\\/]+$/.test(path.dirname(name));
  const readmes = fs
    .readdirSync(path.join(root, "packages"))
    .map(name => path.join(root, "packages", name, "README.md"))
    .filter(file => fs.existsSync(file));
  return [...readmes, ...walk(path.join(root, "docs", "pages")).filter(file => !generated(file))];
}

/**
 * Command line entry point.
 *
 * @param {string[]} argv - the arguments
 * @returns {number} the exit code
 */
function main(argv) {
  const check = argv.includes("--check");
  const root = path.join(__dirname, "..");
  const targets = argv.filter(arg => !arg.startsWith("--")).map(arg => path.resolve(arg));
  const stale = [];
  for (const file of targets.length ? targets : documents(root)) {
    const content = fs.readFileSync(file, "utf8");
    let filled;
    try {
      filled = fillParameters(content, path.join(root, "packages"));
    } catch (err) {
      console.error(`${path.relative(root, file)}: ${err.message}`);
      return 1;
    }
    if (filled === content) continue;
    if (check) {
      stale.push(path.relative(root, file));
      continue;
    }
    console.log(`Updating ${path.relative(root, file)}`);
    fs.writeFileSync(file, filled);
  }
  if (stale.length) {
    console.error(`The parameter tables are not the ones of the schemas:\n${stale.join("\n")}`);
    console.error("Run `pnpm run update:parameters` in docs, then `pnpm run update:typedoc`, and commit the result");
    return 1;
  }
  return 0;
}

module.exports = { parametersTable, fillParameters, typeOf, describe };

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
