// Run with `pnpm test` (node --test): the links of a package README once it is a page of the site.
const { test } = require("node:test");
const assert = require("node:assert");
const { githubLinks, siteLinks, modulePage } = require("../readme-links");

const hasPage = name => name !== "debug-ui";

/**
 * A package README as the site shows it
 * @param {string} content - README of the package
 * @param {string} packageName - folder under ../packages
 * @returns {string} the page
 */
function page(content, packageName) {
  return siteLinks(githubLinks(content, packageName), packageName, hasPage);
}

test("a relative link of a README is a GitHub link for typedoc", () => {
  assert.strictEqual(
    githubLinks("[core](../core) [spec](./src/a.spec.ts)", "aws"),
    "[core](https://github.com/loopingz/webda.io/tree/main/packages/core) " +
      "[spec](https://github.com/loopingz/webda.io/tree/main/packages/aws/src/a.spec.ts)"
  );
});

test("a link to a guide is a page of the site", () => {
  assert.strictEqual(
    page("[a](../../docs/pages/Concepts/Operations.md#rules) [b](../../docs/pages/Modules/iam/Policies.md)", "iam"),
    "[a](../../Concepts/Operations.md#rules) [b](Policies.md)"
  );
});

test("a link to another package is its page, when it has one", () => {
  assert.strictEqual(
    page("[a](../core) [b](../async/README.md#jobs) [c](../debug-ui) [d](../core/src/index.ts)", "aws"),
    "[a](../core/README.md) [b](../async/README.md#jobs) " +
      "[c](https://github.com/loopingz/webda.io/tree/main/packages/debug-ui) " +
      "[d](https://github.com/loopingz/webda.io/tree/main/packages/core/src/index.ts)"
  );
});

test("a link to the package itself stays on GitHub, an anchor of its README on the page", () => {
  assert.strictEqual(
    page("[a](https://github.com/loopingz/webda.io/tree/main/packages/aws) [b](./README.md#limits)", "aws"),
    "[a](https://github.com/loopingz/webda.io/tree/main/packages/aws) [b](#limits)"
  );
});

test("the API reference is a route of the site", () => {
  assert.strictEqual(page("[api](https://webda.io/typedoc/aws/)", "aws"), "[api](/typedoc/aws/)");
});

test("a module page is the README of the package between its header and its footer", () => {
  const rendered =
    "badges\n<!-- README_HEADER -->\n\n## Usage\n\n[core](https://github.com/loopingz/webda.io/tree/main/packages/core)\n" +
    "\n<!-- README_FOOTER -->\n\n## Sponsors\n";
  const { site, typedoc } = modulePage(rendered, {
    packageName: "aws",
    npmName: "@webda/aws",
    videoBlock: "",
    hasPage
  });
  assert.strictEqual(site, '---\nsidebar_label: "@webda/aws"\n---\n# aws\n\n## Usage\n\n[core](../core/README.md)\n');
  assert.strictEqual(
    typedoc,
    '---\nsidebar_label: "@webda/aws"\n---\n# aws\n\n## Usage\n\n[core](https://github.com/loopingz/webda.io/tree/main/packages/core)\n'
  );
});

test("a module page keeps its video unless the README has one, and links the index of typedoc to its routes", () => {
  const options = {
    packageName: "ql",
    npmName: "@webda/ql",
    videoBlock: "\n\n<!-- webda-video:a -->x<!-- /webda-video -->\n",
    hasPage
  };
  assert.strictEqual(
    modulePage("[Query](classes/Query.md#parse)\n", options).site,
    '---\nsidebar_label: "@webda/ql"\n---\n# ql\n\n<!-- webda-video:a -->x<!-- /webda-video -->\n\n[Query](/typedoc/ql/classes/Query#parse)\n'
  );
  assert.ok(!modulePage("<!-- webda-video:b -->y<!-- /webda-video -->\n", options).site.includes("webda-video:a"));
});
