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

  const warnings = () =>
    logger
      .getLogs()
      .filter(l => l.log?.level === "WARN")
      .map(l => l.log!.args.join(" "));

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
    const skipped = [
      /cron\.ts:\d+ @Cron of tooMany is not migrated: it has more arguments/,
      /cron\.ts:\d+ @Cron of destructured is not migrated: .*destructured/,
      /cron\.ts:\d+ @Cron of rest is not migrated: .*rest/,
      /cron\.ts:\d+ @Cron of spread is not migrated: .*spread/,
      /cron\.ts:\d+ @Cron of options is not migrated: .*options/
    ].map(message => expect.stringMatching(message));

    migrateCron(sourceFile);
    expect(sourceFile.getFullText()).toBe(output);
    expect(warnings()).toEqual([
      ...skipped,
      expect.stringMatching(/cron\.ts @Operation\(\) is added to nightly, reconcile, aliased, twice: .*hidden/)
    ]);
    const line = readFileSync(join(FIXTURES, "cron.ts"), "utf-8")
      .split("\n")
      .findIndex(l => l.includes("Too many"));
    expect(warnings()[0]).toContain(`cron.ts:${line + 1} `);

    migrateCron(sourceFile);
    expect(sourceFile.getFullText()).toBe(output);
    expect(warnings().slice(6)).toEqual(skipped);
  });

  test.each([
    [
      "adds @Operation and its import",
      service(`@Cron("0 3 * * *", "Nightly")\n  async nightly() {}`, "Cron, Service"),
      service(`@Operation()\n  @Cron("0 3 * * *", "Nightly")\n  async nightly() {}`, "Cron, Service, Operation")
    ],
    [
      "names the arguments from the parameters",
      service(`@Cron("0 3 * * *", "Nightly", true, "eu")\n  async reconcile(full: boolean, region: string) {}`),
      service(
        `@Operation()\n  @Cron("0 3 * * *", "Nightly", { full: true, region: "eu" })\n  async reconcile(full: boolean, region: string) {}`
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
      `${after}\n/** See {@link Operation} */\nclass A {\n  @Operation()\n  ${method}`
    );
  });

  test("migrates a decorator used through a namespace", () => {
    expect(
      transform(`import * as webda from "@webda/core";
class A {
  @webda.Cron("* * * * *", "", 1)
  async run(size: number) {}
  @webda.Operation() @webda.Cron("* * * * *", "", 1)
  async exposed(size: number) {}
}
`).output
    ).toBe(`import * as webda from "@webda/core";
import { Operation } from "@webda/core";
class A {
  @Operation()
  @webda.Cron("* * * * *", "", { size: 1 })
  async run(size: number) {}
  @webda.Operation() @webda.Cron("* * * * *", "", { size: 1 })
  async exposed(size: number) {}
}
`);
  });
});
