const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { extractBlocks, modeOf, checkSnippets, checkSubpath, webdaPackages } = require("../check-snippets.js");

const packagesDir = path.join(__dirname, "..", "..", "packages");
// The compiled declarations: the samples are checked against them
const built = fs.existsSync(path.join(packagesDir, "core", "lib", "index.d.ts"));

/**
 * Check blocks given as `[mode, code]` and return the messages of their problems
 * @param {...[string, string]} blocks - the mode and the code of each block
 * @returns {string[]} the messages
 */
function problemsOf(...blocks) {
  const snippets = blocks.map(([mode, code], index) => ({
    page: "page.md",
    line: index * 100 + 2,
    lang: "ts",
    mode,
    code
  }));
  return checkSnippets(snippets, {
    packagesDir,
    virtualDir: path.join(__dirname, "..", ".snippets"),
    ambient: fs.readFileSync(path.join(__dirname, "..", "check-snippets.ambient.d.ts"), "utf8")
  }).map(problem => `${problem.line}: ${problem.message}`);
}

test("blocks are extracted with their language, their info string and their line", () => {
  const blocks = extractBlocks(
    [
      "# Title",
      "",
      '```ts fragment title="a.ts"',
      "const a = 1;",
      "```",
      "",
      "  ~~~typescript",
      "  const b = 2;",
      "  ~~~",
      "```json",
      "{}",
      "```"
    ].join("\n")
  );
  assert.deepEqual(
    blocks.map(({ lang, meta, line, code }) => ({ lang, meta, line, code })),
    [
      { lang: "ts", meta: 'fragment title="a.ts"', line: 4, code: "const a = 1;" },
      { lang: "typescript", meta: "", line: 8, code: "const b = 2;" },
      { lang: "json", meta: "", line: 11, code: "{}" }
    ]
  );
});

test("a longer fence holds a shorter one", () => {
  const [block] = extractBlocks(["````md", "```ts", "x", "```", "````"].join("\n"));
  assert.equal(block.lang, "md");
  assert.equal(block.code, "```ts\nx\n```");
});

test("the mode is a word of the info string", () => {
  assert.equal(modeOf(""), "full");
  assert.equal(modeOf('title="src/a.ts"'), "full");
  assert.equal(modeOf('fragment title="src/a.ts"'), "fragment");
  assert.equal(modeOf("no-check"), "no-check");
  assert.equal(modeOf('title="a fragment"'), "full");
});

test("an import names a package, and a file that Node can load", () => {
  const packages = webdaPackages(packagesDir);
  assert.equal(checkSubpath("@webda/core", packages), undefined);
  assert.equal(checkSubpath("vitest", packages), undefined);
  assert.match(checkSubpath("@webda/nope", packages), /does not exist/);
  assert.match(checkSubpath("@webda/core/lib/test", packages), /directory|extension/);
  assert.match(checkSubpath("@webda/offline/nope", packages), /does not export/);
  assert.equal(checkSubpath("@webda/offline/client", packages), undefined);
});

test("a block checked in full compiles on its own", { skip: !built }, () => {
  assert.deepEqual(
    problemsOf(["full", 'import { WebdaError } from "@webda/core";\nthrow new WebdaError.NotFound("Unknown");']),
    []
  );
  const problems = problemsOf(
    ["full", 'import { WebdaError } from "@webda/core";\nthrow new WebdaError.Redirect("https://example.com");'],
    ["full", "const found = await Post.ref(slug).get();"]
  );
  assert.equal(problems.length, 3, problems.join("\n"));
  assert.match(problems[0], /^3: TS2554/);
  assert.match(problems[1], /^102: TS2304: Cannot find name 'Post'/);
  assert.match(problems[2], /^102: TS2304: Cannot find name 'slug'/);
});

test("a fragment may leave out its context, not misuse what it shows", { skip: !built }, () => {
  assert.deepEqual(
    problemsOf(
      [
        "fragment",
        'import { Post } from "./post.model.js";\nconst post = await Post.ref(slug).get();\nthis.log("INFO", post);'
      ],
      // Class members without their class, and a name of the framework that is not imported
      [
        "fragment",
        "@Operation()\nasync publish(destination: string): Promise<string> {\n  return this.slug + destination;\n}"
      ],
      ["fragment", 'count: number = 0;\n[WEBDA_PRIMARY_KEY] = ["uuid"] as const;']
    ),
    []
  );
  const problems = problemsOf(
    ["fragment", 'throw new WebdaError.Redirect("https://example.com");'],
    ["fragment", "const context = useContext();\ncontext.getUuid();"],
    ["fragment", "async publish(): Promise<void> { ... }"]
  );
  assert.match(problems[0], /^2: TS2554/);
  assert.match(problems[1], /^103: TS2339/);
  assert.ok(
    problems.slice(2).every(problem => /^202: /.test(problem)),
    problems.join("\n")
  );
  assert.ok(problems.length > 2);
});

test("a fragment declares what it calls and what it decorates with", { skip: !built }, () => {
  assert.deepEqual(
    problemsOf(
      // A name of a package that is not imported for the fragments, and names the rest of the file declares
      ["fragment", "const params = new HttpServerParameters();\nconst tar = generateTar([]);"],
      [
        "fragment",
        "// declared elsewhere: sendMail, Audited (decorator of the application)\n@Audited\nasync send() {\n  await sendMail(this.to);\n}"
      ],
      ["fragment", "const total = count + offset;\nconst item = new Item(other);"]
    ),
    []
  );
  const problems = problemsOf(
    ["fragment", "await sendMail(user.email);"],
    ["fragment", "@Audited()\nasync send() {}\n@Traced\nasync receive() {}"],
    ["fragment", "// declared elsewhere: sendMail\nconst text = render`hello`;"]
  );
  assert.equal(problems.length, 4, problems.join("\n"));
  assert.match(problems[0], /^2: 'sendMail' is called and the block does not declare it/);
  assert.match(problems[1], /^102: 'Audited' is used as a decorator/);
  assert.match(problems[2], /^104: 'Traced' is used as a decorator/);
  assert.match(problems[3], /^203: 'render' is called/);
});

test("the imports of a block that is not checked are still checked", { skip: !built }, () => {
  const problems = problemsOf(
    [
      "no-check",
      'import { Nope } from "@webda/core";\nimport { useSchemaDefaults } from "@webda/core/lib/test";\nnot typescript at all('
    ],
    [
      "no-check",
      'import { Service } from "@webda/core";\nimport { helper } from "./helper.js";\nnot typescript at all('
    ]
  );
  assert.equal(problems.length, 2, problems.join("\n"));
  assert.ok(
    problems.some(problem => /^3: .*directory/.test(problem)),
    problems.join("\n")
  );
  assert.ok(
    problems.some(problem => /^2: TS2305/.test(problem)),
    problems.join("\n")
  );
});
