import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Diagnostic } from "typescript/sync";
import { findTscBinary, patchTsc } from "./patch-tsc.ts";
import { applyEdits, type Edit, type EditOrigin } from "./plan.ts";
import { authoredDiagnostics, originalOffsets } from "./positions.ts";
import { emitProject } from "./schema/worker.ts";
import { buildMappedText, SpanMapKind } from "./spans.ts";
import { runTwoPass } from "./twopass.ts";

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Pseudo random numbers, the same ones in each run
 * @returns a function giving an integer below its argument
 */
function randomNumbers(): (max: number) => number {
  let state = 1;
  return max => {
    state = (state * 48271) % 2147483647;
    return state % max;
  };
}

describe("originalOffsets", () => {
  it("finds every position of random edits of random texts", () => {
    const random = randomNumbers();
    const text = (length: number) => Array.from({ length }, () => "ab \n_1{"[random(7)]).join("");
    for (let run = 0; run < 500; run++) {
      const original = text(1 + random(60));
      const edits: Edit[] = [];
      // Position of each character of the rewritten text, built with it, and whether it is a generated one
      const expected: { offset: number; generated: boolean }[] = [];
      const pushAuthored = (from: number, to: number) => {
        for (let offset = from; offset < to; offset++) expected.push({ offset, generated: false });
      };
      let cursor = 0;
      while (cursor < original.length && random(6)) {
        const start = cursor + random(original.length - cursor + 1);
        const end = random(3) ? start + random(original.length - start + 1) : start;
        pushAuthored(cursor, start);
        const anchor = random(2) ? random(original.length) : undefined;
        const origins: EditOrigin[] = [];
        let generated = "";
        const pushGenerated = (part: string, offset: number) => {
          generated += part;
          for (let i = 0; i < part.length; i++) expected.push({ offset, generated: true });
        };
        pushGenerated(text(random(8)), anchor ?? start);
        while (random(2)) {
          const from = random(original.length);
          const length = random(original.length - from + 1);
          origins.push({ at: generated.length, length, start: from, copied: random(2) === 0 });
          if (origins.at(-1)!.copied) {
            generated += original.slice(from, from + length);
            pushAuthored(from, from + length);
          } else {
            pushGenerated(text(length), from);
          }
          pushGenerated(text(random(4)), anchor ?? start);
        }
        edits.push({ start, end, text: generated, source: "test", anchor, origins });
        cursor = end;
        // Two edits cannot be told apart by their position alone when one is an insertion at the end of the other
        if (cursor < original.length) pushAuthored(cursor, ++cursor);
      }
      pushAuthored(cursor, original.length);

      const rewritten = applyEdits(original, edits);
      expect(rewritten.length).toBe(expected.length);
      // The order of the edits does not matter
      const offsetOf = originalOffsets([...edits].reverse());
      expected.forEach(({ offset, generated }, position) => {
        expect(offsetOf(position), `run ${run}, position ${position}`).toBe(offset);
        if (!generated) expect(original[offset]).toBe(rewritten[position]);
      });
      expect(offsetOf(rewritten.length)).toBe(original.length);

      // The editor is told the same
      const mapped = buildMappedText(original, edits);
      expect(mapped.text).toBe(rewritten);
      let end = 0;
      for (const [at, length, start, originalLength, kind] of mapped.mappings) {
        expect(at).toBeGreaterThanOrEqual(end);
        end = at + length;
        expect(start + originalLength).toBeLessThanOrEqual(original.length);
        if (kind === SpanMapKind.Verbatim) {
          expect(rewritten.slice(at, end)).toBe(original.slice(start, start + originalLength));
        }
      }
    }
  });

  it("ignores an edit that is not applied", () => {
    const edits = [
      { start: 0, end: 4, text: "X", source: "test" },
      { start: 3, end: 5, text: "YYYY", source: "test" }
    ];
    expect(applyEdits("abcdef", edits)).toBe("Xef");
    expect([0, 1, 2, 3].map(originalOffsets(edits))).toEqual([0, 4, 5, 6]);
  });
});

