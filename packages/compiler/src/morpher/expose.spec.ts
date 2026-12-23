import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Project } from "ts-morph";
import { afterEach, beforeEach, expect, suite, test } from "vitest";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { removeExpose } from "./expose.js";

const FIXTURES = resolve(import.meta.dirname, "../../test/4.0");

suite("removeExpose", () => {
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
    removeExpose(sourceFile);
    return sourceFile.getFullText();
  }

  test.each(["expose.ts", "expose.output.ts"])("turns %s into the output fixture", file => {
    const sourceFile = new Project().addSourceFileAtPath(join(FIXTURES, file));
    removeExpose(sourceFile);
    expect(sourceFile.getFullText()).toBe(readFileSync(join(FIXTURES, "expose.output.ts"), "utf-8"));
    expect(warnings()).toEqual([expect.stringMatching(/:1[01] .*Task.*restrict: \{ create: true, delete: true \}/)]);
  });

  test("removes the import once unused", () => {
    expect(
      transform(`import { Expose } from "@webda/core";
import { CoreModel, Expose as Public } from "@webda/core";
@Expose
export class A extends CoreModel {}
@Other()
@Public()
export class B extends CoreModel {}
`)
    ).toBe(`import { CoreModel } from "@webda/core";
export class A extends CoreModel {}
@Other()
export class B extends CoreModel {}
`);
    expect(warnings()).toEqual([]);
  });

  test("keeps the comments and the other decorators", () => {
    expect(
      transform(`import { Bean, Expose } from "@webda/core";
/** Doc */
@Expose() // public
export class A {}
@Expose() @Bean
/** Later doc */
class B {}
`)
    ).toBe(`import { Bean } from "@webda/core";
/** Doc */
// public
export class A {}
@Bean
/** Later doc */
class B {}
`);
  });

  test("leaves any argument, even without effect", () => {
    const source = `import { CoreModel, Expose } from "@webda/core";
@Expose({})
export class A extends CoreModel {}
@Expose(options)
export class B extends CoreModel {}
`;
    expect(transform(source)).toBe(source);
    expect(warnings()).toHaveLength(2);
  });

  test("ignores the decorators of other packages", () => {
    const source = `import { Expose } from "class-transformer";\n@Expose()\nexport class A {}\n`;
    expect(transform(source)).toBe(source);
  });
});
