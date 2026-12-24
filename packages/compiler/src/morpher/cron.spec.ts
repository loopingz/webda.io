import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Project } from "ts-morph";
import { afterEach, beforeEach, expect, suite, test } from "vitest";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { migrateCron } from "./cron.js";

const FIXTURES = resolve(import.meta.dirname, "../../test/4.0");

suite("migrateCron", () => {
  let logger: MemoryLogger;

  beforeEach(() => {
    logger = new MemoryLogger(useWorkerOutput());
  });

  afterEach(() => {
    logger.close();
  });

  const logs = (level: string) =>
    logger
      .getLogs()
      .filter(l => l.log?.level === level)
      .map(l => l.log!.args.join(" "));
  const warnings = () => logs("WARN");

  /**
   * Run the module on a source, and check that a second run changes nothing
   * @param source - content of the file
   * @returns the migrated content and the reports of the first run
   */
  function transform(source: string): { output: string; reports: string[] } {
    const sourceFile = new Project({ useInMemoryFileSystem: true }).createSourceFile("test.ts", source);
    migrateCron(sourceFile);
    const output = sourceFile.getFullText();
    const reports = warnings();
    migrateCron(sourceFile);
    expect(sourceFile.getFullText()).toBe(output);
    return { output, reports };
  }

  /**
   * Wrap members in a service
   * @param members - members of the class
   * @param imports - names imported from `@webda/core`
   * @returns the content of the file
   */
  const service = (members: string, imports = "Cron, Operation, Service") =>
    `import { ${imports} } from "@webda/core";\nclass MyService extends Service {\n  ${members}\n}\n`;

  test("turns the fixture into its output, which is a fixed point", () => {
    const output = readFileSync(join(FIXTURES, "cron.output.ts"), "utf-8");
    const sourceFile = new Project().addSourceFileAtPath(join(FIXTURES, "cron.ts"));
    const lines = output.split("\n");
    const at = (method: string, offset: number) => lines.findIndex(line => line.includes(` ${method}(`)) + 1 - offset;
    const skipped = Object.entries({
      tooMany: "it has more arguments than the method has parameters",
      destructured: "the method has a destructured parameter",
      rest: "the method has a rest parameter",
      spread: "its arguments are spread",
      options: "its object can be the input or the value of options",
      missing: "region is required and has no value",
      ambiguous: "its object can be the input or the value of filter"
    }).map(([method, reason]) =>
      expect.stringContaining(`cron.ts:${at(method, 1)} @Cron of SkippedService.${method} is not migrated: ${reason}`)
    );

    migrateCron(sourceFile);
    expect(sourceFile.getFullText()).toBe(output);
    expect(warnings()).toEqual(skipped);
    expect(logs("INFO")).toEqual(
      Object.entries({ nightly: 2, reconcile: 2, aliased: 2, twice: 3, internal: 2 }).map(([method, offset]) =>
        expect.stringContaining(
          `cron.ts:${at(method, offset)} MyService.${method} is now an operation, hidden from the transports`
        )
      )
    );

    migrateCron(sourceFile);
    expect(sourceFile.getFullText()).toBe(output);
    expect(warnings().slice(skipped.length)).toEqual(skipped);
    expect(logs("INFO")).toHaveLength(5);
  });

  test.each([
    [
      "adds @Operation and its import",
      service(`@Cron("0 3 * * *", "Nightly")\n  async nightly() {}`, "Cron, Service"),
      service(
        `@Operation({ hidden: true })\n  @Cron("0 3 * * *", "Nightly")\n  async nightly() {}`,
        "Cron, Service, Operation"
      )
    ],
    [
      "names the arguments from the parameters",
      service(`@Cron("0 3 * * *", "Nightly", true, "eu")\n  async reconcile(full: boolean, region: string) {}`),
      service(
        `@Operation({ hidden: true })\n  @Cron("0 3 * * *", "Nightly", { full: true, region: "eu" })\n  async reconcile(full: boolean, region: string) {}`
      )
    ],
    [
      "keeps an existing @Operation",
      service(`@Operation({ hidden: true })\n  @Cron("0 3 * * *", "Nightly", 1)\n  async reconcile(size: number) {}`),
      service(
        `@Operation({ hidden: true })\n  @Cron("0 3 * * *", "Nightly", { size: 1 })\n  async reconcile(size: number) {}`
      )
    ],
    [
      "does not count this as a parameter",
      service(`@Operation()\n  @Cron("* * * * *", "", true)\n  async run(this: MyService, full: boolean) {}`),
      service(`@Operation()\n  @Cron("* * * * *", "", { full: true })\n  async run(this: MyService, full: boolean) {}`)
    ],
    [
      "names an object followed by another argument",
      service(`@Operation()\n  @Cron("* * * * *", "", { a: 1 }, "eu")\n  async run(options: any, region: string) {}`),
      service(
        `@Operation()\n  @Cron("* * * * *", "", { options: { a: 1 }, region: "eu" })\n  async run(options: any, region: string) {}`
      )
    ],
    [
      "names a constant whose type is not an object",
      `const SIZE = 10;\n${service(`@Operation()\n  @Cron("* * * * *", "", SIZE)\n  async run(size: number) {}`)}`,
      `const SIZE = 10;\n${service(`@Operation()\n  @Cron("* * * * *", "", { size: SIZE })\n  async run(size: number) {}`)}`
    ],
    [
      "keeps the line breaks, the comments and the trailing comma",
      service(
        `@Operation()\n  @Cron(\n    "* * * * *",\n    "",\n    true, // all\n    ["eu"], // one\n  )\n  async run(full: boolean, regions: string[]) {}`
      ),
      service(
        `@Operation()\n  @Cron(\n    "* * * * *",\n    "",\n    { full: true, // all\n    regions: ["eu"] }, // one\n  )\n  async run(full: boolean, regions: string[]) {}`
      )
    ]
  ])("%s", (_, input, output) => {
    expect(transform(input).output).toBe(output);
    expect(transform(output)).toEqual({ output, reports: expect.any(Array) });
  });

  test("leaves an input that is already named", () => {
    for (const input of ["", `, { full: true, "region": "eu" }`, ", {} as any", ", undefined"]) {
      const source = service(
        `@Operation()\n  @Cron("0 3 * * *", "Nightly"${input})\n  async run(full?: boolean, region?: string) {}`
      );
      expect(transform(source)).toEqual({ output: source, reports: [] });
    }
  });

  test.each([
    ["more arguments than parameters", `@Cron("* * * * *", "", 1, 2)\n  async run(a: number) {}`],
    ["a destructured parameter", `@Cron("* * * * *", "", 1)\n  async run(a: number, [b]: number[] = []) {}`],
    ["a rest parameter", `@Cron("* * * * *", "", 1)\n  async run(a: number, ...b: number[]) {}`],
    ["a rest parameter without argument", `@Cron("* * * * *")\n  async run(...b: number[]) {}`],
    ["a spread argument", `@Cron("* * * * *", "", ...values)\n  async run(a: number) {}`],
    ["everything spread", `@Cron(...values)\n  async run(a: number) {}`],
    ["an object that is not the named input", `@Cron("* * * * *", "", { a: 1 })\n  async run(options: any) {}`],
    ["an empty object for a required parameter", `@Cron("* * * * *", "", {})\n  async run(options: any) {}`],
    ["an object with a spread", `@Cron("* * * * *", "", { ...values })\n  async run(options: any) {}`],
    ["a required parameter without argument", `@Cron("* * * * *")\n  async run(a: number) {}`],
    ["a required parameter after the arguments", `@Cron("* * * * *", "", 1)\n  async run(a: number, b: number) {}`],
    ["a required parameter given undefined", `@Cron("* * * * *", "", undefined, 1)\n  async run(a: any, b: number) {}`],
    [
      "an operation whose input misses a required parameter",
      `@Operation()\n  @Cron("* * * * *", "", { a: 1 })\n  async run(a: number, b: number) {}`
    ],
    [
      "an operation called without a required parameter",
      `@Operation()\n  @Cron("* * * * *")\n  async run(a: number) {}`
    ],
    ["an empty object without @Operation", `@Cron("* * * * *", "", {})\n  async run(options?: any) {}`],
    [
      "an object with the name of the parameter",
      `@Cron("* * * * *", "", { a: "x" })\n  async run(a: { a: string }) {}`
    ],
    ["an object naming every parameter", `@Cron("* * * * *", "", { a: 1, b: 2 })\n  async run(a: any, b: any) {}`],
    [
      "an operation whose input has another name",
      `@Operation()\n  @Cron("* * * * *", "", { b: 1 })\n  async run(a?: any) {}`
    ],
    ["a value of unknown type", `@Cron("* * * * *", "", values)\n  async run(options: any) {}`],
    [
      "overloads",
      `async run(a: string): Promise<void>;\n  async run(a: number): Promise<void>;\n  @Cron("* * * * *", "", 1)\n  async run(b: any) {}`
    ],
    ["no call", `@Cron\n  async run() {}`],
    ["a static method", `@Cron("* * * * *")\n  static async run() {}`],
    ["a private name", `@Cron("* * * * *")\n  async #run() {}`],
    ["a computed name", `@Cron("* * * * *")\n  async [name]() {}`],
    ["a property", `@Cron("* * * * *")\n  run = async () => {};`],
    ["a getter", `@Cron("* * * * *")\n  get run() { return 1; }`],
    [
      "one invalid decorator of two",
      `@Cron("* * * * *", "", 1)\n  @Cron("* * * * *", "", 1, 2)\n  async run(a: number) {}`
    ]
  ])("reports and leaves %s", (_, members) => {
    const source = service(members);
    const { output, reports } = transform(source);
    expect(output).toBe(source);
    expect(reports).toEqual([expect.stringMatching(/^\/test\.ts:\d+ @Cron.* is not migrated: /)]);
  });

  test("reports a class", () => {
    const source = `import { Cron } from "@webda/core";\n@Cron("* * * * *")\nclass A {}\n`;
    const { output, reports } = transform(source);
    expect(output).toBe(source);
    expect(reports).toEqual([expect.stringMatching(/test\.ts:2 @Cron is not migrated: it is not on a method/)]);
  });

  test("ignores the decorators of other packages", () => {
    for (const declaration of [
      `import { Cron } from "other-scheduler";`,
      `import { Schedule as Cron } from "@webda/core";`,
      "function Cron(...args: any[]): any {}",
      ""
    ]) {
      const source = `${declaration}\nclass A {\n  @Cron("* * * * *", "", true)\n  async run(full: boolean) {}\n}\n`;
      expect(transform(source)).toEqual({ output: source, reports: [] });
    }
  });

  test("does not take another Operation for the one of Webda", () => {
    const source = `import { Operation } from "other";\n${service(
      `@Operation()\n  @Cron("* * * * *", "", 1)\n  async run(a: number) {}`,
      "Cron, Service"
    )}`;
    const { output, reports } = transform(source);
    expect(output).toBe(source);
    expect(reports).toEqual([expect.stringMatching(/run is not migrated: Operation is already used/)]);
  });

  test.each([
    [
      "in a list on several lines",
      `import {\n  Cron,\n  Service\n} from "@webda/core";`,
      `import {\n  Cron,\n  Service,\n  Operation\n} from "@webda/core";`
    ],
    [
      "next to a type import",
      `import { Cron } from '@webda/core/lib/services/cron.js'\nimport type { Service } from '@webda/core'`,
      `import { Cron } from '@webda/core/lib/services/cron.js'\nimport { Operation } from '@webda/core'\nimport type { Service } from '@webda/core'`
    ],
    [
      "under its own name, the one the compiler looks for",
      `import { Cron, Operation as Op } from "@webda/core";`,
      `import { Cron, Operation as Op, Operation } from "@webda/core";`
    ]
  ])("imports Operation %s", (_, before, after) => {
    const method = `@Cron("* * * * *")\n  async run() {}\n}\n`;
    expect(transform(`${before}\n/** See {@link Operation} */\nclass A {\n  ${method}`).output).toBe(
      `${after}\n/** See {@link Operation} */\nclass A {\n  @Operation({ hidden: true })\n  ${method}`
    );
  });

  test("migrates a @Cron used through a namespace", () => {
    const { output, reports } = transform(`import * as webda from "@webda/core";
class A {
  @webda.Cron("* * * * *", "", 1)
  async run(size: number) {}
}
`);
    expect(output).toBe(`import * as webda from "@webda/core";
import { Operation } from "@webda/core";
class A {
  @Operation({ hidden: true })
  @webda.Cron("* * * * *", "", { size: 1 })
  async run(size: number) {}
}
`);
    expect(reports).toEqual([]);
  });

  test.each([
    ["an alias", `import { Cron, Operation as Op } from "@webda/core";`, "@Op()"],
    ["a namespace", `import * as webda from "@webda/core";\nimport { Cron } from "@webda/core";`, "@webda.Operation()"]
  ])("reports an @Operation used through %s, that the build does not find", (_, imports, operation) => {
    const source = `${imports}\nclass A {\n  ${operation}\n  @Cron("* * * * *", "", true)\n  async run(full: boolean) {}\n}\n`;
    const { output, reports } = transform(source);
    expect(output).toBe(source);
    expect(reports).toEqual([expect.stringMatching(/A\.run is not migrated: .*`@Operation`/)]);
  });

  test.each([
    ["alone", `"Nightly"`, "context: WebContext", `"Nightly"`],
    [
      "before a named input",
      `"Nightly", { full: true }`,
      "context: WebContext, full: boolean",
      `"Nightly", { full: true }`
    ],
    ["after an argument to name", `"Nightly", true`, "full: boolean, context: WebContext", `"Nightly", { full: true }`]
  ])("does not require the context of an operation: %s", (_, before, parameters, after) => {
    const project = new Project({ useInMemoryFileSystem: true });
    project.createSourceFile(
      "/node_modules/@webda/core/index.d.ts",
      `export class IOperationContext<I = any> { input: I; }
export class OperationContext<I = any, P = any> extends IOperationContext<I> { parameters: P; }
export class WebContext<I = any, P = any> extends OperationContext<I, P> { url: string; }
export const Cron: any;
export const Operation: any;`
    );
    const source = (args: string) =>
      `import { Cron, Operation, WebContext } from "@webda/core";
class A {
  @Operation()
  @Cron("* * * * *", ${args})
  async run(${parameters}) {}
}
`;
    const sourceFile = project.createSourceFile("/test.ts", source(before));
    migrateCron(sourceFile);
    expect(sourceFile.getFullText()).toBe(source(after));
    migrateCron(sourceFile);
    expect(sourceFile.getFullText()).toBe(source(after));
    expect(warnings()).toEqual([]);
  });

  test.each([
    ["a named export", `export { Cron } from "@webda/core";`, `import { Cron } from "./barrel";`, "Cron"],
    ["a renamed export", `export { Cron as Every } from "@webda/core";`, `import { Every } from "./barrel";`, "Every"],
    ["an export of everything", `export * from "@webda/core";`, `import { Cron } from "./barrel";`, "Cron"],
    ["a namespace", `export * from "@webda/core";`, `import * as barrel from "./barrel";`, "barrel.Cron"]
  ])("reports a Cron exported again by another file: %s", (_, barrel, declaration, name) => {
    const project = new Project({ useInMemoryFileSystem: true });
    project.createSourceFile("/node_modules/@webda/core/index.d.ts", "export declare const Cron: any;");
    project.createSourceFile("/barrel.ts", barrel);
    const source = `${declaration}\nclass A {\n  @${name}("* * * * *", "", true)\n  async run(full: boolean) {}\n}\n`;
    const sourceFile = project.createSourceFile("/test.ts", source);
    migrateCron(sourceFile);
    expect(sourceFile.getFullText()).toBe(source);
    expect(warnings()).toEqual([
      expect.stringMatching(/test\.ts:3 @Cron of A\.run is not migrated: import it from @webda\/core/)
    ]);
  });

  test("reports an exported again Cron when @webda/core is not installed", () => {
    const project = new Project({ useInMemoryFileSystem: true });
    project.createSourceFile("/barrel.ts", `export { Cron } from "@webda/core";`);
    const sourceFile = project.createSourceFile(
      "/test.ts",
      `import { Cron } from "./barrel";\nclass A {\n  @Cron("* * * * *")\n  async run() {}\n}\n`
    );
    migrateCron(sourceFile);
    expect(warnings()).toHaveLength(1);
  });

  test("reports a Cron imported then exported by another file", () => {
    const project = new Project({ useInMemoryFileSystem: true });
    project.createSourceFile("/node_modules/@webda/core/index.d.ts", "export declare const Cron: any;");
    project.createSourceFile("/barrel.ts", `import { Cron } from "@webda/core";\nexport { Cron };`);
    const source = `import { Cron } from "./barrel";\nclass A {\n  @Cron("* * * * *")\n  async run() {}\n}\n`;
    const sourceFile = project.createSourceFile("/test.ts", source);
    migrateCron(sourceFile);
    expect(sourceFile.getFullText()).toBe(source);
    expect(warnings()).toEqual([expect.stringMatching(/A\.run is not migrated: import it from @webda\/core/)]);
  });

  test.each([
    ["null", "null", "filter: any", "{ filter: null }"],
    ["a union of literals", "MODE", "mode: string", "{ mode: MODE }"]
  ])("names a single argument that is not an object: %s", (_, argument, parameter, input) => {
    const source = (value: string) =>
      `declare const MODE: "fast" | "full";\n` +
      service(`@Operation()\n  @Cron("* * * * *", "", ${value})\n  async run(${parameter}) {}`);
    expect(transform(source(argument))).toEqual({ output: source(input), reports: [] });
  });

  test.each([
    [
      "several parameters have no value",
      `"* * * * *"`,
      "full: boolean, region: string",
      "full, region are required and have"
    ],
    [
      "its object has a method",
      `"* * * * *", "", { full() {} }`,
      "full: any",
      "its object does not name the parameters"
    ]
  ])("reports when %s", (_, args, parameters, reason) => {
    const source = service(`@Operation()\n  @Cron(${args})\n  async run(${parameters}) {}`);
    expect(transform(source)).toEqual({
      output: source,
      reports: [expect.stringContaining(`@Cron of MyService.run is not migrated: ${reason}`)]
    });
  });

  test("migrates a shorthand input as an input, and a class without name", () => {
    const shorthand =
      `const full = true;\n` +
      service(`@Operation()\n  @Cron("* * * * *", "", { full })\n  async run(full: boolean) {}`);
    expect(transform(shorthand)).toEqual({ output: shorthand, reports: [] });
    const { output } = transform(
      `import { Cron, Operation } from "@webda/core";\nexport default class {\n  @Cron("* * * * *")\n  async run() {}\n}\n`
    );
    expect(output).toContain(`@Operation({ hidden: true })\n  @Cron("* * * * *")`);
    expect(logs("INFO")).toEqual([expect.stringContaining("class.run is now an operation")]);
  });
});