describe("authoredDiagnostics", () => {
  const original = "one\r\ntwo\nthree\rfour\u2028five\nsix\n";
  const move = authoredDiagnostics(
    new Map([["a.ts", { original, edits: [{ start: 0, end: 0, text: "new\nnew\n", source: "test", anchor: 5 }] }]])
  );
  /**
   * A diagnostic of the rewritten file
   * @param from - line and character it starts at
   * @param to - line and character it ends at
   * @param more - other fields
   * @returns the diagnostic
   */
  const at = (from: [number, number], to: [number, number], more: Partial<Diagnostic> = {}): Diagnostic => ({
    fileName: "a.ts" as Diagnostic["fileName"],
    pos: -1,
    end: -1,
    startPosition: { line: from[0], character: from[1] },
    endPosition: { line: to[0], character: to[1] },
    code: 1,
    category: 1,
    text: "message",
    ...more
  });

  it("moves the positions, the code frame, the message chain and the related information", () => {
    const frame = { sourceLines: [{ line: 0, text: "generated" }] };
    const moved = move(
      at([3, 1], [4, 2], {
        ...frame,
        messageChain: [at([4, 0], [4, 5])],
        relatedInformation: [at([0, 1], [0, 2], frame), at([0, 1], [0, 2], { fileName: "b.ts" as any })]
      })
    );
    expect(moved).toMatchObject({
      pos: 6,
      end: 11,
      startPosition: { line: 1, character: 1 },
      endPosition: { line: 2, character: 2 },
      sourceLines: [
        { line: 1, text: "two" },
        { line: 2, text: "three" }
      ]
    });
    expect(moved.messageChain![0]).toMatchObject({ pos: 9, end: 14, startPosition: { line: 2, character: 0 } });
    // A generated line is at what caused it, with its line in the frame
    expect(moved.relatedInformation![0]).toMatchObject({ pos: 5, end: 6, sourceLines: [{ line: 1, text: "two" }] });
    // Another file, not rewritten
    expect(moved.relatedInformation![1].startPosition).toEqual({ line: 0, character: 1 });
  });

  it("shows the first and the last two lines of a long range, as TypeScript does", () => {
    const { sourceLines } = move(at([2, 0], [7, 3], { sourceLines: [] }));
    expect(sourceLines).toEqual([
      { line: 0, text: "one" },
      { line: 1, text: "two" },
      { line: 4, text: "five" },
      { line: 5, text: "six" }
    ]);
  });

  it("keeps an empty range empty, and a diagnostic without position as it is", () => {
    expect(move(at([3, 1], [3, 1]))).toMatchObject({ pos: 6, end: 6 });
    const global = { ...at([0, 0], [0, 0]), fileName: undefined };
    expect(move(global)).toEqual(global);
    const file = { ...at([0, 0], [0, 0]), startPosition: undefined };
    expect(move(file)).toEqual(file);
  });
});

/** One error: the file, the text it is on (from its first character), and its code. */
type ExpectedError = [file: string, on: string, code: number];

const HEAD = `import { Model } from "./runtime.js";\n`;

