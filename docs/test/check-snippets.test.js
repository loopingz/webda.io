const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const {
  extractBlocks,
  modeOf,
  checkSnippets,
  checkSubpath,
  collectUnchecked,
  uncheckedProblem,
  webdaPackages
} = require("../check-snippets.js");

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

test("the language of a block ends where the options of the highlighter start", () => {
  const blocks = extractBlocks(
    [
      "```ts{1,3}",
      "a",
      "```",
      "```TS:title fragment",
      "b",
      "```",
      "```js{2} no-check",
      "c",
      "```",
      "```c++",
      "d",
      "```"
    ].join("\n")
  );
  assert.deepEqual(
    blocks.map(({ lang, meta }) => ({ lang, meta })),
    [
      { lang: "ts", meta: "{1,3}" },
      { lang: "ts", meta: ":title fragment" },
      { lang: "js", meta: "{2} no-check" },
      { lang: "c++", meta: "" }
    ]
  );
  // A block that used to be skipped, its language being none that is known
  const [first, second] = blocks;
  assert.deepEqual([modeOf(first.meta), modeOf(second.meta)], ["full", "fragment"]);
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
  assert.equal(checkSubpath("@webda/core/test", packages), undefined);
  assert.equal(checkSubpath("@webda/core/lib/test", packages), undefined);
  assert.equal(checkSubpath("@webda/core/lib/test/index.js", packages), undefined);
  assert.match(checkSubpath("@webda/core/lib/sealed", packages), /directory|extension/);
  assert.match(checkSubpath("@webda/core/nope", packages), /does not export/);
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
      'import { Nope } from "@webda/core";\nimport { sealValue } from "@webda/core/lib/sealed";\nnot typescript at all('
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

/**
 * Tell why a block of a language that is not compiled is refused
 * @param {string} lang - the language of the fence, empty without one
 * @param {string} code - the code of the block
 * @returns {string | undefined} the reason
 */
function uncheckedOf(lang, code) {
  return uncheckedProblem(require("typescript"), { lang, code });
}

test("a block without a language does not hold code", () => {
  assert.match(uncheckedOf("", "class A extends Base {}"), /a block without a language holds code/);
  assert.match(uncheckedOf("", "const a = 1;"), /holds code/);
  assert.match(uncheckedOf("", "function a() {}"), /holds code/);
  assert.match(uncheckedOf("", 'import fs from "node:fs";'), /holds code/);
  assert.match(uncheckedOf("", "export { a };"), /holds code/);
  assert.match(uncheckedOf("", "export default a;"), /holds code/);
  // What does not parse is not code, and a text that parses declares nothing
  assert.equal(uncheckedOf("", "webda openapi --output myapi.json"), undefined);
  assert.equal(uncheckedOf("", "src/\n  models/\n  services/"), undefined);
  assert.equal(uncheckedOf("", "status: ok"), undefined);
  assert.equal(uncheckedOf("", "MyModel.create({...});"), undefined);
});

test("a block without a language does not hold statements that run", () => {
  assert.match(uncheckedOf("", "await Post.ref(uuid).get();"), /a block without a language holds code/);
  assert.match(uncheckedOf("", "useService('Mailer').send(mail);"), /holds code/);
  assert.match(uncheckedOf("", "new Core(application);"), /holds code/);
  assert.match(uncheckedOf("", "posts.filter(post => post.draft);"), /holds code/);
  assert.match(uncheckedOf("", "if (post.draft) post.title;"), /holds code/);
  assert.match(uncheckedOf("", "{\n  publish();\n}"), /holds code/);
  assert.match(uncheckedOf("", "retry: publish();"), /holds code/);
  assert.match(uncheckedOf("", "post.draft ? 1 : later => later;"), /holds code/);
  // A query, a line of a configuration file, a route, a text: they parse and run nothing
  assert.equal(uncheckedOf("", "status = 'published'\nviewCount >= 100"), undefined);
  assert.equal(uncheckedOf("", "GET /posts"), undefined);
  assert.equal(uncheckedOf("", "{\n  status: ok\n}"), undefined);
  assert.equal(uncheckedOf("", ";"), undefined);
  // JavaScript may run what it wants
  assert.equal(uncheckedOf("js", "await Post.ref(uuid).get();"), undefined);
});

test("the methods of a class written without it are code", () => {
  const method = "async publish() {\n  await this.save();\n}";
  assert.match(uncheckedOf("", method), /a block without a language holds code/);
  assert.match(uncheckedOf("", `@Action()\n${method}`), /a block without a language holds TypeScript/);
  assert.match(uncheckedOf("js", `@Action()\n${method}`), /a \`js\` block holds TypeScript/);
  assert.match(uncheckedOf("", "get title() {\n  return this.name;\n}"), /holds code/);
  assert.match(uncheckedOf("", "constructor() {\n  super();\n}"), /holds code/);
  assert.match(
    uncheckedOf("", "title: string;\n\nrename(title: string): void {\n  this.title = title;\n}"),
    /holds TypeScript/
  );
  // JavaScript methods in a JavaScript block
  assert.equal(uncheckedOf("js", method), undefined);
  // Properties alone are what a text with colons parses to, and an overload has no body
  assert.equal(uncheckedOf("", "name?: value;\nage?: other;"), undefined);
  assert.equal(uncheckedOf("", "name?: value;\npublish(): void;"), undefined);
  // What closes the class it would be compiled in is not a list of members
  assert.equal(uncheckedOf("", "publish() {}\n}\nclass Other {\npublish() {}"), undefined);
  assert.equal(uncheckedOf("", "publish() {\n  echo published\n}"), undefined);
});

test("a block without a language or in JavaScript does not hold TypeScript", () => {
  assert.match(uncheckedOf("", "class User {\n  email: string;\n}"), /a block without a language holds TypeScript/);
  assert.match(uncheckedOf("js", "const a: number = 1;"), /a `js` block holds TypeScript: use `ts`/);
  assert.match(uncheckedOf("javascript", "interface A {}"), /holds TypeScript/);
  assert.match(uncheckedOf("jsx", "type A = string;"), /holds TypeScript/);
  assert.match(uncheckedOf("mjs", "enum A {}"), /holds TypeScript/);
  assert.match(uncheckedOf("cjs", "const a = b as any;"), /holds TypeScript/);
  assert.match(uncheckedOf("js", "const a = b satisfies C;"), /holds TypeScript/);
  assert.match(uncheckedOf("js", "a!.b();"), /holds TypeScript/);
  assert.match(uncheckedOf("js", "class A {\n  @Operation()\n  run() {}\n}"), /holds TypeScript/);
  assert.match(uncheckedOf("js", "class A extends Base<string> {}"), /holds TypeScript/);
  assert.match(uncheckedOf("js", "class A implements B {}"), /holds TypeScript/);
  // JavaScript stays JavaScript
  assert.equal(uncheckedOf("js", "class A extends Base {}\nconst a = new A();\nexport default a;"), undefined);
  assert.equal(uncheckedOf("javascript", "not javascript at all("), undefined);
});

test("a block without a language or in JavaScript does not import a package of the repository", () => {
  assert.match(
    uncheckedOf("js", 'import { Service } from "@webda/core";'),
    /a `js` block imports a @webda\/\* package/
  );
  assert.match(uncheckedOf("", "import '@webda/core';\nnot code("), /a block without a language imports/);
  assert.match(uncheckedOf("cjs", 'const { Service } = require("@webda/core");'), /imports/);
  assert.match(uncheckedOf("mjs", 'const core = await import("@webda/core");'), /imports/);
  assert.equal(uncheckedOf("js", 'import express from "express";'), undefined);
});

test("the blocks in another language are left alone", () => {
  assert.equal(uncheckedOf("ts", "const a: number = 1;"), undefined);
  assert.equal(uncheckedOf("text", "const a: number = 1;"), undefined);
  assert.equal(uncheckedOf("bash", "node -e 'require(\"@webda/core\")'"), undefined);
});

test("the pages are searched for the blocks that should be compiled", () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "webda-snippets-"));
  try {
    fs.mkdirSync(path.join(folder, "sub"));
    fs.writeFileSync(path.join(folder, "fine.md"), "```text\nconst a: number = 1;\n```\n```js\nconst a = 1;\n```\n");
    fs.writeFileSync(
      path.join(folder, "sub", "page.md"),
      [
        "# Title",
        "",
        "```",
        "class A {",
        "  name: string;",
        "}",
        "```",
        "",
        "```js",
        'import "@webda/core";',
        "```"
      ].join("\n")
    );
    assert.deepEqual(collectUnchecked([folder], folder), [
      {
        page: path.join("sub", "page.md"),
        block: 4,
        line: 4,
        mode: "no language",
        message:
          "a block without a language holds TypeScript: use `ts`, with `fragment` or `no-check` when it cannot " +
          "compile on its own"
      },
      {
        page: path.join("sub", "page.md"),
        block: 10,
        line: 10,
        mode: "js",
        message:
          "a `js` block imports a @webda/* package: use `ts`, with `fragment` or `no-check` when it cannot compile " +
          "on its own"
      }
    ]);
    // The command fails on them, and names the page and the line
    const run = spawnSync(process.execPath, [path.join(__dirname, "..", "check-snippets.js"), folder], {
      encoding: "utf8"
    });
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /page\.md:4 \[no language\] a block without a language holds TypeScript/);
    assert.match(run.stderr, /page\.md:10 \[js\] a `js` block imports/);
    assert.match(run.stderr, /2 problem\(s\) in 2 place\(s\)/);
    fs.rmSync(path.join(folder, "sub"), { recursive: true });
    const clean = spawnSync(process.execPath, [path.join(__dirname, "..", "check-snippets.js"), folder], {
      encoding: "utf8"
    });
    assert.equal(clean.status, 0, clean.stderr);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
