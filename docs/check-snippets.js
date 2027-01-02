/**
 * Type-check the TypeScript samples of the documentation against the built packages.
 *
 * Every fenced `ts`, `typescript` or `tsx` block of `docs/pages` is compiled as its own module, with `@webda/*`
 * resolved to the `lib/` of the packages of this repository: build them first (`pnpm run build`).
 *
 * The word after the language, in the info string of the block, says how it is checked:
 *
 * - nothing (```` ```ts ````): in full. The block compiles on its own, with its imports.
 * - `fragment` (```` ```ts fragment ````): as an excerpt of a file. What the excerpt leaves out is accepted: a name
 *   it does not declare, a relative import, a member of `this`, `this` outside of a class, an elided body. A name
 *   it does not declare that `@webda/core`, `@webda/models`, `@webda/utils`, `@webda/workout`, `@webda/ql` or
 *   `@webda/test` exports is imported for it, and class members written without their class are compiled in one.
 *   Everything else is checked: a call with the wrong arguments, a method that does not exist, a syntax error.
 *   A name that is called, or used as a decorator, must exist: one that the excerpt does not declare is an error,
 *   unless a `@webda/*` package exports it, or a comment of the block names it as declared in the rest of the file:
 *   `// declared elsewhere: sendMail, Audited`.
 * - `no-check` (```` ```ts no-check ````): not compiled. For code that cannot compile here: Webda 3 code of a
 *   migration page, an error shown on purpose, a file completed by the build. Use it sparingly.
 *
 * Whatever the word, an import from `@webda/*` must name a package, a file that Node can load and exports that exist.
 *
 * A block in another language is not compiled, so TypeScript must not hide in one: a block without a language that
 * holds code (a declaration, a call, an `await`, a statement such as `if` or `return`, the methods of a class
 * written without it), and a block without a language or in JavaScript (`js`, `javascript`, `jsx`, `mjs`, `cjs`)
 * that holds TypeScript syntax or imports a `@webda/*` package, are reported. Give them `ts` and a mode; a block
 * that is not code takes the language of what it shows (`text`, `bash`, ...).
 *
 * The language of a block is the first word of its info string, up to what a highlighter reads as an option:
 * `ts{1,3}` and `ts:title` are `ts`, and are compiled.
 *
 * The names of the services (`useService("MyService")`) are the ones of the application of the sample, generated in
 * its `.webda/module.d.ts`: check-snippets.ambient.d.ts accepts any of them.
 *
 * Usage: node check-snippets.js [--list] [--json] [file or directory ...] (defaults to ./pages and ../README.md)
 *   --list  also print the blocks that are not checked in full
 *   --json  print the blocks and the problems as JSON
 */
const fs = require("fs");
const path = require("path");

const LANGUAGES = new Set(["ts", "typescript", "tsx"]);

/**
 * Languages of the blocks that are not compiled and could hold TypeScript: none, and JavaScript.
 */
const UNCHECKED_LANGUAGES = new Set(["", "js", "javascript", "jsx", "mjs", "cjs"]);

/**
 * Import of a package of this repository, in any of its forms.
 */
const WEBDA_IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']@webda\//;

/**
 * Diagnostics an excerpt is allowed to have: it uses names declared elsewhere in the page or in the application.
 */
const FRAGMENT_TOLERATED = new Set([
  2304, // Cannot find name
  2552, // Cannot find name, did you mean
  2584, // Cannot find name, a global of the browser
  2503, // Cannot find namespace
  2307, // Cannot find module (relative ones only, see isTolerated)
  2792, // Cannot find module, did you mean to set moduleResolution
  2834, // Relative import needs an extension
  2835, // Relative import needs an extension, did you mean
  2662, // Cannot find name, did you mean the static member
  2663, // Cannot find name, did you mean the instance member
  2582, // Cannot find name 'test', install the types of a test runner
  2593, // Cannot find name 'describe', install the types of a test runner
  18004, // Shorthand property without a value in scope
  2355, // A function with a return type and an elided body
  2391, // A signature without its implementation
  1308, // await outside of an async function
  1375, // await at the top level of a non-module
  1378, // top-level await needs a module target
  2695, // Left side of comma operator is unused
  2339, // A member of `this` that the excerpt does not show (see isTolerated)
  2551,
  1238, // Decorator signature of the wrapping class (see isTolerated)
  1240,
  1241,
  1270,
  2532, // `this` is possibly undefined (see isTolerated)
  7041, // `this` at the top level
  7027 // Unreachable code
]);

