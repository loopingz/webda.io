// Run with `pnpm test` (node --test): the links of a package README once it is a page of the site.
const { test } = require("node:test");
const assert = require("node:assert");
const { githubLinks, siteLinks } = require("../readme-links");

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
