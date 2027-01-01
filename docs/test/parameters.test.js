// Run with `pnpm test` (node --test): the parameter tables written from the schemas of the modules.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { spawnSync } = require("node:child_process");
const {
  parametersTable,
  fillParameters,
  typeOf,
  describe,
  namesOf,
  listParameters,
  checkCoverage,
  coverage
} = require("../parameters.js");

const schema = {
  required: ["type", "audience"],
  properties: {
    type: { type: "string", description: "Type of the service" },
    openapi: { type: "object" },
    worker: { type: "boolean", default: true, description: "Run the worker\non this replica\n\nA second paragraph" },
    audience: { type: "string", description: "Expected audience, see {@link Verifier}" },
    mode: { enum: ["a", "b"], default: "a", description: "Either a | b, or {both} like `{x}` <here>" },
    hosts: { type: "array", items: { type: "string" }, default: [] },
    limit: { anyOf: [{ type: "string" }, { type: "number" }], default: "10M" },
    options: { $ref: "#/definitions/options" }
  }
};

test("a table has the name, the type, the default and the first paragraph of each parameter", () => {
  assert.equal(
    parametersTable(schema),
    [
      "| Parameter | Type | Default | Description |",
      "| --- | --- | --- | --- |",
      "| `audience` | string | required | Expected audience, see `Verifier` |",
      "| `hosts` | string[] | `[]` |  |",
      '| `limit` | string \\| number | `"10M"` |  |',
      '| `mode` | "a" \\| "b" | `"a"` | Either a \\| b, or \\{both\\} like `{x}` \\<here> |',
      "| `options` | object | — |  |",
      "| `worker` | boolean | `true` | Run the worker on this replica |"
    ].join("\n")
  );
});

test("only and except choose the rows, and refuse a parameter that does not exist", () => {
  assert.deepEqual(
    parametersTable(schema, { only: ["worker", "hosts"] })
      .split("\n")
      .slice(2)
      .map(row => row.split("`")[1]),
    ["hosts", "worker"]
  );
  assert.equal(
    parametersTable(schema, { except: ["worker", "hosts", "limit", "mode", "options"] }).split("\n").length,
    3
  );
  assert.throws(() => parametersTable(schema, { except: ["nope"] }), /'nope' is not a parameter/);
});

test("the types and the descriptions are written for a table cell", () => {
  assert.equal(
    typeOf({ type: "array", items: { anyOf: [{ type: "string" }, { type: "number" }] } }),
    "(string \\| number)[]"
  );
  assert.equal(typeOf({ type: ["string", "number"] }), "string \\| number");
  assert.equal(typeOf({}), "any");
  assert.equal(describe(undefined), "");
});

test("the tables of a document are written again from the module of the package", () => {
  const packagesDir = fs.mkdtempSync(path.join(os.tmpdir(), "webda-parameters-"));
  fs.mkdirSync(path.join(packagesDir, "demo"));
  fs.writeFileSync(
    path.join(packagesDir, "demo", "webda.module.json"),
    JSON.stringify({
      moddas: { "Demo/Service": { Schema: schema } },
      deployers: { "Demo/Deployer": { Schema: schema } }
    })
  );
  try {
    const document =
      "# Demo\n\n<!-- webda-parameters: demo Demo/Service only=worker -->\nold table\n<!-- /webda-parameters -->\n\n" +
      "<!-- webda-parameters: demo Demo/Deployer except=worker,hosts,limit,mode,options -->\n<!-- /webda-parameters -->\n";
    const filled = fillParameters(document, packagesDir);
    assert.ok(!filled.includes("old table"));
    assert.match(
      filled,
      /only=worker -->\n\n\| Parameter .*\n.*\n\| `worker` \| boolean \| `true` \| Run the worker on this replica \|\n\n<!-- \/webda-parameters -->/
    );
    assert.match(filled, /options -->\n\n\| Parameter .*\n.*\n\| `audience` .*\n\n<!-- \/webda-parameters -->\n$/);
    assert.equal(fillParameters(filled, packagesDir), filled);
    assert.throws(
      () => fillParameters(document.replace("Demo/Service", "Demo/Nope"), packagesDir),
      /has no service Demo\/Nope/
    );
    assert.throws(
      () => fillParameters(document.replace("demo Demo/Service", "nope Demo/Service"), packagesDir),
      /has no webda.module.json/
    );
  } finally {
    fs.rmSync(packagesDir, { recursive: true, force: true });
  }
});

test("the tables of the repository are the ones of the schemas", () => {
  const root = path.join(__dirname, "..", "..");
  for (const file of ["packages/aws/README.md", "packages/mailer/README.md", "packages/workflow/README.md"]) {
    const content = fs.readFileSync(path.join(root, file), "utf8");
    assert.match(content, /<!-- webda-parameters: /, file);
    assert.equal(fillParameters(content, path.join(root, "packages")), content, file);
  }
});

test("a document names what it writes as code, not the words of its prose", () => {
  const names = namesOf(
    [
      "The port is set with `port`, or `HttpServer.bind`: `keepAliveTimeout: 5000`.",
      "",
      "```json",
      '{ "services": { "Http": { "trustedProxies": ["10.0.0.0/8"] } } }',
      "```",
      "",
      "~~~yaml",
      "healthPath: /health",
      "~~~",
      "",
      "| `$schema` | string |"
    ].join("\n")
  );
  for (const name of ["port", "bind", "HttpServer", "keepAliveTimeout", "trustedProxies", "healthPath", "$schema"]) {
    assert.ok(names.has(name), name);
  }
  assert.ok(!names.has("set"));
  assert.ok(!names.has("The"));
  assert.equal(namesOf("No code here").size, 0);
});

