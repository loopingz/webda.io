/**
 * Check that every `webda <command>` written in the documentation is a command that the code registers.
 *
 * The commands are the ones of the `@Command("<name>")` decorators of `packages/<package>/src` (`@BuildCommand` is
 * `build`), and `completion`, which the command line adds itself. A document names a command when it writes
 * `webda <words>` as code, in a code span or in a fenced block, whatever runs it (`npx webda serve`,
 * `pnpm exec webda serve`): a word of the prose names nothing. In a block of TypeScript or JavaScript only the
 * comments are read, `import webda from "..."` is not a command.
 *
 * The words are the ones that follow `webda` up to the first that cannot be part of a name (an option, a `<value>`,
 * a path). They are accepted when a command starts them (`webda fail2ban ban 10.0.0.1`), or when they start a
 * command and nothing follows (`webda fail2ban`, the group).
 *
 * The commands of an application (`webda post create`: its operations, its own `@Command`), the ones of Webda 3
 * that a migration page names, and the words that are not a command at all are listed with their reason in
 * `commands-examples.json`, by document and by their first words. An entry that its document does not write any
 * more, or that is now a command, fails the check too, so the list only shrinks.
 *
 * Usage: node check-commands.js [file ...] (defaults to the package READMEs, ../README.md and the pages of ./pages)
 */
const fs = require("fs");
const path = require("path");

/** Command that the command line registers without a decorator */
const BUILT_IN = ["completion"];

/** Languages of the blocks where `webda` is a name of the code: only their comments can write a command */
const CODE_LANGUAGES = new Set(["ts", "typescript", "tsx", "js", "javascript", "jsx", "mjs", "cjs"]);

/**
 * List the files of a folder, recursively.
 *
 * @param {string} folder - the folder
 * @param {(name: string) => boolean} keep - whether a file is listed, by its name
 * @returns {string[]} the files
 */
function walk(folder, keep) {
  return fs.readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) return ["node_modules", "typedoc"].includes(entry.name) ? [] : walk(full, keep);
    return keep(entry.name) ? [full] : [];
  });
}

/**
 * Commands that a source file registers.
 *
 * @param {string} source - the TypeScript source
 * @returns {string[]} their names
 */