/** Each generator, with errors before, in and after what it writes. */
const cases: Record<string, { files: Record<string, string>; errors: ExpectedError[]; missing?: "storage" | "ql" }> = {
  "accessors: an import, accessors and toJSON": {
    files: {
      "task.model.ts": `${HEAD}export class Task extends Model {
  first = this.missing1;
  /** When */
  public created: Date =
    this.missing2;
  second = this.missing3;
}
export class Other extends Model {
  third = this.missing4;
}
`
    },
    errors: [1, 2, 3, 4].map(n => ["task.model.ts", `missing${n}`, 2339])
  },
  "accessors: what follows a decorated attribute on its line": {
    files: {
      "task.model.ts": `${HEAD}const deco = (..._: any[]): any => {};
export class Task extends Model {
  @deco private created: Date; next: number = "s"; @deco readonly due: Date; last = this.missing1;
  end = this.missing2;
}
`
    },
    errors: [
      ["task.model.ts", "next", 2322],
      ["task.model.ts", "missing1", 2339],
      ["task.model.ts", "missing2", 2339]
    ]
  },
  "accessors: the generated import": {
    files: { "task.model.ts": `${HEAD}export class Task extends Model {\n  created: Date;\n}\n` },
    missing: "storage",
    errors: [
      ["task.model.ts", "created", 2307],
      ["task.model.ts", "created", 7053],
      ["task.model.ts", "created", 7053]
    ]
  },
  "accessors: the generated accessors and toJSON": {
    files: {
      "base.ts": `${HEAD}export class Base extends Model {\n  due: string = "";\n}\nexport class Text extends Model {
  toJSON(): { text: string } {\n    return { text: "" };\n  }\n}\n`,
      "task.model.ts": `import { Base, Text } from "./base.js";
export class Task extends Base {
  due: Date;
}
export class Note extends Text {
  at: Date;
  last = this.missing;
  toJSON(): number {
    return 1;
  }
}
`
    },
    errors: [
      ["task.model.ts", "due", 2416],
      ["task.model.ts", "due", 2611],
      ["task.model.ts", "due", 2416],
      ["task.model.ts", "missing", 2339],
      ["task.model.ts", "toJSON", 2416]
    ]
  },
  "accessors: relations and a promoted import": {
    files: {
      "user.model.ts": `${HEAD}export class User extends Model {}\n`,
      "task.model.ts": `import type { ManyToOne, ModelLink, OneToMany, ModelRelated } from "./runtime.js";
import { Model } from "./runtime.js"; void missing1;
import { type User } from "./user.model.js"; void missing2;
export class Task extends Model {
  owner?: ManyToOne<User>;
  others: OneToMany<
    User>;
  first = missing3;
  links: ModelLinksAny<string> =
    missing4;
  second = missing5;
}
import { ModelLinksAny } from "./runtime.js";
void missing6;
`
    },
    errors: [1, 2, 3, 4, 5, 6].map(n => ["task.model.ts", `missing${n}`, 2304])
  },
  "behaviors: members and hydration": {
    files: {
      "mfa.model.ts": `${HEAD}/** @WebdaBehavior */
export class Mfa {
  constructor(public secret: string) {}
  first = missing1;
}
export class Holder extends Model {
  // Several lines are added
  mfa: Mfa;
  second = missing2;
}
void missing3;
`
    },
    errors: [
      ["mfa.model.ts", "missing1", 2304],
      ["mfa.model.ts", "missing2", 2304],
      ["mfa.model.ts", "mfa: Mfa", 2554],
      ["mfa.model.ts", "missing3", 2304]
    ]
  },
  "behaviors: the generated import": {
    files: { "mfa.model.ts": `/** @WebdaBehavior */\nexport class Mfa {\n  secret = "";\n}\n` },
    missing: "storage",
    errors: [["mfa.model.ts", "Mfa", 2307]]
  },
  "queries: the import, and the values of a template": {
    files: {
      "task.service.ts": `${HEAD}import type { WebdaQLString } from "./runtime.js";
declare function query(filter: WebdaQLString<{ title: string }>): void;
query(\`title = \${
  missing1
} AND title = \${missing2}\`); void missing3;
void missing4;
query(\`title = \${Model.name}\`); void missing5;
`
    },
    errors: [1, 2, 3, 4, 5].map(n => ["task.service.ts", `missing${n}`, 2304])
  },
  "queries: the generated import": {
    files: {
      "task.service.ts": `import type { WebdaQLString } from "./runtime.js";
declare function query(filter: WebdaQLString<{ title: string }>): void;
query(\`title = \${1}\`);
`
    },
    missing: "ql",
    errors: [["task.service.ts", "`title", 2307]]
  }
};