/**
 * Packages a fragment may use without importing them, by order of preference for a name they both export.
 */
const AMBIENT_PACKAGES = ["@webda/core", "@webda/models", "@webda/utils", "@webda/workout", "@webda/ql", "@webda/test"];

/**
 * "Cannot find name" diagnostics: tolerated in a fragment for a value it reads, not for a function it calls.
 */
const UNDECLARED_CODES = new Set([2304, 2552, 2662, 2663]);

/**
 * Comment of a fragment that names what the rest of its file declares.
 */
const DECLARED_ELSEWHERE = /\/\/\s*declared elsewhere:\s*([\w$]+(?:\s*,\s*[\w$]+)*)/g;

/**
 * Exported names that an application commonly gives to its own classes: never imported for a fragment.
 */
const AMBIGUOUS = new Set(["User", "Ident", "Session", "Task"]);

/**
 * Opening of the class a fragment made of class members is compiled in: its base is untyped, so `this.anything` and
 * `super.anything()` are accepted like any other name the fragment does not declare.
 */
const FRAGMENT_CLASS = "class __Fragment extends (Object as any) {";

/**
 * Diagnostics that are about an import of a package, reported whatever the mode of the block.
 */
const IMPORT_CODES = new Set([
  2305, // Module has no exported member
  2307, // Cannot find module
  2459, // Module declares it locally but it is not exported
  2460, // Module declares it locally, exported as
  2613, // Module has no default export, did you mean
  2614, // Module has no exported member, did you mean
  2724, // Module has no exported member named, did you mean
  1192, // Module has no default export
  1259, // Module can only be default-imported using esModuleInterop
  2834,
  2835,
  7016 // Could not find a declaration file
]);

/**
 * Extract the fenced code blocks of a Markdown document.
 *
 * @param content - the Markdown source
 * @returns the blocks, with the 1-based line of their first line of code
 */
