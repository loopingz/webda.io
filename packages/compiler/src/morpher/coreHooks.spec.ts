import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Project } from "ts-morph";
import { afterEach, beforeEach, expect, suite, test } from "vitest";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { useCoreHooks } from "./coreHooks.js";

const TESTS = resolve(import.meta.dirname, "../../test");
const TYPES = readFileSync(join(TESTS, "types/core.d.ts"), "utf-8");

suite("useCoreHooks", () => {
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
   * Run the module on a source, with the Webda typings
   * @param source - content of the file
   * @returns the migrated content
   */
  function transform(source: string): string {
    const project = new Project({ useInMemoryFileSystem: true });
    project.createSourceFile("types/core.d.ts", TYPES);
    const sourceFile = project.createSourceFile("test.ts", source);
    useCoreHooks(sourceFile);
    return sourceFile.getFullText();
  }

  test.each(["coreHooks.ts", "coreHooks.output.ts"])("turns %s into the output fixture", file => {
    const project = new Project();
    project.addSourceFileAtPath(join(TESTS, "types/core.d.ts"));
    const sourceFile = project.addSourceFileAtPath(join(TESTS, "4.0", file));
    useCoreHooks(sourceFile);
    expect(sourceFile.getFullText()).toBe(readFileSync(join(TESTS, "4.0/coreHooks.output.ts"), "utf-8"));
    expect(warnings()).toEqual([expect.stringMatching(/coreHooks(\.output)?\.ts:1[45] .*getRegistry\(\)/)]);
  });

  test("removes the import of Core once unused, and keeps an alias", () => {
    expect(transform(`import { Core } from "@webda/core";\nCore.get().log("INFO", "a");\n`)).toBe(
      `import { useCore } from "@webda/core";\nuseCore().log("INFO", "a");\n`
    );
    expect(transform(`import { Core as C } from "@webda/core";\nC.get().log("INFO", "a");\nlet c: C;\n`)).toBe(
      `import { Core as C, useCore } from "@webda/core";\nuseCore().log("INFO", "a");\nlet c: C;\n`
    );
    expect(
      transform(`import type { OperationContext } from "@webda/core";
export const mailer = (ctx: OperationContext) => ctx.getWebda().getService("Mailer");
`)
    ).toBe(`import type { OperationContext } from "@webda/core";
import { useDynamicService } from "@webda/core";

export const mailer = (ctx: OperationContext) => useDynamicService("Mailer");
`);
  });

  test("leaves and reports the uses without an equivalent hook", () => {
    const source = `import { Core, OperationContext } from "@webda/core";
export function legacy(ctx: OperationContext, any: any, getContext: () => OperationContext) {
  const core = Core.get();
  Core.get()?.log("INFO", "not started");
  new OperationContext(Core.get());
  ctx.getWebda().getRegistry();
  ctx?.getWebda().log("INFO", "optional");
  Core.get().getService("Registry");
  Core.get().getService?.("Mailer");
  Core.get().getLogger(this);
  Core.get() /* why */.log("INFO", "comment");
  any.getWebda().log("INFO", "untyped");
  getContext().getWebda().log("INFO", "side effect");
  return core;
}
`;
    expect(transform(source)).toBe(source);
    expect(warnings().map(w => /test\.ts:(\d+)/.exec(w)![1])).toEqual([
      "3",
      "4",
      "5",
      "6",
      "7",
      "8",
      "9",
      "10",
      "11",
      "12",
      "13"
    ]);
  });

  test("ignores what is not from Webda", () => {
    const source = `import { Core } from "./core";
class Own {
  getWebda() {
    return { log: (...args: any[]) => args };
  }
}
Core.get().log("INFO", "a");
new Own().getWebda().log("INFO", "b");
`;
    expect(transform(source)).toBe(source);
    expect(warnings()).toEqual([]);
  });

  test("does not reuse a taken name", () => {
    const source = `import { Core } from "@webda/core";
const useCore = () => undefined;
Core.get().log("INFO", "a");
export const other = { value: useCore() };
`;
    expect(transform(source)).toBe(source);
    expect(warnings()).toEqual([expect.stringContaining("useCore is already used")]);
  });

  test("ignores the get() and the getWebda() of something else than an imported class", () => {
    const source = `import { Core } from "@webda/core";
declare const make: () => any;
export const all = [make().get(), missing.get(), Core];
`;
    expect(transform(source)).toBe(source);
    expect(warnings()).toEqual([]);
  });

  test("replaces a call on a property, whatever the file imports", () => {
    expect(
      transform(`export class Mailer {
  context: import("@webda/core").OperationContext;
  send() {
    this.context.getWebda().log("INFO", "a");
  }
}
`)
    ).toBe(`import { useCore } from "@webda/core";

export class Mailer {
  context: import("@webda/core").OperationContext;
  send() {
    useCore().log("INFO", "a");
  }
}
`);
  });

  test.each([
    ["a method of the same name", `declare const tools: any;`, `tools.useCore()`, true],
    ["the hook itself", `import { useCore } from "@webda/core";`, `useCore.name`, true],
    ["the hook of another module", `import { useCore } from "./hooks";`, `useCore()`, false],
    ["another export under this name", `import { useContext as useCore } from "@webda/core";`, `useCore()`, false],
    ["a name nothing declares", ``, `useCore()`, false]
  ])("checks what the name of the hook is: %s", (_, declaration, use, isReplaced) => {
    const output = transform(
      `import { Core } from "@webda/core";\n${declaration}\nCore.get().log("INFO", "a");\n${use};\n`
    );
    expect(output.includes(`useCore().log("INFO", "a")`)).toBe(isReplaced);
    expect(warnings()).toEqual(isReplaced ? [] : [expect.stringContaining("useCore is already used in this file")]);
  });
});
