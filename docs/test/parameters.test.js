// Run with `pnpm test` (node --test): the parameter tables written from the schemas of the modules.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { parametersTable, fillParameters, typeOf, describe } = require("../parameters.js");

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