/**
 * Write a repository with two packages, one page and a list of the parameters left out, and run a function on it
 * @param {Record<string, Record<string, string>>} allowed - the parameters left out on purpose
 * @param {(root: string, allowedFile: string) => void} run - what to do with the repository
 */
function withRepository(allowed, run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "webda-coverage-"));
  const service = (...names) => ({ Schema: { properties: Object.fromEntries(names.map(name => [name, {}])) } });
  try {
    for (const name of ["demo", "other", "plain"]) fs.mkdirSync(path.join(root, "packages", name), { recursive: true });
    fs.mkdirSync(path.join(root, "docs", "pages", "Modules", "demo"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "packages", "demo", "webda.module.json"),
      JSON.stringify({
        moddas: { "Demo/Service": service("type", "openapi", "url", "secret", "hidden") },
        deployers: { "Demo/Deployer": service("region") },
        beans: { "Demo/Bean": {} }
      })
    );
    fs.writeFileSync(path.join(root, "packages", "demo", "README.md"), "# Demo\n\nSet `url`.\n");
    // Without a README: only the pages document it
    fs.writeFileSync(
      path.join(root, "packages", "other", "webda.module.json"),
      JSON.stringify({ moddas: { "Other/Service": service("url", "region") } })
    );
    // Not a module
    fs.writeFileSync(path.join(root, "packages", "plain", "README.md"), "# Plain\n\n`hidden`\n");
    fs.writeFileSync(path.join(root, "docs", "pages", "Guide.md"), "Deploy in a `region`.\n");
    // Written from the README of the package: not a page of its own
    fs.writeFileSync(path.join(root, "docs", "pages", "Modules", "demo", "README.md"), "`secret`\n");
    const allowedFile = path.join(root, "docs", "parameters-undocumented.json");
    fs.writeFileSync(allowedFile, JSON.stringify(allowed));
    run(root, allowedFile);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("a parameter is named in the README of its package or in a page", () => {
  withRepository({}, root => {
    const pages = [namesOf(fs.readFileSync(path.join(root, "docs", "pages", "Guide.md"), "utf8"))];
    assert.deepEqual(listParameters(path.join(root, "packages"), pages), [
      { service: "demo Demo/Deployer", name: "region", named: true },
      { service: "demo Demo/Service", name: "hidden", named: false },
      { service: "demo Demo/Service", name: "secret", named: false },
      { service: "demo Demo/Service", name: "url", named: true },
      { service: "other Other/Service", name: "region", named: true },
      // The README of another package does not document it
      { service: "other Other/Service", name: "url", named: false }
    ]);
  });
});

test("a parameter is documented or listed with its reason, and the list has nothing else", () => {
  const parameters = [
    { service: "demo Demo/Service", name: "url", named: true },
    { service: "demo Demo/Service", name: "secret", named: false },
    { service: "demo Demo/Service", name: "hidden", named: false }
  ];
  assert.deepEqual(checkCoverage(parameters, {}), {
    missing: ["demo Demo/Service: secret", "demo Demo/Service: hidden"],
    stale: []
  });
  assert.deepEqual(checkCoverage(parameters, { "demo Demo/Service": { secret: "internal", hidden: "internal" } }), {
    missing: [],
    stale: []
  });
  // Documented since, removed from the service, or a service that does not exist
  assert.deepEqual(
    checkCoverage(parameters, {
      "demo Demo/Service": { secret: "internal", url: "internal", gone: "internal" },
      "demo Demo/Gone": { url: "internal" }
    }),
    {
      missing: ["demo Demo/Service: hidden"],
      stale: ["demo Demo/Service: url", "demo Demo/Service: gone", "demo Demo/Gone: url"]
    }
  );
});

test("the check of the coverage fails on a parameter that is not documented and on a list that is not current", t => {
  const errors = [];
  const logs = [];
  t.mock.method(console, "error", message => errors.push(message));
  t.mock.method(console, "log", message => logs.push(message));
  withRepository({}, (root, allowedFile) => {
    assert.equal(coverage(root, allowedFile), 1);
    assert.match(
      errors[0],
      /^Parameters named in no document:\ndemo Demo\/Service: hidden\ndemo Demo\/Service: secret\nother Other\/Service: url$/
    );
    assert.match(errors[1], /or add it to docs\/parameters-undocumented\.json when it is left out on purpose/);
    assert.equal(errors.length, 2);
  });
  errors.length = 0;
  const listed = {
    "demo Demo/Service": { hidden: "internal", secret: "internal", url: "internal" },
    "other Other/Service": { url: "internal" }
  };
  withRepository(listed, (root, allowedFile) => {
    assert.equal(coverage(root, allowedFile), 1);
    assert.match(
      errors[0],
      /^Listed in docs\/parameters-undocumented\.json, but documented or not a parameter any more:\ndemo Demo\/Service: url$/
    );
    assert.equal(errors[1], "Remove them from the list");
    assert.equal(errors.length, 2);
  });
  delete listed["demo Demo/Service"].url;
  withRepository(listed, (root, allowedFile) => {
    assert.equal(coverage(root, allowedFile), 0);
    assert.deepEqual(logs, [
      "6 parameters of services, each named in a document or listed in docs/parameters-undocumented.json"
    ]);
  });
});

test("every parameter of the repository is documented, or listed with the reason it is not", () => {
  const run = spawnSync(process.execPath, [path.join(__dirname, "..", "parameters.js"), "--coverage"], {
    encoding: "utf8"
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^\d+ parameters of services, each named in a document or listed in/);
  const allowed = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "parameters-undocumented.json"), "utf8"));
  for (const [service, names] of Object.entries(allowed)) {
    for (const [name, reason] of Object.entries(names)) {
      assert.ok(typeof reason === "string" && reason.length > 10, `${service}: ${name} needs a reason`);
    }
  }
});
