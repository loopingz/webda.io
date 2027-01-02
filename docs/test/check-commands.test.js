// Run with `pnpm test` (node --test): the commands that the documentation writes are the ones of the code.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { spawnSync } = require("node:child_process");
const {
  commandsOfSource,
  registeredCommands,
  commandsOf,
  isCommand,
  checkCommands,
  documents,
  check
} = require("../check-commands.js");

test("the commands of a source are the ones of its decorators, not of its comments", () => {
  assert.deepEqual(
    commandsOfSource(
      [
        "/**",
        ' * @Command("documented only")',
        " */",
        "class Demo {",
        '  // @Command("commented")',
        '  @Command("serve", { description: "Start" })',
        "  serve() {}",
        "  @Command(",
        '    "async   worker",',
        "    {}",
        "  )",
        "  worker() {}",
        "  @Command('migrate')",
        "  migrate() {}",
        "}"
      ].join("\n")
    ),
    ["serve", "async   worker", "migrate"]
  );
  assert.deepEqual(commandsOfSource("class Demo {\n  @BuildCommand()\n  hook() {}\n}"), ["build"]);
  assert.deepEqual(commandsOfSource("const command = 1;"), []);
});

/**
 * Write a repository with packages, documents and a list of examples, and run a function on it
 * @param {Record<string, Record<string, string>>} examples - the words accepted without being a command
 * @param {(root: string, examplesFile: string) => void} run - what to do with the repository
 */