describe("diagnostics of a build", () => {
  let dir: string;
  let count = 0;

  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "content-mapper-positions-")));
    patchTsc({ binaryPath: findTscBinary(import.meta.url) });
    mkdirSync(join(dir, "node_modules", "@webda"), { recursive: true });
    symlinkSync(join(here, ".."), join(dir, "node_modules", "@webda", "content-mapper"), "junction");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /**
   * Write a project
   * @param files - its sources, by name
   * @param modules - the modules of the generated imports
   * @returns its folder
   */
  function project(
    files: Record<string, string>,
    modules = { storageModule: "./runtime.js", qlModule: "./runtime.js" }
  ) {
    const root = join(dir, `project${count++}`);
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "package.json"), `{ "type": "module" }`);
    writeFileSync(
      join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "es2022",
          module: "nodenext",
          moduleResolution: "nodenext",
          strict: true,
          strictPropertyInitialization: false,
          noEmit: true,
          types: []
        },
        include: ["src/**/*"],
        contentMappers: [
          { package: "@webda/content-mapper", extensions: [".model.ts", ".service.ts", ".flow.ts"], options: modules }
        ]
      })
    );
    const runtime = readFileSync(join(here, "..", "test", "fixture", "src", "runtime.ts"), "utf8");
    writeFileSync(
      join(root, "src", "runtime.ts"),
      `${runtime}
export type WebdaQLString<T> = string & { __webdaQL?: T };
export class ModelLinksAny<T> {
  held?: T;
  /** @WebdaAutoSetter */
  set(value: string[]): void { void value; }
  toJSON(): string[] { return []; }
}
`
    );
    for (const [name, text] of Object.entries(files)) writeFileSync(join(root, "src", name), text);
    return root;
  }

  /**
   * Line and column of a text, one-based
   * @param source - the file
   * @param on - the text, once in the file
   * @returns `line,column`
   */
  function position(source: string, on: string): string {
    const offset = source.search(new RegExp(`(?<![\\w])${on.replace(/[\`{}()$]/g, "\\$&")}(?![\\w])`));
    expect(offset, on).toBeGreaterThanOrEqual(0);
    const lines = source.slice(0, offset).split(/\r?\n/);
    return `${lines.length},${lines.at(-1)!.length + 1}`;
  }

  for (const [name, { files, errors, missing }] of Object.entries(cases)) {
    for (const eol of ["\n", "\r\n"]) {
      it(`${name} (${JSON.stringify(eol)})`, () => {
        const sources = Object.fromEntries(
          Object.entries(files).map(([file, text]) => [file, text.replaceAll("\n", eol)])
        );
        const modules = {
          storageModule: missing === "storage" ? "./missing.js" : "./runtime.js",
          qlModule: missing === "ql" ? "./missing.js" : "./runtime.js"
        };
        const root = project(sources, modules);
        const positions = (output: string) =>
          [...output.matchAll(/^src\/(\S+)\((\d+,\d+)\): error TS(\d+)/gm)]
            .map(match => match.slice(1).join(" "))
            .sort();
        const expected = errors.map(([file, on, code]) => `${file} ${position(sources[file], on)} ${code}`).sort();

        const report = emitProject(join(root, "tsconfig.json"), join(root, "src"), modules);
        expect(positions(report.diagnostics), report.diagnostics).toEqual(expected);

        // The editor and `tsc` go through the mapper process, and its span map
        const run = spawnSync(
          findTscBinary(import.meta.url),
          ["-p", "tsconfig.json", "--runExternalCode", "--pretty", "false"],
          { cwd: root, encoding: "utf8" }
        );
        expect(positions(run.stdout), run.stdout).toEqual(expected);
      }, 60_000);
    }
  }

  it("flows: an error in the declarations is on the flow class", () => {
    const flow = `import { Workflow } from "./workflow.js";

/** The first flows. */
export class Orders extends Workflow {
  async first(id: string) {
    return id;
  }
}
export class Carts extends Workflow {
  static Second = 1;
  async second(id: string) {
    return id;
  }
}
void missing;
`;
    const workflow = readFileSync(join(here, "..", "test", "flows-fixture", "src", "workflow.ts"), "utf8");
    const root = project({ "shop.flow.ts": flow, "workflow.ts": workflow });
    const { diagnostics } = emitProject(join(root, "tsconfig.json"), join(root, "src"));
    for (const [on, code] of [
      ["Second = 1", "TS2300"],
      // The one of the declaration
      ["Carts", "TS2300"],
      ["missing", "TS2304"]
    ]) {
      expect(diagnostics).toContain(`src/shop.flow.ts(${position(flow, on)}): error ${code}`);
    }
  });

  it("reports the related information in its own file, with the authored lines", () => {
    const base = `${HEAD}export class Base extends Model {
  created: Date;
}
export interface Shape {
  /** Required */
  required: string;
}
`;
    const user = `import type { Shape } from "./base.model.js";
import { Model } from "./runtime.js";
export class User extends Model {
  at: Date;
}
export const shape: Shape = {};
`;
    const root = project({ "base.model.ts": base, "user.model.ts": user });
    const { diagnostics } = runTwoPass({
      configFile: join(root, "tsconfig.json"),
      rootDir: join(root, "src"),
      storageModule: "./runtime.js"
    });
    expect(diagnostics).toHaveLength(1);
    const [diagnostic] = diagnostics;
    expect(diagnostic.fileName).toMatch(/user\.model\.ts$/);
    expect(diagnostic.startPosition).toEqual({ line: 5, character: 13 });
    expect(diagnostic.sourceLines).toEqual([{ line: 5, text: "export const shape: Shape = {};" }]);
    expect(diagnostic.relatedInformation).toHaveLength(1);
    const [related] = diagnostic.relatedInformation;
    expect(related.fileName).toMatch(/base\.model\.ts$/);
    expect(related.startPosition).toEqual({ line: 6, character: 2 });
    expect(related.sourceLines).toEqual([{ line: 6, text: "  required: string;" }]);
  });
});
