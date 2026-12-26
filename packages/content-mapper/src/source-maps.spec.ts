import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { SourceMap, type SourceMapPayload } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findTscBinary } from "./patch-tsc.ts";
import { emitProject } from "./schema/worker.ts";
import { authoredSourceMaps } from "./source-maps.ts";

const here = dirname(fileURLToPath(import.meta.url));
const HEAD = `import { Model } from "./runtime.js";\n`;

/** What each generator writes, with calls of `at()` before, between and after: each one has its own number. */
const cases: Record<string, Record<string, string>> = {
  accessors: {
    "task.model.ts": `at(0);
${HEAD}export class Task extends Model {
  first = at(1);
  /** When */
  public created: Date =
    at(2) ?? new Date();
  second = at(3); due?: Date; third = at(4);
  run() {
    if (at(5)) return;
    throw at(6);
  }
}
at(7);
export class Other extends Model {
  toJSON() { return at(8); }
  end: Date; last = at(9);
}
at(10);
`
  },
  "relations and imports": {
    "user.model.ts": `${HEAD}export class User extends Model {}\n`,
    "task.model.ts": `import type { ManyToOne, ModelLink, OneToMany, ModelRelated } from "./runtime.js";
import { Model } from "./runtime.js"; at(0);
import { type User } from "./user.model.js"; at(1);
export class Task extends Model {
  owner?: ManyToOne<User>;
  others: OneToMany<
    User>;
  first = at(2);
  links: ModelLinksAny<string> =
    at(3) ?? new ModelLinksAny<string>();
  run() { throw at(4); }
}
import { ModelLinksAny } from "./runtime.js";
at(5);
`
  },
  behaviors: {
    "mfa.model.ts": `${HEAD}/** @WebdaBehavior */
export class Mfa {
  first = at(0);
  run() { throw at(1); }
}
export class Holder extends Model {
  // Several lines are added
  mfa: Mfa;
  second = at(2);
}
at(3);
`
  },
  queries: {
    "task.service.ts": `import type { WebdaQLString } from "./runtime.js";
declare function query(filter: WebdaQLString<{ title: string }>): void;
export function run() {
  query(\`title = \${
    at(0)
  } AND title = \${at(1)}\`); at(2);
  throw at(3);
}
at(4);
`
  }
};

