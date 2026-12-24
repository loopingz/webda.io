import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Project } from "ts-morph";
import { afterEach, beforeEach, expect, suite, test } from "vitest";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { replaceThrownStatus } from "./throwStatus.js";

const TESTS = resolve(import.meta.dirname, "../../test");

suite("replaceThrownStatus", () => {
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
      .map(l => l.log!.args.join(" ").replace(/^\S*\//, ""));

  /**
   * Run the module on a source
   * @param source - content of the file
   * @returns the migrated content
   */
  function transform(source: string): string {
    const project = new Project({ useInMemoryFileSystem: true });
    const sourceFile = project.createSourceFile("test.ts", source);
    replaceThrownStatus(sourceFile);
    return sourceFile.getFullText();
  }

  test("turns the fixture into the output fixture, and reports what it leaves", () => {
    const project = new Project();
    const sourceFile = project.addSourceFileAtPath(join(TESTS, "4.0/throwStatus.ts"));
    replaceThrownStatus(sourceFile);
    expect(sourceFile.getFullText()).toBe(readFileSync(join(TESTS, "4.0/throwStatus.output.ts"), "utf-8"));
    expect(warnings()).toEqual([
      "throwStatus.ts:12 throw 204 is not replaced: it is not an error status, set it on the context",
      "throwStatus.ts:13 throw 302 is not replaced: it is not an error status, set it on the context",
      "throwStatus.ts:15 throw status is not replaced: throw a WebdaError.HttpError with this status",
      "throwStatus.ts:23 err === 404 expects a thrown status: Webda 4 throws errors, see WebdaError.isHttpError()",
      'throwStatus.ts:24 typeof err === "number" expects a thrown status: Webda 4 throws errors, see WebdaError.isHttpError()'
    ]);
  });

  test("leaves a migrated file alone", () => {
    const output = readFileSync(join(TESTS, "4.0/throwStatus.output.ts"), "utf-8");
    expect(transform(output)).toBe(output);
  });

  test("uses every error of WebdaError that has its own status", () => {
    const names = [
      [400, "BadRequest"],
      [401, "Unauthorized"],
      [403, "Forbidden"],
      [404, "NotFound"],
      [409, "Conflict"],
      [410, "Gone"],
      [412, "PreconditionFailed"],
      [415, "UnsupportedMediaType"],
      [429, "TooManyRequests"],
      [501, "NotImplemented"],
      [503, "ServiceUnavailable"]
    ];
    for (const [status, name] of names) {
      expect(transform(`throw ${status};\n`)).toMatch(
        new RegExp(
          `^import \\{ WebdaError \\} from "@webda/core";\\n\\nthrow new WebdaError\\.${name}\\("[^"]+"\\);\\n$`
        )
      );
    }
    expect(warnings()).toEqual([]);
  });

  test("keeps the status that has no error, without a reason phrase too", () => {
    expect(transform(`throw 599;\n`)).toContain(`throw new WebdaError.HttpError("Error", 599);`);
    expect(transform(`const code = 404 as const;\nthrow code;\nthrow 40.4;\nthrow 600;\nthrow "404";\n`)).not.toContain(
      "WebdaError"
    );
    expect(warnings()).toEqual([
      "test.ts:2 throw code is not replaced: throw a WebdaError.HttpError with this status",
      "test.ts:3 throw 40.4 is not replaced: it is not an error status, set it on the context",
      "test.ts:4 throw 600 is not replaced: it is not an error status, set it on the context"
    ]);
  });

  test("imports WebdaError where the file imports @webda/core", () => {
    expect(transform(`import { WebdaError as E } from "@webda/core";\nthrow 404;\n`)).toBe(
      `import { WebdaError as E } from "@webda/core";\nthrow new E.NotFound("Not Found");\n`
    );
    expect(transform(`import type { Service } from "@webda/core";\nimport "other";\nthrow 404;\n`)).toBe(
      `import type { Service } from "@webda/core";\nimport { WebdaError } from "@webda/core";\nimport "other";\nthrow new WebdaError.NotFound("Not Found");\n`
    );
    expect(transform(`import * as core from "@webda/core";\nthrow 404;\n`)).toBe(
      `import * as core from "@webda/core";\nimport { WebdaError } from "@webda/core";\n\nthrow new WebdaError.NotFound("Not Found");\n`
    );
    // A property of that name is not the import
    expect(transform(`import * as core from "@webda/core";\ncore.WebdaError;\nthrow 404;\n`)).toContain(
      `throw new WebdaError.NotFound("Not Found");`
    );
  });

  test("reports a file where WebdaError is something else", () => {
    for (const source of [
      `import type { WebdaError } from "@webda/core";\nthrow 404;\n`,
      `import { type WebdaError } from "@webda/core";\nthrow 404;\n`,
      `class WebdaError {}\nthrow 404;\n`
    ]) {
      expect(transform(source)).toBe(source);
    }
    expect(warnings()).toEqual(
      Array(3).fill("test.ts:2 throw 404 is not replaced: WebdaError is another value in this file")
    );
  });

  test("reports the checks of a caught status only", () => {
    const source = `let status = 0;
try {
} catch (err) {
  if (404 !== err) status = 1;
  if ("number" == typeof (err)) status = 2;
  if (err instanceof Error || err > 404 || err === "404") status = 3;
}
// @ts-ignore: not declared
if (unknown === 404) status = 6;
if (status === 404 || typeof status === "number" || typeof status === 404) status = 4;
try {
} catch {
  status = 5;
}
`;
    expect(transform(source)).toBe(source);
    expect(warnings().map(w => w.split(" expects")[0])).toEqual([
      "test.ts:4 404 !== err",
      `test.ts:5 "number" == typeof (err)`
    ]);
  });
});