function extractBlocks(content) {
  const blocks = [];
  const lines = content.split(/\r?\n/);
  let current;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (current) {
      const close = line.match(/^(\s*)(`{3,}|~{3,})\s*$/);
      if (close && close[2][0] === current.fence[0] && close[2].length >= current.fence.length) {
        blocks.push({
          lang: current.lang,
          meta: current.meta,
          line: current.line,
          code: current.lines
            .map(l => (l.startsWith(current.indent) ? l.substring(current.indent.length) : l))
            .join("\n")
        });
        current = undefined;
      } else {
        current.lines.push(line);
      }
      continue;
    }
    const open = line.match(/^(\s*)(`{3,}|~{3,})\s*([^\s`]*)\s*(.*)$/);
    if (open) {
      // `ts{1,3}`: the language ends where the options of the highlighter start
      const [, lang, options] = open[3].match(/^([\w+#.-]*)(.*)$/);
      const meta = `${options} ${open[4]}`.trim();
      current = { indent: open[1], fence: open[2], lang: lang.toLowerCase(), meta, line: i + 2, lines: [] };
    }
  }
  return blocks;
}

/**
 * Mode a block is checked in, from its info string.
 *
 * @param meta - what follows the language on the opening fence
 * @returns `full`, `fragment` or `no-check`
 */
function modeOf(meta) {
  const words = meta.split(/\s+/);
  if (words.includes("no-check")) return "no-check";
  if (words.includes("fragment")) return "fragment";
  return "full";
}

/**
 * List the Markdown files under a path.
 *
 * @param target - a file or a directory
 * @returns the `.md` and `.mdx` files
 */
function listPages(target) {
  if (fs.statSync(target).isFile()) return [target];
  return fs
    .readdirSync(target, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap(entry => {
      const full = path.join(target, entry.name);
      if (entry.isDirectory()) return entry.name === "node_modules" ? [] : listPages(full);
      return /\.mdx?$/.test(entry.name) ? [full] : [];
    });
}

/**
 * Collect the TypeScript blocks of a set of pages.
 *
 * @param targets - files or directories
 * @param root - directory the reported paths are relative to
 * @returns one entry per block
 */
function collectSnippets(targets, root) {
  const snippets = [];
  for (const page of targets.flatMap(listPages)) {
    for (const block of extractBlocks(fs.readFileSync(page, "utf8"))) {
      if (!LANGUAGES.has(block.lang)) continue;
      snippets.push({ ...block, page: path.relative(root, page), mode: modeOf(block.meta) });
    }
  }
  return snippets;
}

/**
 * Tell if a node only exists in TypeScript: a type, a declaration of types, an assertion or a decorator.
 *
 * @param ts - the TypeScript module
 * @param node - a node of a parsed block
 * @returns true for syntax that JavaScript does not have
 */
function isTypeScriptSyntax(ts, node) {
  // The base of a class is an expression: `extends Base` is JavaScript, `extends Base<T>` and `implements` are not
  if (ts.isExpressionWithTypeArguments(node)) {
    return !!node.typeArguments || node.parent.token === ts.SyntaxKind.ImplementsKeyword;
  }
  return (
    ts.isTypeNode(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isEnumDeclaration(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isDecorator(node)
  );
}

/**
 * Tell if a statement is code, where a text that happens to parse (`status: ok`, `GET /posts`, the `status = 'open'`
 * of a query or of a configuration file) is not: it declares something, it controls the flow, or it calls, creates
 * or awaits.
 *
 * @param ts - the TypeScript module
 * @param statement - a statement of a parsed block
 * @returns true for code
 */
function isCodeStatement(ts, statement) {
  if (ts.isLabeledStatement(statement)) return isCodeStatement(ts, statement.statement);
  if (ts.isBlock(statement)) return statement.statements.some(inner => isCodeStatement(ts, inner));
  if (!ts.isExpressionStatement(statement)) return !ts.isEmptyStatement(statement);
  let code = false;
  const visit = node => {
    code ||=
      ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isAwaitExpression(node) || ts.isArrowFunction(node);
    if (!code) ts.forEachChild(node, visit);
  };
  visit(statement.expression);
  return code;
}

/**
 * Parse a block that does not parse on its own as the members of a class: `@Action() async publish() {}`.
 *
 * @param ts - the TypeScript module
 * @param code - the code of the block
 * @returns the class, or undefined when the block is not made of methods
 */
function parseAsMembers(ts, code) {
  const parsed = ts.createSourceFile("block.ts", `class __Members {\n${code}\n}`, ts.ScriptTarget.ES2022, true);
  const [wrapper] = parsed.statements;
  // More than one statement: the block closes the class it is compiled in
  if (parsed.parseDiagnostics.length || parsed.statements.length !== 1) return undefined;
  // A property alone is what `key: value` parses to: only a method, an accessor or a constructor is code
  const methods = wrapper.members.some(
    member =>
      (ts.isMethodDeclaration(member) || ts.isAccessor(member) || ts.isConstructorDeclaration(member)) && member.body
  );
  return methods ? wrapper : undefined;
}

/**
 * Tell why a block that is not compiled should be: it has no language and holds code, or it has no language or the
 * one of JavaScript and holds TypeScript syntax or an import of a `@webda/*` package.
 *
 * A block that parses neither on its own nor as the members of a class is not code (a command, an output, a tree
 * of files) and is left alone.
 *
 * @param ts - the TypeScript module
 * @param block - a block, as returned by extractBlocks
 * @returns the reason, or undefined when the block is fine as it is
 */
function uncheckedProblem(ts, block) {
  if (!UNCHECKED_LANGUAGES.has(block.lang)) return undefined;
  const fence = block.lang ? `a \`${block.lang}\` block` : "a block without a language";
  const advice = "use `ts`, with `fragment` or `no-check` when it cannot compile on its own";
  if (WEBDA_IMPORT.test(block.code)) return `${fence} imports a @webda/* package: ${advice}`;
  const whole = ts.createSourceFile("block.ts", block.code, ts.ScriptTarget.ES2022, true);
  const members = whole.parseDiagnostics.length ? parseAsMembers(ts, block.code) : undefined;
  const parsed = members || whole;
  if (whole.parseDiagnostics.length && !members) return undefined;
  let typed = false;
  const visit = node => {
    typed ||= isTypeScriptSyntax(ts, node);
    if (!typed) ts.forEachChild(node, visit);
  };
  visit(parsed);
  if (typed) return `${fence} holds TypeScript: ${advice}`;
  const code = members || whole.statements.some(statement => isCodeStatement(ts, statement));
  if (!block.lang && code) return `${fence} holds code: give it a language (\`ts\` to have it checked)`;
  return undefined;
}

/**
 * List the blocks of a set of pages that are not compiled and should be.
 *
 * @param targets - files or directories
 * @param root - directory the reported paths are relative to
 * @returns the problems, with the page and the line of each
 */
function collectUnchecked(targets, root) {
  const ts = require("typescript");
  const problems = [];
  for (const page of targets.flatMap(listPages)) {
    for (const block of extractBlocks(fs.readFileSync(page, "utf8"))) {
      const message = uncheckedProblem(ts, block);
      if (!message) continue;
      problems.push({
        page: path.relative(root, page),
        block: block.line,
        line: block.line,
        mode: block.lang || "no language",
        message
      });
    }
  }
  return problems;
}

/**
 * Source compiled for a block.
 *
 * A fragment that only compiles inside a class (methods, decorated members, `this`) is wrapped in one: `wrapped`
 * is the number of lines added in front, to report the lines of the page.
 *
 * @param ts - the TypeScript module
 * @param snippet - the block
 * @returns the text to compile and the number of lines added before the code
 */
function sourceOf(ts, snippet) {
  if (snippet.mode !== "fragment") return { text: snippet.code, wrapped: 0 };
  const parsed = ts.createSourceFile("fragment.ts", snippet.code, ts.ScriptTarget.ES2022, false);
  // `name: Type = value;` parses as a labeled statement: it is a class property
  // and `[KEY] = value;` as an assignment to an array: it is a class property with a computed name
  const members = parsed.statements.some(
    statement =>
      ts.isLabeledStatement(statement) ||
      (ts.isExpressionStatement(statement) &&
        ts.isBinaryExpression(statement.expression) &&
        ts.isArrayLiteralExpression(statement.expression.left))
  );
  if (!parsed.parseDiagnostics.length && !members) return { text: snippet.code, wrapped: 0 };
  // Imports stay at the top level, the rest becomes the body of a class
  const lines = snippet.code.split("\n");
  let imports = 0;
  for (const statement of parsed.statements) {
    if (!ts.isImportDeclaration(statement)) break;
    imports = parsed.getLineAndCharacterOfPosition(statement.end).line + 1;
  }
  const text = [...lines.slice(0, imports), FRAGMENT_CLASS, ...lines.slice(imports), "}"].join("\n");
  const wrapped = ts.createSourceFile("fragment.ts", text, ts.ScriptTarget.ES2022, false);
  return wrapped.parseDiagnostics.length ? { text: snippet.code, wrapped: 0 } : { text, wrapped: 1, from: imports };
}

/**
 * Map the `@webda/*` package names to their folder.
 *
 * @param packagesDir - the `packages` folder of the repository
 * @returns folder by package name
 */
function webdaPackages(packagesDir) {
  const packages = {};
  for (const name of fs.readdirSync(packagesDir)) {
    const manifest = path.join(packagesDir, name, "package.json");
    if (!fs.existsSync(manifest)) continue;
    packages[JSON.parse(fs.readFileSync(manifest, "utf8")).name] = path.join(packagesDir, name);
  }
  return packages;
}

/**
 * Entry points of a package that declares `exports`.
 *
 * @param manifest - its package.json
 * @returns the conditions by subpath (`.`, `./client`, ...)
 */
function exportsOf(manifest) {
  const keys = Object.keys(manifest.exports);
  return keys.every(key => key.startsWith(".")) ? manifest.exports : { ".": manifest.exports };
}

/**
 * Paths the compiler resolves the packages with: the folder of the package, and for a package that declares
 * `exports` each of its entry points, since a path mapping does not read them.
 *
 * @param packages - folder by package name
 * @returns the `paths` compiler option
 */
function pathsOf(packages) {
  const paths = {};
  for (const [name, folder] of Object.entries(packages)) {
    const manifest = JSON.parse(fs.readFileSync(path.join(folder, "package.json"), "utf8"));
    paths[name] = [folder];
    if (!manifest.exports) {
      paths[`${name}/*`] = [path.join(folder, "*")];
      continue;
    }
    for (const [subpath, conditions] of Object.entries(exportsOf(manifest))) {
      const target =
        typeof conditions === "string" ? conditions : conditions.types || conditions.import || conditions.default;
      if (subpath !== "." && target) paths[`${name}${subpath.substring(1)}`] = [path.join(folder, target)];
    }
  }
  return paths;
}

/**
 * Match a subpath against a package's `exports` map, supporting exact keys and `*` patterns.
 *
 * @param exportsMap - normalized `exports` map (keys start with `.`)
 * @param subpath - subpath starting with `.`
 * @returns `{ exact: boolean, target: unknown }` or `undefined` when not exported
 */
function matchExport(exportsMap, subpath) {
  if (Object.prototype.hasOwnProperty.call(exportsMap, subpath)) {
    return { exact: true, target: exportsMap[subpath] };
  }
  for (const [pattern, rawTarget] of Object.entries(exportsMap)) {
    const star = pattern.indexOf("*");
    if (star === -1) continue;
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (subpath.startsWith(prefix) && subpath.endsWith(suffix) && subpath.length >= prefix.length + suffix.length) {
      const matched = subpath.slice(prefix.length, subpath.length - suffix.length);
      const expand = value => {
        if (typeof value === "string") return value.replace(/\*/g, matched);
        if (value && typeof value === "object") {
          const out = {};
          for (const [k, v] of Object.entries(value)) out[k] = expand(v);
          return out;
        }
        return value;
      };
      return { exact: false, target: expand(rawTarget) };
    }
  }
  return undefined;
}

/**
 * Check that an import of a file of a package can be loaded by Node.
 *
 * The compiler resolves a directory like `@webda/core/lib/sealed` to its `index.d.ts`, while Node refuses to import
 * a directory and a file without its extension unless mapped by an exact `exports` entry.
 *
 * @param specifier - the imported module
 * @param packages - folder by package name
 * @returns the problem, if any
 */
function checkSubpath(specifier, packages) {
  const match = specifier.match(/^(@webda\/[^/]+)(\/.+)?$/);
  if (!match) return undefined;
  const folder = packages[match[1]];
  if (!folder) return `package ${match[1]} does not exist`;
  if (!match[2]) return undefined;
  const manifest = JSON.parse(fs.readFileSync(path.join(folder, "package.json"), "utf8"));
  let relativePath = match[2];
  if (manifest.exports) {
    const resolved = matchExport(exportsOf(manifest), `.${match[2]}`);
    if (!resolved) return `${match[1]} does not export ".${match[2]}"`;
    if (resolved.exact) return undefined;
    const target =
      typeof resolved.target === "string"
        ? resolved.target
        : resolved.target?.import || resolved.target?.default || resolved.target?.types;
    if (typeof target !== "string") return undefined;
    relativePath = target.startsWith(".") ? target.slice(1) : target;
  }
  const file = path.join(folder, relativePath);
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) {
    return `"${specifier}" is a directory: Node does not import a directory, name the file (${relativePath.substring(1)}/index.js)`;
  }
  if (!/\.(js|json|mjs|cjs)$/.test(relativePath)) return `"${specifier}" needs the extension of the file`;
  const declaration = file.replace(/\.(m|c)?js$/, ".d.$1ts");
  return fs.existsSync(file) || fs.existsSync(declaration) ? undefined : `"${specifier}" does not exist`;
}

/**
 * Tell if a diagnostic of a fragment is one of those an excerpt may have.
 *
 * @param ts - the TypeScript module
 * @param diagnostic - the diagnostic
 * @returns true if it is not reported
 */
function isTolerated(ts, diagnostic) {
  if (!FRAGMENT_TOLERATED.has(diagnostic.code)) return false;
  if ([2307, 2792, 2834, 2835].includes(diagnostic.code)) {
    const text = diagnostic.file.text.substring(diagnostic.start, diagnostic.start + diagnostic.length);
    return /^["']\.{1,2}\//.test(text);
  }
  // A decorator that asks for a class of the framework, on a member of the class the excerpt is wrapped in
  if ([1238, 1240, 1241, 1270].includes(diagnostic.code)) {
    return ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n").includes("__Fragment");
  }
  // A member of the class of the excerpt that the excerpt does not show
  if (diagnostic.code === 2339 || diagnostic.code === 2551) {
    const before = diagnostic.file.text.substring(Math.max(0, diagnostic.start - 5), diagnostic.start);
    return before === "this.";
  }
  // `this` outside of a class: the excerpt is the body of a method
  if (diagnostic.code === 2532 || diagnostic.code === 7041) {
    return diagnostic.file.text.substring(diagnostic.start, diagnostic.start + diagnostic.length) === "this";
  }
  return true;
}

/**
 * Names exported by the `@webda/*` packages that a fragment does not use without importing them, by `packages` folder.
 */
const OTHER_EXPORTS = new Map();

/**
 * Names exported by the modules that a file imports.
 *
 * @param sourceFile - a file made of `import * as` declarations
 * @param checker - the type checker of its program
 * @returns the module that exports each name, the first one when several do
 */
function exportedNames(sourceFile, checker) {
  const exported = new Map();
  for (const statement of sourceFile.statements) {
    const symbol = checker.getSymbolAtLocation(statement.moduleSpecifier);
    for (const entry of symbol ? checker.getExportsOfModule(symbol) : []) {
      if (!exported.has(entry.name)) exported.set(entry.name, statement.moduleSpecifier.text);
    }
  }
  return exported;
}

/**
 * Names that a comment of the block declares for it: `// declared elsewhere: sendMail, Audited`.
 *
 * @param code - the code of the block
 * @returns the names
 */
function declaredElsewhere(code) {
  const names = new Set();
  for (const match of code.matchAll(DECLARED_ELSEWHERE)) {
    for (const name of match[1].split(/\s*,\s*/)) names.add(name);
  }
  return names;
}

/**
 * How a name that the block does not declare is used, when it is one that has to exist.
 *
 * @param ts - the TypeScript module
 * @param sourceFile - the compiled block
 * @param diagnostic - a "Cannot find name" diagnostic
 * @returns `called`, `used as a decorator`, or undefined for any other use
 */
function undeclaredUse(ts, sourceFile, diagnostic) {
  if (!UNDECLARED_CODES.has(diagnostic.code)) return undefined;
  const end = diagnostic.start + diagnostic.length;
  let node = sourceFile;
  for (;;) {
    const inner = ts.forEachChild(node, child =>
      child.getStart(sourceFile) <= diagnostic.start && end <= child.end ? child : undefined
    );
    if (!inner) break;
    node = inner;
  }
  const parent = node.parent;
  if (!parent || !ts.isIdentifier(node)) return undefined;
  if (ts.isDecorator(parent)) return "used as a decorator";
  if (ts.isCallExpression(parent) && parent.expression === node) {
    return ts.isDecorator(parent.parent) ? "used as a decorator" : "called";
  }
  if (ts.isTaggedTemplateExpression(parent) && parent.tag === node) return "called";
  return undefined;
}

/**
 * Compile the blocks and return what is wrong with them.
 *
 * @param snippets - the blocks, as returned by collectSnippets
 * @param options - `packagesDir`: the `packages` folder; `virtualDir`: the folder the blocks are compiled from
 * @returns the problems, with the page and the line of each
 */
function checkSnippets(snippets, options) {
  const ts = require("typescript");
  const packages = webdaPackages(options.packagesDir);
  const virtualDir = options.virtualDir;
  const files = new Map();
  snippets.forEach((snippet, index) => {
    const source = sourceOf(ts, snippet);
    const name = path.join(virtualDir, `snippet-${index}.${snippet.lang === "tsx" ? "tsx" : "ts"}`);
    files.set(name, { snippet, source });
  });
  // Ambient declarations of an application: what `webdac build` generates in `.webda/module.d.ts`
  const ambient = path.join(virtualDir, "ambient.d.ts");
  const compilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    moduleDetection: ts.ModuleDetectionKind.Force,
    // Without the DOM: its globals (`Comment`, `Event`, `Text`) would stand for the models of the samples
    lib: ["lib.es2023.d.ts", "lib.esnext.disposable.d.ts", "lib.esnext.decorators.d.ts"],
    jsx: ts.JsxEmit.Preserve,
    strict: false,
    noEmit: true,
    skipLibCheck: true,
    esModuleInterop: true,
    experimentalDecorators: false,
    resolveJsonModule: true,
    types: ["node"],
    typeRoots: [path.join(options.packagesDir, "core", "node_modules", "@types")],
    paths: pathsOf(packages)
  };
  const exportsFile = path.join(virtualDir, "exports.ts");
  const importsOf = names => names.map((name, index) => `import * as p${index} from "${name}";`).join("\n");
  const exportsText = importsOf(AMBIENT_PACKAGES);
  // The other packages are only read when a fragment calls a name that it does not declare: they are many
  const othersFile = path.join(virtualDir, "exports-others.ts");
  const othersText = importsOf(Object.keys(packages).filter(name => !AMBIENT_PACKAGES.includes(name)));
  const host = ts.createCompilerHost(compilerOptions);
  const readFile = host.readFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  const getSourceFile = host.getSourceFile.bind(host);
  const virtual = name => {
    if (files.has(name)) return files.get(name).source.text + (files.get(name).imports || "");
    if (name === ambient) return options.ambient || "";
    if (name === exportsFile) return exportsText;
    if (name === othersFile) return othersText;
    return undefined;
  };
  host.fileExists = name => virtual(name) !== undefined || fileExists(name);
  host.readFile = name => virtual(name) ?? readFile(name);
  host.getSourceFile = (name, languageVersion, ...rest) => {
    const text = virtual(name);
    if (text !== undefined) return ts.createSourceFile(name, text, languageVersion, true);
    return getSourceFile(name, languageVersion, ...rest);
  };
  // A module of another publisher (`vitest`, `cloudevents`, ...) is a dependency of one of the packages, not of
  // the documentation: look for it from each package
  const anchors = Object.values(packages).map(folder => path.join(folder, "package.json"));
  const external = new Map();
  host.resolveModuleNameLiterals = (literals, containingFile, redirected, resolveOptions) =>
    literals.map(literal => {
      const found = ts.resolveModuleName(literal.text, containingFile, resolveOptions, host, undefined, redirected);
      if (found.resolvedModule || !containingFile.startsWith(virtualDir) || /^(\.|@webda\/)/.test(literal.text)) {
        return found;
      }
      if (!external.has(literal.text)) {
        external.set(literal.text, found);
        for (const anchor of anchors) {
          const other = ts.resolveModuleName(literal.text, anchor, resolveOptions, host);
          if (other.resolvedModule) {
            external.set(literal.text, other);
            break;
          }
        }
      }
      return external.get(literal.text);
    });
  const roots = [...files.keys(), ambient, exportsFile];
  let program = ts.createProgram(roots, compilerOptions, host);
  // A fragment uses the framework without importing it: import for it the names it leaves undeclared
  const checker = program.getTypeChecker();
  const exported = exportedNames(program.getSourceFile(exportsFile), checker);
  const isExported = identifier => {
    if (exported.has(identifier)) return true;
    if (!OTHER_EXPORTS.has(options.packagesDir)) {
      const others = ts.createProgram([othersFile], compilerOptions, host, program);
      OTHER_EXPORTS.set(options.packagesDir, exportedNames(others.getSourceFile(othersFile), others.getTypeChecker()));
    }
    return OTHER_EXPORTS.get(options.packagesDir).has(identifier);
  };
  let completed = false;
  for (const [name, entry] of files) {
    if (entry.snippet.mode !== "fragment") continue;
    const sourceFile = program.getSourceFile(name);
    const missing = new Map();
    for (const diagnostic of program.getSemanticDiagnostics(sourceFile)) {
      if (![2304, 2552, 2662, 2663, 18004].includes(diagnostic.code)) continue;
      const identifier = sourceFile.text.substring(diagnostic.start, diagnostic.start + diagnostic.length);
      if (exported.has(identifier) && !AMBIGUOUS.has(identifier)) missing.set(identifier, exported.get(identifier));
    }
    if (!missing.size) continue;
    entry.imports = [...missing].map(([identifier, from]) => `\nimport { ${identifier} } from "${from}";`).join("");
    completed = true;
  }
  if (completed) program = ts.createProgram(roots, compilerOptions, host, program);
  const problems = [];
  for (const [name, { snippet, source }] of files) {
    const sourceFile = program.getSourceFile(name);
    const report = (position, message) => {
      let line = sourceFile.getLineAndCharacterOfPosition(position).line;
      if (source.wrapped && line > source.from) line -= source.wrapped;
      problems.push({
        page: snippet.page,
        block: snippet.line,
        line: snippet.line + line,
        mode: snippet.mode,
        message
      });
    };
    // Imports of the packages, whatever the mode
    for (const statement of sourceFile.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
      const problem = checkSubpath(statement.moduleSpecifier.text, packages);
      if (problem) report(statement.getStart(), problem);
    }
    const diagnostics = [...program.getSyntacticDiagnostics(sourceFile), ...program.getSemanticDiagnostics(sourceFile)];
    for (const diagnostic of diagnostics) {
      const onImport = isWebdaImport(ts, sourceFile, diagnostic);
      if (!onImport) {
        if (isExternalModule(sourceFile, diagnostic)) continue;
        if (snippet.mode === "no-check") continue;
        if (snippet.mode === "fragment" && isTolerated(ts, diagnostic)) {
          const use = undeclaredUse(ts, sourceFile, diagnostic);
          const identifier = sourceFile.text.substring(diagnostic.start, diagnostic.start + diagnostic.length);
          if (!use || declaredElsewhere(snippet.code).has(identifier) || isExported(identifier)) continue;
          report(
            diagnostic.start,
            `'${identifier}' is ${use} and the block does not declare it: import it, or name it in a comment of ` +
              `the block when the rest of the file declares it (// declared elsewhere: ${identifier})`
          );
          continue;
        }
      }
      report(
        diagnostic.start ?? 0,
        `TS${diagnostic.code}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n  ")}`
      );
    }
  }
  return problems;
}

/**
 * Tell if a diagnostic is a module of another publisher that is not installed here (`vitest`, `pg`, ...).
 *
 * @param sourceFile - the compiled block
 * @param diagnostic - the diagnostic
 * @returns true if the module is neither relative nor one of this repository
 */
function isExternalModule(sourceFile, diagnostic) {
  if (![2307, 2792, 7016].includes(diagnostic.code)) return false;
  const text = sourceFile.text.substring(diagnostic.start, diagnostic.start + diagnostic.length);
  return /^["'][^.]/.test(text) && !/^["']@webda\//.test(text);
}

/**
 * Tell if a diagnostic sits in an import declaration of a `@webda/*` module.
 *
 * @param ts - the TypeScript module
 * @param sourceFile - the compiled block
 * @param diagnostic - the diagnostic
 * @returns true for an import of a package of this repository
 */
function isWebdaImport(ts, sourceFile, diagnostic) {
  if (!IMPORT_CODES.has(diagnostic.code)) return false;
  return sourceFile.statements.some(
    statement =>
      ts.isImportDeclaration(statement) &&
      statement.getStart() <= diagnostic.start &&
      diagnostic.start < statement.end &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text.startsWith("@webda/")
  );
}

/**
 * Command line entry point.
 *
 * @param argv - the arguments
 * @returns the exit code
 */
function main(argv) {
  const list = argv.includes("--list");
  const json = argv.includes("--json");
  const targets = argv.filter(arg => !arg.startsWith("--")).map(arg => path.resolve(arg));
  const root = path.join(__dirname, "..");
  const defaults = [path.join(__dirname, "pages"), path.join(root, "README.md")];
  const pages = targets.length ? targets : defaults;
  const snippets = collectSnippets(pages, root);
  const problems = [
    ...collectUnchecked(pages, root),
    ...checkSnippets(snippets, {
      packagesDir: path.join(root, "packages"),
      virtualDir: path.join(__dirname, ".snippets"),
      ambient: fs.readFileSync(path.join(__dirname, "check-snippets.ambient.d.ts"), "utf8")
    })
  ];
  if (json) {
    console.log(JSON.stringify({ snippets: snippets.map(({ page, line, mode }) => ({ page, line, mode })), problems }));
    return problems.length ? 1 : 0;
  }
  for (const problem of problems) {
    console.error(`${problem.page}:${problem.line} [${problem.mode}] ${problem.message}`);
  }
  const count = mode => snippets.filter(snippet => snippet.mode === mode).length;
  if (list) {
    for (const snippet of snippets.filter(s => s.mode !== "full")) {
      console.log(`${snippet.mode}\t${snippet.page}:${snippet.line}`);
    }
  }
  console.log(
    `${snippets.length} TypeScript blocks: ${count("full")} checked in full, ${count("fragment")} as fragments, ` +
      `${count("no-check")} not checked (imports only)`
  );
  if (problems.length) {
    console.error(
      `${problems.length} problem(s) in ${new Set(problems.map(p => `${p.page}:${p.line}`)).size} place(s)`
    );
    return 1;
  }
  return 0;
}

module.exports = {
  extractBlocks,
  modeOf,
  collectSnippets,
  collectUnchecked,
  uncheckedProblem,
  checkSnippets,
  checkSubpath,
  webdaPackages
};

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