describe("source maps of a build", () => {
  let dir: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "content-mapper-maps-")));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /**
   * Build a project
   * @param files - its sources, by name
   * @param options - compiler options
   * @param runtime - the module of the generated imports
   */
  function build(files: Record<string, string>, options: object = { sourceMap: true }, runtime = "./runtime.js") {
    const write = (file: string, text: string) => {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), text);
    };
    write("package.json", `{ "type": "module" }`);
    const compilerOptions = {
      target: "es2022",
      module: "nodenext",
      strict: true,
      strictPropertyInitialization: false,
      types: [],
      rootDir: "src",
      outDir: "lib",
      ...options
    };
    write("tsconfig.json", JSON.stringify({ compilerOptions, include: ["src/**/*"] }));
    write(
      "src/runtime.ts",
      `${readFileSync(join(here, "..", "test", "fixture", "src", "runtime.ts"), "utf8")}
export type WebdaQLString<T> = string & { __webdaQL?: T };
export class ModelLinksAny<T> {
  held?: T;
  /** @WebdaAutoSetter */
  set(value: string[]): void { void value; }
  toJSON(): string[] { return []; }
}
`
    );
    write("src/at.d.ts", "declare function at(n: number): any;\n");
    for (const [name, text] of Object.entries(files)) write(`src/${name}`, text);
    const report = emitProject(join(dir, "tsconfig.json"), join(dir, "src"), {
      storageModule: runtime,
      qlModule: runtime
    });
    expect(report.diagnostics).toBe("");
  }

  /**
   * Line and character of an offset, zero-based
   * @param text - the text
   * @param offset - the offset
   * @returns them
   */
  const position = (text: string, offset: number): [number, number] => {
    const lines = text.slice(0, offset).split(/\r?\n/);
    return [lines.length - 1, lines.at(-1)!.length];
  };

  /**
   * Check that what a pattern finds in the output comes from the same text of the source
   * @param output - emitted file
   * @param source - its source
   * @param pattern - what to look for
   * @param payload - the map, the one next to the output otherwise
   * @returns what was found
   */
  function check(output: string, source: string, pattern: RegExp, payload?: SourceMapPayload): string[] {
    const js = readFileSync(join(dir, output), "utf8");
    const text = readFileSync(join(dir, source), "utf8");
    const map = new SourceMap(payload ?? JSON.parse(readFileSync(join(dir, `${output}.map`), "utf8")));
    return [...js.matchAll(pattern)].map(({ 0: found, index }) => {
      const { originalLine, originalColumn } = map.findEntry(...position(js, index)) as {
        originalLine: number;
        originalColumn: number;
      };
      expect([originalLine, originalColumn], `${found} in ${output}`).toEqual(position(text, text.indexOf(found)));
      return found;
    });
  }

  const CALL = /(throw )?at\(\d+\)/g;

  for (const [name, files] of Object.entries(cases)) {
    for (const eol of ["\n", "\r\n"]) {
      it(`${name} (${JSON.stringify(eol)})`, () => {
        const sources = Object.entries(files).map(([file, text]) => [file, text.replaceAll("\n", eol)]);
        build(Object.fromEntries(sources));
        for (const [file, text] of sources) {
          const found = check(`lib/${file.replace(/ts$/, "js")}`, `src/${file}`, CALL);
          expect(found.sort()).toEqual([...text.matchAll(CALL)].map(match => match[0]).sort());
        }
      });
    }
  }

  it("puts what is generated on its cause", () => {
    build(cases.accessors);
    const js = readFileSync(join(dir, "lib", "task.model.js"), "utf8");
    const map = new SourceMap(JSON.parse(readFileSync(join(dir, "lib", "task.model.js.map"), "utf8")));
    const text = cases.accessors["task.model.ts"];
    for (const [generated, cause] of [
      ["get created()", "created: Date"],
      ["new Date(value)", "created: Date"],
      ["toJSON()", "Task extends"]
    ]) {
      const { originalLine, originalColumn } = map.findEntry(...position(js, js.indexOf(generated))) as any;
      expect([originalLine, originalColumn], generated).toEqual(position(text, text.indexOf(cause)));
    }
  });

  it("is what Node shows for an error", () => {
    build({
      "index.model.ts": `${HEAD}export class Task extends Model {
  created: Date;
  run() {
    throw new Error("here");
  }
}
new Task().run();
`
    });
    const run = spawnSync(process.execPath, ["--enable-source-maps", join(dir, "lib", "index.model.js")], {
      encoding: "utf8"
    });
    expect(run.stderr).toContain(`${join(dir, "src", "index.model.ts")}:5:11`);
    expect(run.stderr).toContain(`${join(dir, "src", "index.model.ts")}:8:12`);
  });

  it("maps the declarations", () => {
    const files = { "sub/task.model.ts": cases.accessors["task.model.ts"].replace("./runtime.js", "../runtime.js") };
    build(files, { declaration: true, declarationMap: true }, "../runtime.js");
    const found = check(
      "lib/sub/task.model.d.ts",
      "src/sub/task.model.ts",
      /\b(first|second|third|last|Other)\b|run\(\)/g
    );
    expect(found).toEqual(["first", "second", "third", "run()", "Other", "last"]);
  });

  /** A source in a folder, and one that has its name without the folder and is not rewritten */
  const nested = {
    "sub/task.model.ts": cases.accessors["task.model.ts"].replace("./runtime.js", "../runtime.js"),
    "task.model.ts": "at(0);\nexport {};\n"
  };

  it.each([
    ["sourceRoot", { sourceMap: true, sourceRoot: "https://example.com/src" }],
    ["mapRoot, a folder", { sourceMap: true, mapRoot: "maps" }],
    ["mapRoot, an address", { sourceMap: true, mapRoot: "https://example.com/maps" }],
    ["no rootDir", { sourceMap: true, sourceRoot: "/", rootDir: undefined }]
  ])("finds the source with %s", (_name, options) => {
    build(nested, options, "../runtime.js");
    const lib = options.rootDir === undefined && "rootDir" in options ? "lib/src" : "lib";
    expect(check(`${lib}/sub/task.model.js`, "src/sub/task.model.ts", CALL)).toHaveLength(11);
    expect(check(`${lib}/task.model.js`, "src/task.model.ts", CALL)).toHaveLength(1);
  });

  it("ignores a byte order mark", () => {
    build({ "task.model.ts": `\ufeff${cases.accessors["task.model.ts"]}` });
    const map = JSON.parse(readFileSync(join(dir, "lib", "task.model.js.map"), "utf8"));
    writeFileSync(join(dir, "src", "task.model.ts"), cases.accessors["task.model.ts"]);
    expect(check("lib/task.model.js", "src/task.model.ts", CALL, map)).toHaveLength(11);
  });

  it("moves an inlined map, with the authored text", () => {
    build(cases.accessors, { inlineSourceMap: true, inlineSources: true });
    const js = readFileSync(join(dir, "lib", "task.model.js"), "utf8");
    const map = JSON.parse(Buffer.from(/base64,(\S+)\s*$/.exec(js)![1], "base64").toString());
    expect(map.sourcesContent).toEqual([cases.accessors["task.model.ts"]]);
    expect(check("lib/task.model.js", "src/task.model.ts", CALL, map)).toHaveLength(11);
  });

  it("keeps a position that has no source", () => {
    const original = "a;\nb;\n";
    const edits = [{ start: 0, end: 0, text: "generated;\n", source: "test" }];
    const move = authoredSourceMaps(new Map([[join(dir, "a.ts").replace(/\\/g, "/"), { original, edits }]]), dir);
    // Positions in the source: 2,1 then 3,1
    const map = { version: 3, sources: ["a.ts"], names: [], mappings: "AACA,E;A,AACA" };
    expect(JSON.parse(move(join(dir, "a.js.map"), JSON.stringify(map)))).toEqual({ ...map, mappings: "AAAA,E;A,AACA" });
  });

  it("does not touch the map of a source that is not rewritten", () => {
    // Long lines and a large file: every size of number is in the map
    const text = `${"\n".repeat(3000)}export const a = [${"at(1), ".repeat(3000)}];\nexport const b = 1;\n`;
    build({ "plain.ts": text, "task.model.ts": `${HEAD}export class Task extends Model {\n  at: Date;\n}\n${text}` });
    const maps = ["plain", "task.model"].map(name => readFileSync(join(dir, "lib", `${name}.js.map`), "utf8"));
    const run = spawnSync(findTscBinary()!, ["-p", dir, "--outDir", join(dir, "tsc")], { encoding: "utf8" });
    expect(run.stdout).toBe("");
    expect(maps[0]).toBe(readFileSync(join(dir, "tsc", "plain.js.map"), "utf8"));
    // For the lines after the class, what TypeScript finds in the authored text
    const calls = (map: string) => JSON.parse(map).mappings.split(";").slice(-2);
    expect(calls(maps[1])).toEqual(calls(readFileSync(join(dir, "tsc", "task.model.js.map"), "utf8")));
  });
});
