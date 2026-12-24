import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Project } from "ts-morph";
import { afterEach, beforeEach, expect, suite, test } from "vitest";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { replaceGetUuid } from "./getUuid.js";
import { WebdaMorpher } from "./morpher.js";

const TESTS = resolve(import.meta.dirname, "../../test");
const TYPES = readFileSync(join(TESTS, "types/webda.d.ts"), "utf-8");

suite("replaceGetUuid", () => {
  let logger: MemoryLogger;

  beforeEach(() => {
    logger = new MemoryLogger(useWorkerOutput());
  });

  afterEach(() => {
    logger.close();
  });

  const warnings = () =>
    logger
      .getLogs()
      .filter(l => l.log?.level === "WARN")
      .map(l => l.log!.args.join(" "));

  /**
   * Run the module on every file of an in-memory project
   * @param files - path to content
   * @param types - typings of the Webda packages
   * @returns path to content once migrated
   */
  function transform(files: Record<string, string>, types: string = TYPES): Record<string, string> {
    const project = new Project({ useInMemoryFileSystem: true });
    project.createSourceFile("types/webda.d.ts", types);
    const sources = Object.keys(files).map(path => project.createSourceFile(path, files[path]));
    sources.forEach(replaceGetUuid);
    return Object.fromEntries(sources.map(f => [f.getFilePath().substring(1), f.getFullText()]));
  }

  test.each(["getUuid.ts", "getUuid.output.ts"])("turns %s into the output fixture", file => {
    const project = new Project();
    project.addSourceFileAtPath(join(TESTS, "types/webda.d.ts"));
    const sourceFile = project.addSourceFileAtPath(join(TESTS, "4.0", file));
    replaceGetUuid(sourceFile);
    expect(sourceFile.getFullText()).toBe(readFileSync(join(TESTS, "4.0/getUuid.output.ts"), "utf-8"));
    expect(warnings()).toEqual([
      expect.stringMatching(/getUuid(\.output)?\.ts:25 .*Country declares its own getUuid/),
      expect.stringMatching(/getUuid(\.output)?\.ts:25 .*not a known model/)
    ]);
  });

  test("leaves a receiver whose subclass computes its own uuid", () => {
    const files = {
      "base.ts": `import { CoreModel } from "@webda/core";
export class Base extends CoreModel {
  id() {
    return this.getUuid();
  }
}
export const id = (model: CoreModel) => model.getUuid();
`,
      "child.ts": `import { Base } from "./base";
export class Child extends Base {
  getUuid() {
    return "child-" + super.getUuid();
  }
}
`,
      "other.ts": `import { CoreModel } from "@webda/core";
export class Other extends CoreModel {
  id() {
    return this.getUuid();
  }
}
`
    };
    const result = transform(files);
    expect(result["base.ts"]).toBe(files["base.ts"]);
    expect(result["child.ts"]).toBe(files["child.ts"]);
    expect(result["other.ts"]).toContain("this.getUUID()");
    expect(warnings()).toEqual([
      expect.stringMatching(/base\.ts:4 .*Child, a subclass of Base, declares its own getUuid/),
      expect.stringMatching(/base\.ts:7 .*a subclass of CoreModel, declares its own getUuid/),
      expect.stringMatching(/child\.ts:4 .*super/)
    ]);
  });

  test("leaves a model storing its uuid in another field", () => {
    const files = {
      "a.ts": `import { CoreModel } from "@webda/core";
export class Named extends CoreModel {
  static getUuidField() {
    return "name";
  }
}
export class SubNamed extends Named {}
export const ids = (a: Named, b: SubNamed) => [a.getUuid(), b.getUuid()];
`
    };
    expect(transform(files)).toEqual(files);
    expect(warnings()).toHaveLength(2);
    expect(warnings()[1]).toContain("Named declares its own getUuidField");
  });

  test("replaces the calls only", () => {
    const files = {
      "a.ts": `import { CoreModel } from "@webda/core";
export class Task extends CoreModel {}
class Plain {
  getUuid() {
    return "plain";
  }
}
export const a = (task: Task, any: any, shape: { getUuid?: () => string }) => [
  task.getUuid,
  new Plain().getUuid(),
  any.getUuid(),
  shape.getUuid?.()
];
export const generic = <T extends Task>(task: T) => task.getUuid();
export const nullable = (task: Task | undefined | null) => task!.getUuid();
export const mixed = (task: Task | Plain) => task.getUuid();
`
    };
    const result = transform(files);
    expect(result["a.ts"]).toBe(
      files["a.ts"].replace("=> task.getUuid()", "=> task.getUUID()").replace("task!.getUuid()", "task!.getUUID()")
    );
    expect(warnings().map(w => /a\.ts:(\d+)/.exec(w)![1])).toEqual(["11", "16"]);
  });

  test("leaves the calls that expect no uuid", () => {
    const calls = [
      "if (task.getUuid()) run();",
      "while (!task.getUuid()) run();",
      "export const a = task.getUuid() ? 1 : 2;",
      "export const b = task.getUuid() || task.name;",
      "export const c = (task.getUuid() as string) ?? task.name;",
      "export const d = task.getUuid() && run();",
      "export const e = task.getUuid() === undefined;",
      "export const f = null != task.getUuid();",
      "export const g = task.getUuid()?.length;",
      "export const h = Boolean(task.getUuid());",
      "export const i = tasks.map(t => t.getUuid()).filter(Boolean);",
      "export const j = tasks.map(t => { return t.getUuid(); }).filter(id => id !== undefined);",
      "export const k = [task.getUuid()].filter(id => !!id);",
      "export const l = tasks.filter(t => t.getUuid());",
      "export const m = (task.name || task.getUuid()) ? 1 : 2;",
      "const id = task.getUuid(); if (!id) run();"
    ];
    const files = {
      "a.ts": `import { CoreModel } from "@webda/core";
export class Task extends CoreModel { name?: string }
declare const task: Task, tasks: Task[], run: () => void;
${calls.join("\n")}
`
    };
    expect(transform(files)).toEqual(files);
    expect(warnings()).toEqual(
      calls.map((_, i) => expect.stringMatching(new RegExp(`a\\.ts:${i + 4} .*expects no uuid`)))
    );
  });

  test("replaces the calls that only use the uuid", () => {
    const source = `import { CoreModel } from "@webda/core";
export class Task extends CoreModel { name?: string }
declare const task: Task, tasks: Task[], run: (id: string) => string;
if (task.getUuid() === "a") run(task.getUuid());
if (run(task.getUuid())) run("");
export const a = task.name || task.getUuid();
export const b = task.name ? task.getUuid() : "none";
export const c = tasks.map(t => t.getUuid()).filter(id => id !== "a");
export const d = tasks.filter(t => t.getUuid() !== "a");
const id = task.getUuid();
run(id);
`;
    expect(transform({ "a.ts": source })["a.ts"]).toBe(source.replaceAll("getUuid", "getUUID"));
    expect(warnings()).toEqual([]);
  });

  test("works while the application still has the Webda 3 typings", () => {
    const types = `declare module "@webda/core" {
  export class CoreModel {
    getUuid(): string;
    static getUuidField(): string;
  }
  export class ModelRef<T extends CoreModel> {
    getUuid(): string;
  }
}
`;
    const files = {
      "a.ts": `import { CoreModel, ModelRef } from "@webda/core";
export class Task extends CoreModel {}
export const ids = (task: Task, ref: ModelRef<Task>) => [task.getUuid(), ref.getUuid()];
`
    };
    expect(transform(files, types)["a.ts"]).toContain("[task.getUUID(), ref.getUuid()]");
    expect(warnings()).toEqual([expect.stringMatching(/a\.ts:3 .*not a known model/)]);
  });

  test("leaves the same calls in a default run, that also renames the models", async () => {
    const root = mkdtempSync(join(tmpdir(), "morpher-getuuid-"));
    try {
      const files: Record<string, string> = {
        "tsconfig.json": JSON.stringify({ include: ["src/**/*.ts", "types/*.ts"] }),
        "types/webda.d.ts": TYPES,
        "src/aaa.ts": `import { CoreModel } from "@webda/core";
export class Other extends CoreModel {
  id() {
    return this.getUuid();
  }
}
`,
        "src/base.ts": `import { CoreModel } from "@webda/core";
export class Base extends CoreModel {
  id() {
    return this.getUuid();
  }
}
`,
        "src/child.ts": `import { Base } from "./base";
export class Child extends Base {
  getUuid() {
    return "child";
  }
}
`,
        "src/use.ts": `import { Base } from "./base";
export const use = (base: Base) => base.getUuid();
`
      };
      for (const file of Object.keys(files)) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), files[file]);
      }
      const morpher = new WebdaMorpher({ project: { tsConfigFilePath: join(root, "tsconfig.json") } });
      await morpher.check();

      const suffix = morpher.modules.modelFiles ? ".model" : "";
      const read = (file: string) => readFileSync(join(root, "src", file), "utf-8");
      expect(read(`aaa${suffix}.ts`)).toContain("this.getUUID()");
      expect(read(`base${suffix}.ts`)).toContain("this.getUuid()");
      expect(read("use.ts")).toContain("base.getUuid()");
      // The other modules report too
      expect(warnings().filter(warning => warning.includes("getUuid()"))).toEqual([
        expect.stringMatching(/base(\.model)?\.ts:4 .*Child, a subclass of Base/),
        expect.stringMatching(/use\.ts:2 .*Child, a subclass of Base/)
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("tells the checks of a missing uuid from the other uses", () => {
    const use = (body: string) =>
      `import { CoreModel } from "@webda/core";\nexport function use(task: CoreModel, run: any, isSet: any, list: any) {\n  ${body}\n}\n`;
    const checked = [
      `for (; task.getUuid(); ) run();`,
      `return typeof task.getUuid();`,
      `return [task.getUuid()].filter(function (id) { return id !== undefined; });`
    ];
    for (const body of checked) {
      expect(transform({ "test.ts": use(body) })["test.ts"], body).toBe(use(body));
      expect(warnings().at(-1), body).toContain("the code expects no uuid in some cases");
    }
    expect(warnings()).toHaveLength(checked.length);
    for (const body of [
      `for (task.getUuid(); run(); ) run();`,
      // Not known to look for the missing values
      `return [task.getUuid()].filter(isSet);`,
      `return [task.getUuid()].filter;`,
      `return run(() => task.getUuid());`
    ]) {
      expect(transform({ "test.ts": use(body) })["test.ts"], body).toBe(use(body.replace("getUuid", "getUUID")));
    }
    // Not the method of a model, that takes no argument
    const other = use(`return task.getUuid("v4");`);
    expect(transform({ "test.ts": other })["test.ts"]).toBe(other);
    expect(warnings()).toHaveLength(checked.length);
  });
});
