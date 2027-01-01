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
 * `--coverage` checks that no parameter is left out of the documentation: every parameter of every service of the
 * `webda.module.json` files is named, in a code span or in a block of code (a configuration sample, a generated
 * table), in the README of its package or in a page of `docs/pages`. The ones left out on purpose are listed, by package and service and each with its reason, in
 * `parameters-undocumented.json`; an entry of that file that is documented, or that names a parameter that does not
 * exist any more, fails the check too, so the list only shrinks.
 *
 * Usage: node parameters.js [--check | --coverage] [file ...] (defaults to the package READMEs and the pages of ./pages)
 *   --check     write nothing, fail when a table is not the generated one
 *   --coverage  write nothing, fail when a parameter of a service is named in no document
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
 * Names that a document writes as code: the words of its code spans and of its fenced blocks (the configuration
 * samples, the generated tables). A word of the prose names nothing: `port` is a parameter, port is not.
 *
 * @param {string} content - the Markdown source
 * @returns {Set<string>} the names
 */
function namesOf(content) {
  const code = content.match(/(`{3,}|~{3,})[\s\S]*?\1|`[^`\n]+`/g) || [];
  return new Set(code.flatMap(text => text.match(/[\w$]+/g) || []));
}

/**
 * List the parameters of the services of the packages, with whether a document names them.
 *
 * @param {string} packagesDir - the `packages` folder
 * @param {Set<string>[]} pages - the names of each page of the documentation, see namesOf
 * @returns {{service: string, name: string, named: boolean}[]} one entry per parameter, the service as
 *   `<package folder> <Service type>`
 */
function listParameters(packagesDir, pages) {
  const parameters = [];
  for (const packageName of fs.readdirSync(packagesDir).sort()) {
    const file = path.join(packagesDir, packageName, "webda.module.json");
    if (!fs.existsSync(file)) continue;
    const module = JSON.parse(fs.readFileSync(file, "utf8"));
    const readme = path.join(packagesDir, packageName, "README.md");
    const documents = [...(fs.existsSync(readme) ? [namesOf(fs.readFileSync(readme, "utf8"))] : []), ...pages];
    const services = { ...module.beans, ...module.deployers, ...module.moddas };
    for (const type of Object.keys(services).sort()) {
      const properties = (services[type].Schema && services[type].Schema.properties) || {};
      for (const name of Object.keys(properties).sort()) {
        if (COMMON.has(name)) continue;
        parameters.push({
          service: `${packageName} ${type}`,
          name,
          named: documents.some(names => names.has(name))
        });
      }
    }
  }
  return parameters;
}

/**
 * Compare the parameters that no document names with the ones that are left out on purpose.
 *
 * @param {{service: string, name: string, named: boolean}[]} parameters - as returned by listParameters
 * @param {Record<string, Record<string, string>>} allowed - by service, the parameters left out on purpose with the
 *   reason of each
 * @returns {{missing: string[], stale: string[]}} the parameters to document, and the entries of the list to remove,
 *   each as `<package folder> <Service type>: <parameter>`
 */
function checkCoverage(parameters, allowed) {
  const known = new Map(parameters.map(parameter => [`${parameter.service}: ${parameter.name}`, parameter.named]));
  const listed = new Set(
    Object.entries(allowed).flatMap(([service, names]) => Object.keys(names).map(name => `${service}: ${name}`))
  );
  return {
    missing: [...known].filter(([key, named]) => !named && !listed.has(key)).map(([key]) => key),
    stale: [...listed].filter(key => known.get(key) !== false)
  };
}

/**
 * Check that every parameter of every service is named in a document, or listed as left out on purpose.
 *
 * @param {string} root - the repository
 * @param {string} allowedFile - the JSON file of the parameters left out on purpose
 * @returns {number} the exit code
 */
function coverage(root, allowedFile) {
  const packagesDir = path.join(root, "packages");
  const pages = documents(root)
    .filter(file => !file.startsWith(packagesDir + path.sep))
    .map(file => namesOf(fs.readFileSync(file, "utf8")));
  const parameters = listParameters(packagesDir, pages);
  const { missing, stale } = checkCoverage(parameters, JSON.parse(fs.readFileSync(allowedFile, "utf8")));
  const list = path.relative(root, allowedFile);
  if (missing.length) {
    console.error(`Parameters named in no document:\n${missing.join("\n")}`);
    console.error(
      "Name each one in the README of its package or in a page, with a `webda-parameters` table for instance, " +
        `or add it to ${list} when it is left out on purpose`
    );
  }
  if (stale.length) {
    console.error(`Listed in ${list}, but documented or not a parameter any more:\n${stale.join("\n")}`);
    console.error("Remove them from the list");
  }
  if (missing.length || stale.length) return 1;
  console.log(`${parameters.length} parameters of services, each named in a document or listed in ${list}`);
  return 0;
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
  if (argv.includes("--coverage")) return coverage(root, path.join(__dirname, "parameters-undocumented.json"));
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

module.exports = {
  parametersTable,
  fillParameters,
  typeOf,
  describe,
  namesOf,
  listParameters,
  checkCoverage,
  coverage
};

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