function withRepository(examples, run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "webda-commands-"));
  try {
    for (const folder of ["packages/demo/src/services", "packages/demo/node_modules/x", "packages/plain"]) {
      fs.mkdirSync(path.join(root, folder), { recursive: true });
    }
    fs.mkdirSync(path.join(root, "docs", "pages", "Modules", "demo"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "packages/demo/src/services/demo.ts"),
      'class Demo {\n  @Command("serve")\n  serve() {}\n  @Command("async  worker")\n  worker() {}\n}\n'
    );
    fs.writeFileSync(path.join(root, "packages/demo/src/demo.spec.ts"), '@Command("tested")\n');
    fs.writeFileSync(path.join(root, "packages/demo/src/notes.md"), '@Command("noted")\n');
    fs.writeFileSync(path.join(root, "packages/demo/node_modules/x/x.ts"), '@Command("installed")\n');
    fs.writeFileSync(path.join(root, "packages/demo/README.md"), "# Demo\n\nRun `webda async worker`.\n");
    // Without sources nor README
    fs.writeFileSync(path.join(root, "packages/plain/package.json"), "{}");
    fs.writeFileSync(path.join(root, "README.md"), "Start with `webda serve`.\n");
    fs.writeFileSync(path.join(root, "docs/pages/Guide.md"), "Then `webda worker`, or `webda post create`.\n");
    fs.writeFileSync(path.join(root, "docs/pages/notes.txt"), "`webda nothing`\n");
    // Written from the README of the package: not a page of its own
    fs.writeFileSync(path.join(root, "docs/pages/Modules/demo/README.md"), "`webda generated`\n");
    const examplesFile = path.join(root, "docs", "commands-examples.json");
    fs.writeFileSync(examplesFile, JSON.stringify(examples));
    run(root, examplesFile);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("the commands are read in the sources of the packages, with the one of the command line", () => {
  withRepository({}, root => {
    assert.deepEqual([...registeredCommands(path.join(root, "packages"))].sort(), [
      "async worker",
      "completion",
      "serve"
    ]);
    assert.deepEqual(
      documents(root).map(file => path.relative(root, file)),
      ["README.md", path.join("packages", "demo", "README.md"), path.join("docs", "pages", "Guide.md")]
    );
  });
});

test("a document names a command when it writes `webda` and words as code", () => {
  const content = [
    "Run webda prose, then `webda serve --port 18080` or `npx webda async worker`.", // 1
    "", // 2
    "```bash", // 3
    "pnpm exec webda fail2ban ban 10.0.0.1", // 4
    "webda config encrypt --file=secrets.json && webda debug: the dashboard", // 5
    "./node_modules/.bin/webda openapi <file>", // 6
    "```", // 7
    "", // 8
    "`@webda/core`, `my-webda serve`, `webda.config.json` and `webda --help` are not commands.", // 9
    "", // 10
    "```ts title='eslint.config.js'", // 11
    'import webda from "@webda/eslint-plugin";', // 12
    "// webda async worker", // 13
    "/* run with", // 14
    "   webda cron run */", // 15
    "```", // 16
    "", // 17
    "~~~", // 18
    "webda build      Run the build hooks", // 19
    "~~~" // 20
  ].join("\n");
  assert.deepEqual(commandsOf(content), [
    { words: ["serve"], line: 1 },
    { words: ["async", "worker"], line: 1 },
    { words: ["fail2ban", "ban"], line: 4 },
    { words: ["config", "encrypt"], line: 5 },
    { words: ["debug"], line: 5 },
    { words: ["openapi"], line: 6 },
    { words: ["async", "worker"], line: 13 },
    { words: ["cron", "run"], line: 15 },
    { words: ["build", "Run", "the", "build", "hooks"], line: 19 }
  ]);
  assert.deepEqual(commandsOf("No code here: webda serve"), []);
});

test("words are a command when one starts them, or when they are the start of one", () => {
  const commands = new Set(["serve", "async worker", "fail2ban ban", "build"]);
  assert.ok(isCommand(["serve"], commands));
  assert.ok(isCommand(["async", "worker"], commands));
  assert.ok(isCommand(["fail2ban", "ban", "now"], commands));
  assert.ok(isCommand(["build", "Run", "the", "hooks"], commands));
  // The group of the commands
  assert.ok(isCommand(["async"], commands));
  assert.ok(!isCommand(["worker"], commands));
  assert.ok(!isCommand(["async", "scheduler"], commands));
  assert.ok(!isCommand(["server"], commands));
  assert.ok(!isCommand(["fail2ban", "b"], commands));
});

test("a command is registered or listed for its document, and the list has nothing else", () => {
  const commands = new Set(["serve", "async worker"]);
  const pages = [
    { file: "a.md", content: "`webda serve`, `webda worker`, `webda post create`" },
    { file: "b.md", content: "`webda post create`\n\n`webda async worker`" }
  ];
  assert.deepEqual(checkCommands(pages, commands, {}), {
    unknown: ["a.md:1: webda worker", "a.md:1: webda post create", "b.md:1: webda post create"],
    stale: []
  });
  assert.deepEqual(
    checkCommands(pages, commands, { "a.md": { post: "example" }, "b.md": { "post create": "example" } }),
    {
      unknown: ["a.md:1: webda worker"],
      stale: []
    }
  );
  // Not written any more, a command now, and the list of a document that is not checked
  assert.deepEqual(
    checkCommands(pages, commands, {
      "a.md": { post: "example", worker: "example", gone: "example", serve: "example" },
      "c.md": { gone: "example", async: "example" }
    }),
    {
      unknown: ["b.md:1: webda post create"],
      stale: ["a.md: gone", "a.md: serve", "c.md: async"]
    }
  );
});

test("the check fails on a command that does not exist and on a list that is not current", t => {
  const errors = [];
  const logs = [];
  t.mock.method(console, "error", message => errors.push(message));
  t.mock.method(console, "log", message => logs.push(message));
  withRepository({}, (root, examplesFile) => {
    assert.equal(check(root, examplesFile), 1);
    assert.deepEqual(errors, [
      "Commands that no package registers:\ndocs/pages/Guide.md:1: webda worker\ndocs/pages/Guide.md:1: webda post create",
      "Write the name of the @Command, or add the first words to docs/commands-examples.json with the reason"
    ]);
    // Only the documents that are asked for
    assert.equal(check(root, examplesFile, [path.join(root, "README.md")]), 0);
  });
  errors.length = 0;
  logs.length = 0;
  const examples = {
    "docs/pages/Guide.md": { worker: "example", post: "example", serve: "example" },
    "docs/pages/Gone.md": { post: "example" }
  };
  withRepository(examples, (root, examplesFile) => {
    assert.equal(check(root, examplesFile), 1);
    assert.deepEqual(errors, [
      "Listed in docs/commands-examples.json, but not written in the document or a command now:\n" +
        "docs/pages/Guide.md: serve\ndocs/pages/Gone.md: not a document",
      "Remove them from the list"
    ]);
  });
  delete examples["docs/pages/Guide.md"].serve;
  delete examples["docs/pages/Gone.md"];
  withRepository(examples, (root, examplesFile) => {
    assert.equal(check(root, examplesFile), 0);
    assert.deepEqual(logs, ["3 commands registered, and every `webda <command>` of the documentation is one"]);
  });
});

test("every command of the documentation of the repository is registered, or listed with its reason", () => {
  const script = path.join(__dirname, "..", "check-commands.js");
  const run = spawnSync(process.execPath, [script], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^\d+ commands registered, and every `webda <command>` of the documentation is one/);
  const examples = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "commands-examples.json"), "utf8"));
  for (const [file, entries] of Object.entries(examples)) {
    for (const [entry, reason] of Object.entries(entries)) {
      assert.ok(typeof reason === "string" && reason.length > 10, `${file}: ${entry} needs a reason`);
    }
  }
  // One document only
  const one = spawnSync(
    process.execPath,
    [script, path.join(__dirname, "..", "pages", "Modules", "core", "Queues.md")],
    {
      encoding: "utf8"
    }
  );
  assert.equal(one.status, 0, one.stderr);
});