function commandsOfSource(source) {
  // A decorator written in a comment is an example, not a command
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const names = [...code.matchAll(/@Command\(\s*(["'`])([^"'`]+)\1/g)].map(match => match[2].trim());
  return /@BuildCommand\(/.test(code) ? [...names, "build"] : names;
}

/**
 * Commands that the packages register.
 *
 * @param {string} packagesDir - the `packages` folder
 * @returns {Set<string>} their names: `serve`, `async worker`
 */
function registeredCommands(packagesDir) {
  const commands = new Set(BUILT_IN);
  for (const packageName of fs.readdirSync(packagesDir)) {
    const src = path.join(packagesDir, packageName, "src");
    if (!fs.existsSync(src)) continue;
    for (const file of walk(src, name => /\.tsx?$/.test(name) && !/\.(spec|e2e)\.tsx?$/.test(name))) {
      for (const name of commandsOfSource(fs.readFileSync(file, "utf8"))) commands.add(name.replace(/\s+/g, " "));
    }
  }
  return commands;
}

/**
 * Commands that a document writes as code.
 *
 * @param {string} content - the Markdown source
 * @returns {{words: string[], line: number}[]} the words that follow each `webda`, with the line of the document
 */
function commandsOf(content) {
  const found = [];
  for (const code of content.matchAll(/^ {0,3}(`{3,}|~{3,})([^\n]*)\n[\s\S]*?^ {0,3}\1|`[^`\n]+`/gm)) {
    const language = (code[2] || "").trim().split(/[\s{]/)[0].toLowerCase();
    // The rest of the code is blanked, not removed: the lines keep their numbers
    const text = CODE_LANGUAGES.has(language)
      ? code[0].replace(/\/\*[\s\S]*?\*\/|\/\/.*$|[^\n]/gm, part => (part.length > 1 ? part : " "))
      : code[0];
    // `@webda/core`, `my-webda` and `webda.config.json` aside, `webda` is the executable
    for (const call of text.matchAll(/(?<![\w@.-])webda((?:[ \t]+[A-Za-z][\w-]*)+)/g)) {
      const before = content.slice(0, code.index + call.index);
      found.push({ words: call[1].trim().split(/[ \t]+/), line: before.split("\n").length });
    }
  }
  return found;
}

/**
 * Tell whether the words written after `webda` are a command.
 *
 * @param {string[]} words - the words
 * @param {Iterable<string>} commands - the names of the commands
 * @returns {boolean} true when a command starts the words, or when the words are the start of a command
 */
function isCommand(words, commands) {
  const text = `${words.join(" ")} `;
  return [...commands].some(command => text.startsWith(`${command} `) || `${command} `.startsWith(text));
}

/**
 * Check the commands of documents.
 *
 * @param {{file: string, content: string}[]} documents - the documents
 * @param {Set<string>} commands - the commands that the code registers
 * @param {Record<string, Record<string, string>>} examples - by document, the first words that are accepted without
 *   being a command, each with its reason
 * @returns {{unknown: string[], stale: string[]}} the commands that do not exist, each as
 *   `<file>:<line>: webda <words>`, and the entries of the list to remove, each as `<file>: <words>`
 */
function checkCommands(documents, commands, examples) {
  const used = new Set();
  const unknown = [];
  for (const { file, content } of documents) {
    for (const { words, line } of commandsOf(content)) {
      if (isCommand(words, commands)) continue;
      const example = Object.keys(examples[file] || {}).find(entry => `${words.join(" ")} `.startsWith(`${entry} `));
      if (example) used.add(`${file}: ${example}`);
      else unknown.push(`${file}:${line}: webda ${words.join(" ")}`);
    }
  }
  const checked = new Set(documents.map(document => document.file));
  const stale = [];
  for (const [file, entries] of Object.entries(examples)) {
    // A run on some documents says nothing of the entries of the others, unless they name a command
    for (const entry of Object.keys(entries)) {
      const unusedEntry = checked.has(file) && !used.has(`${file}: ${entry}`);
      if (unusedEntry || isCommand(entry.split(" "), commands)) stale.push(`${file}: ${entry}`);
    }
  }
  return { unknown, stale };
}

/**
 * List the documents to check: the README of the repository and of the packages, and the pages, the module pages
 * aside since they are written from the READMEs.
 *
 * @param {string} root - the repository
 * @returns {string[]} the files
 */
function documents(root) {
  const generated = name =>
    path.basename(name) === "README.md" && /pages[\\/]Modules[\\/][^\\/]+$/.test(path.dirname(name));
  const readmes = fs
    .readdirSync(path.join(root, "packages"))
    .map(name => path.join(root, "packages", name, "README.md"))
    .filter(file => fs.existsSync(file));
  const pages = walk(path.join(root, "docs", "pages"), name => /\.mdx?$/.test(name)).filter(file => !generated(file));
  return [path.join(root, "README.md"), ...readmes, ...pages].filter(file => fs.existsSync(file));
}

/**
 * Check the commands of the documentation of a repository.
 *
 * @param {string} root - the repository
 * @param {string} examplesFile - the JSON file of the words accepted without being a command
 * @param {string[]} [files] - the documents to check, all of them by default
 * @returns {number} the exit code
 */
function check(root, examplesFile, files) {
  const commands = registeredCommands(path.join(root, "packages"));
  const examples = JSON.parse(fs.readFileSync(examplesFile, "utf8"));
  const all = documents(root);
  const read = file => ({
    file: path.relative(root, file).split(path.sep).join("/"),
    content: fs.readFileSync(file, "utf8")
  });
  const { unknown, stale } = checkCommands((files || all).map(read), commands, examples);
  // An entry for a file that is not a document is never used
  const known = new Set(all.map(file => read(file).file));
  stale.push(
    ...Object.keys(examples)
      .filter(file => !known.has(file))
      .map(file => `${file}: not a document`)
  );
  const list = path.relative(root, examplesFile);
  if (unknown.length) {
    console.error(`Commands that no package registers:\n${unknown.join("\n")}`);
    console.error(`Write the name of the @Command, or add the first words to ${list} with the reason`);
  }
  if (stale.length) {
    console.error(`Listed in ${list}, but not written in the document or a command now:\n${stale.join("\n")}`);
    console.error("Remove them from the list");
  }
  if (unknown.length || stale.length) return 1;
  console.log(`${commands.size} commands registered, and every \`webda <command>\` of the documentation is one`);
  return 0;
}

module.exports = { commandsOfSource, registeredCommands, commandsOf, isCommand, checkCommands, documents, check };

/* node:coverage ignore next 5 */
if (require.main === module) {
  const files = process.argv.slice(2).map(arg => path.resolve(arg));
  const examples = path.join(__dirname, "commands-examples.json");
  process.exitCode = check(path.join(__dirname, ".."), examples, files.length ? files : undefined);
}
