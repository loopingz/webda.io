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
  tablesOf,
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

test("the tables that a document asks for are listed with their rows", () => {
  assert.deepEqual(
    tablesOf(
      "<!-- webda-parameters: demo Demo/Service -->\n<!-- /webda-parameters -->\n\n" +
        "<!-- webda-parameters: demo Demo/Deployer only=a,b except=c -->\nold\n<!-- /webda-parameters -->\n"
    ),
    [{ service: "demo Demo/Service" }, { service: "demo Demo/Deployer", only: ["a", "b"], except: ["c"] }]
  );
  assert.deepEqual(tablesOf("No table"), []);
});

/**
 * Write a repository with packages, pages and a list of the parameters left out, and run a function on it
 * @param {Record<string, Record<string, string>>} allowed - the parameters left out on purpose
 * @param {(root: string, allowedFile: string) => void} run - what to do with the repository
 */
function withRepository(allowed, run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "webda-coverage-"));
  const service = (...names) => ({ Schema: { properties: Object.fromEntries(names.map(name => [name, {}])) } });
  const write = (file, content) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  };
  const table = (target, options = "") =>
    `<!-- webda-parameters: ${target}${options} -->\n<!-- /webda-parameters -->\n`;
  try {
    write(
      "packages/demo/webda.module.json",
      JSON.stringify({
        moddas: { "Demo/Service": service("type", "openapi", "url", "secret", "hidden", "retries") },
        deployers: { "Demo/Deployer": service("region") },
        beans: { "Demo/Bean": {} }
      })
    );
    // Names the service and a parameter, and asks for the table of the deployer
    write("packages/demo/README.md", `# Demo\n\n\`Demo/Service\`: set \`url\`.\n\n${table("demo Demo/Deployer")}`);
    // A page of the package
    write("docs/pages/Modules/demo/Guide.md", "`Service` takes `retries`.\n");
    // Names the parameter, not the service
    write("docs/pages/Modules/demo/Other.md", "Keep `hidden`.\n");
    // Written from the README of the package: not a page of its own
    write("docs/pages/Modules/demo/README.md", "`Service` `secret`\n");
    // Without a README: a page of the site is not one of the package, its table is
    write(
      "packages/other/webda.module.json",
      JSON.stringify({ moddas: { "Other/Service": service("url", "region", "port") } })
    );
    write(
      "docs/pages/Guide.md",
      `\`Service\` in a \`region\` with \`url\`.\n\n${table("other Other/Service", " only=port")}`
    );
    // The services of core are described in the pages of the site
    write(
      "packages/core/webda.module.json",
      JSON.stringify({
        moddas: { "Webda/HttpServer": service("port", "bind", "legacy"), "Webda/Router": service("port") }
      })
    );
    write(
      "docs/pages/Server.md",
      `\`HttpServer\` listens on \`port\`.\n\n${table("core Webda/Router", " except=port")}`
    );
    write("docs/pages/Modules/Modules.md", "`HttpServer` has `bind`.\n");
    // Not in a migration guide, nor in the page of another package
    write("docs/pages/Migration/Migration.md", "`HttpServer` had `legacy`, `Router` a `port`.\n");
    write("docs/pages/Modules/other/Other.md", "`HttpServer` had `legacy`.\n");
    // Not a module
    write("packages/plain/README.md", "# Plain\n\n`Service` `hidden`\n");
    write("docs/parameters-undocumented.json", JSON.stringify(allowed));
    run(root, path.join(root, "docs", "parameters-undocumented.json"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("a parameter is named in a table of its service, or with its service in a document of its package", () => {
  withRepository({}, root => {
    assert.deepEqual(listParameters(root), [
      { service: "core Webda/HttpServer", name: "bind", named: true },
      { service: "core Webda/HttpServer", name: "legacy", named: false },
      { service: "core Webda/HttpServer", name: "port", named: true },
      // The page that names `port` does not name the service, and its table leaves the parameter out
      { service: "core Webda/Router", name: "port", named: false },
      { service: "demo Demo/Deployer", name: "region", named: true },
      { service: "demo Demo/Service", name: "hidden", named: false },
      { service: "demo Demo/Service", name: "retries", named: true },
      { service: "demo Demo/Service", name: "secret", named: false },
      { service: "demo Demo/Service", name: "url", named: true },
      { service: "other Other/Service", name: "port", named: true },
      { service: "other Other/Service", name: "region", named: false },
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
      /^Parameters that the documentation of their service does not name:\ncore Webda\/HttpServer: legacy\ncore Webda\/Router: port\ndemo Demo\/Service: hidden\ndemo Demo\/Service: secret\nother Other\/Service: region\nother Other\/Service: url$/
    );
    assert.match(
      errors[1],
      /^Add a `webda-parameters` table of the service, or name the parameter and the service as code/
    );
    assert.match(errors[1], /add it to docs\/parameters-undocumented\.json when it is left out on purpose$/);
    assert.equal(errors.length, 2);
  });
  errors.length = 0;
  const listed = {
    "core Webda/HttpServer": { legacy: "internal" },
    "core Webda/Router": { port: "internal" },
    "demo Demo/Service": { hidden: "internal", secret: "internal", url: "internal" },
    "other Other/Service": { region: "internal", url: "internal" }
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
      "12 parameters of services, each in the documentation of its service or listed in docs/parameters-undocumented.json"
    ]);
  });
});

test("every parameter of the repository is documented, or listed with the reason it is not", () => {
  const run = spawnSync(process.execPath, [path.join(__dirname, "..", "parameters.js"), "--coverage"], {
    encoding: "utf8"
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^\d+ parameters of services, each in the documentation of its service or listed in/);
  const allowed = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "parameters-undocumented.json"), "utf8"));
  for (const [service, names] of Object.entries(allowed)) {
    for (const [name, reason] of Object.entries(names)) {
      assert.ok(typeof reason === "string" && reason.length > 10, `${service}: ${name} needs a reason`);
    }
  }
});
