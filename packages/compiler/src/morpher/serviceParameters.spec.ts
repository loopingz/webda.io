import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Project } from "ts-morph";
import { afterEach, beforeEach, expect, suite, test } from "vitest";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { migrateServiceParameters } from "./serviceParameters.js";

const FIXTURES = resolve(import.meta.dirname, "../../test/4.0");

suite("migrateServiceParameters", () => {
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
   * Run the module on a source
   * @param source - content of the file
   * @returns the migrated content
   */
  function transform(source: string): string {
    const sourceFile = new Project({ useInMemoryFileSystem: true }).createSourceFile("test.ts", source);
    migrateServiceParameters(sourceFile);
    return sourceFile.getFullText();
  }

  test("turns the fixture into its output, which is a fixed point", () => {
    const output = readFileSync(join(FIXTURES, "serviceParameters.output.ts"), "utf-8");
    const sourceFile = new Project().addSourceFileAtPath(join(FIXTURES, "serviceParameters.ts"));
    migrateServiceParameters(sourceFile);
    expect(sourceFile.getFullText()).toBe(output);
    expect(warnings()).toEqual([
      expect.stringMatching(/loadParameters\(\) of Digest .*size/),
      expect.stringMatching(/loadParameters\(\) of Custom is not migrated/),
      expect.stringMatching(/:55 this\.loadParameters\(\) .*new ReminderParameters\(\)\.load\(\)/)
    ]);
    migrateServiceParameters(sourceFile);
    expect(sourceFile.getFullText()).toBe(output);
    expect(warnings()).toHaveLength(4);
  });

  test("drops the question mark of an optional parameter that gets a default", () => {
    const output = transform(`import { ServiceParameters } from "@webda/core";
class A extends ServiceParameters {
  constructor(params?: any) {
    super(params);
  }
}
class B extends ServiceParameters {
  constructor(params?) {
    super(params);
  }
}
class C extends ServiceParameters {
  constructor(params?: Options) {
    super(params);
  }
}
`);
    expect(output).toBe(`import { ServiceParameters } from "@webda/core";
class A extends ServiceParameters {
  load(params: any = {}): this {
    super.load(params);
    return this;
  }
}
class B extends ServiceParameters {
  load(params = {}): this {
    super.load(params);
    return this;
  }
}
class C extends ServiceParameters {
  load(params?: Options): this {
    super.load(params);
    return this;
  }
}
`);
    expect(
      new Project({ useInMemoryFileSystem: true })
        .createSourceFile("out.ts", output)
        .getPreEmitDiagnostics()
        .map(d => d.getCode())
    ).not.toContain(1015);
    expect(transform(output)).toBe(output);
  });

  test("drops the question mark of the parameter and not the one of a comment", () => {
    const output = transform(`import { ServiceParameters } from "@webda/core";
class A extends ServiceParameters {
  constructor(/* why? */ params /* optional? */?: /* really? */ any) {
    super(params);
  }
}
`);
    expect(output).toBe(`import { ServiceParameters } from "@webda/core";
class A extends ServiceParameters {
  load(/* why? */ params /* optional? */: /* really? */ any = {}): this {
    super.load(params);
    return this;
  }
}
`);
    expect(transform(output)).toBe(output);
  });

  test("does not default a parameter whose type may have required attributes", () => {
    expect(
      transform(`import { ServiceParameters } from "@webda/core";
class A extends ServiceParameters {
  constructor(params: Options) {
    super(params);
  }
}
class B extends ServiceParameters {
  constructor(params: any = { a: 1 }) {
    super(params);
  }
}
`)
    ).toBe(`import { ServiceParameters } from "@webda/core";
class A extends ServiceParameters {
  load(params: Options): this {
    super.load(params);
    return this;
  }
}
class B extends ServiceParameters {
  load(params: any = { a: 1 }): this {
    super.load(params);
    return this;
  }
}
`);
  });

  test.each([
    ["another argument", "constructor(params: any, service: any) {\n    super(params);\n  }"],
    ["a parameter property", "constructor(private params: any) {\n    super(params);\n  }"],
    ["other data loaded", "constructor(params: any) {\n    super({ ...params, a: 1 });\n  }"],
    ["code before super()", "constructor(params: any) {\n    check();\n    super(params);\n  }"],
    [
      "an early return",
      "constructor(params: any) {\n    super(params);\n    if (params.a) return;\n    this.a = 1;\n  }"
    ]
  ])("reports a constructor with %s", (_, constructor) => {
    const source = `import { ServiceParameters } from "@webda/core";
export class A extends ServiceParameters {
  ${constructor}
}
`;
    expect(transform(source)).toBe(source);
    expect(warnings()).toEqual([expect.stringMatching(/constructor of A is not migrated/)]);
  });

  test("migrates a constructor whose callbacks return", () => {
    expect(
      transform(`import { ServiceParameters } from "@webda/core";
export class A extends ServiceParameters {
  constructor(params: any) {
    super(params);
    this.a = params.a.map(a => { return a.trim(); });
  }
}
`)
    ).toContain("load(params: any = {}): this {");
    expect(warnings()).toEqual([]);
  });

  test("reports a service with its own Parameters, and a class that is not exported", () => {
    const declared = `import { Service, ServiceParameters } from "@webda/core";
export class P extends ServiceParameters {}
export class A extends Service<P> {
  static Parameters = P;
  loadParameters(params: any) {
    return new P(params);
  }
}
`;
    expect(transform(declared)).toBe(declared);
    expect(
      transform(`import { Service, ServiceParameters } from "@webda/core";
class P extends ServiceParameters {}
export class B extends Service<P> {
  loadParameters(params: any) {
    return new P(params);
  }
}
`)
    ).toContain("static Parameters = P;");
    expect(warnings()).toEqual([
      expect.stringMatching(/loadParameters\(\) of A is not migrated/),
      expect.stringMatching(/loadParameters\(\) of B .*export P/)
    ]);
  });

  test("ignores the classes that do not come from Webda", () => {
    const source = `import { ServiceParameters } from "other";
export class A extends ServiceParameters {
  constructor(params: any) {
    super(params);
  }
}
export class B {
  constructor(params: any) {}
  loadParameters(params: any) {
    return new A(params);
  }
}
`;
    expect(transform(source)).toBe(source);
    expect(warnings()).toEqual([]);
  });

  test("reads the parameters class of the installed framework", () => {
    const project = new Project({ useInMemoryFileSystem: true });
    project.createSourceFile(
      "/node_modules/@webda/core/index.d.ts",
      `export declare class ServiceParameters { load(params: any): this; }
export declare class Service<T = any> { loadParameters(params: any): any; }
export default class {}`
    );
    const constructor = (name: string, base: string) =>
      `class ${name} extends ${base} {\n  constructor(params: any) {\n    super(params);\n  }\n}\n`;
    const header = `import Anonymous, { Service, ServiceParameters } from "@webda/core";\n`;
    const others = constructor("Mailer", "Service") + constructor("Other", "Anonymous");
    const sourceFile = project.createSourceFile(
      "/test.ts",
      header + others + constructor("Options", "ServiceParameters")
    );
    migrateServiceParameters(sourceFile);
    expect(sourceFile.getFullText()).toBe(
      `${header}${others}class Options extends ServiceParameters {\n  load(params: any = {}): this {\n    super.load(params);\n    return this;\n  }\n}\n`
    );
    expect(warnings()).toEqual([]);
  });

  test("leaves a loadParameters() that does not create parameters from its argument", () => {
    const bodies = ["return params;", "return new P();", "return new P({ ...params });"];
    const source = `import { Service, ServiceParameters } from "@webda/core";
export class P extends ServiceParameters {}
export class Client {}
${bodies.map((body, index) => `class S${index} extends Service {\n  loadParameters(params: any) {\n    ${body}\n  }\n}`).join("\n")}
class NotParameters extends Service {
  loadParameters(params: any) {
    return new Client(params);
  }
}
`;
    expect(transform(source)).toBe(source);
    expect(warnings()).toEqual(
      bodies.map((_, index) => expect.stringContaining(`loadParameters() of S${index} is not migrated`))
    );
  });

  test("reports the calls of a migrated loadParameters() only", () => {
    transform(`import { Service, ServiceParameters } from "@webda/core";
export class P extends ServiceParameters {}
class S extends Service {
  loadParameters(params: any) {
    return new P(params);
  }
  reload(params: any) {
    this.log("INFO", "reload");
    this.parameters = this.loadParameters(params);
  }
}
`);
    expect(warnings()).toEqual([expect.stringMatching(/:9 this\.loadParameters\(\) is not replaced in S/)]);
  });
});
