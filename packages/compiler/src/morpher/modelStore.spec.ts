import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Project } from "ts-morph";
import { afterEach, beforeEach, expect, suite, test } from "vitest";
import { MemoryLogger, useWorkerOutput } from "@webda/workout";
import { replaceModelStore } from "./modelStore.js";

const TESTS = resolve(import.meta.dirname, "../../test");
const TYPES = readFileSync(join(TESTS, "types/coremodel.d.ts"), "utf-8");

suite("replaceModelStore", () => {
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
    project.createSourceFile("types/coremodel.d.ts", TYPES);
    const sourceFile = project.createSourceFile("test.ts", source);
    replaceModelStore(sourceFile);
    return sourceFile.getFullText();
  }

  test.each(["modelStore.ts", "modelStore.output.ts"])("turns %s into the output fixture", file => {
    const project = new Project();
    project.addSourceFileAtPath(join(TESTS, "types/coremodel.d.ts"));
    const sourceFile = project.addSourceFileAtPath(join(TESTS, "4.0", file));
    replaceModelStore(sourceFile);
    expect(sourceFile.getFullText()).toBe(readFileSync(join(TESTS, "4.0/modelStore.output.ts"), "utf-8"));
    expect(warnings()).toEqual([expect.stringMatching(/:11 this\.store\(\)\.conditionalPatch.*false/)]);
  });

  test("leaves a query whose permissions would be lost", () => {
    const source = `import { CoreModel } from "@webda/core";
export class Secret extends CoreModel {
  static getPermissionQuery(context?: any) {
    return context ? null : { partial: false, query: "public = TRUE" };
  }
}
export class SubSecret extends Secret {}
export class Task extends CoreModel {}
export const a = (context: any) => [
  Task.store().query("status = 'open'", context),
  Task.store().iterate("status = 'open'", context),
  Task.store().query(...context),
  Secret.store().query("status = 'open'"),
  SubSecret.store().iterate("")
];
`;
    expect(transform(source)).toBe(source);
    expect(warnings()).toEqual([
      expect.stringMatching(/:10 .*context/),
      expect.stringMatching(/:11 .*context/),
      expect.stringMatching(/:12 .*context/),
      expect.stringMatching(/:13 .*Secret declares getPermissionQuery/),
      expect.stringMatching(/:14 .*Secret declares getPermissionQuery/)
    ]);
  });

  test("leaves and reports the methods that behave differently", () => {
    const source = `import { CoreModel } from "@webda/core";
export class Task extends CoreModel {}
export class Cached extends CoreModel {
  static query(query: string) {
    return super.query(query + " LIMIT 1");
  }
}
const store = Task.store();
Task.store().get("a");
Task.store().queryAll("");
Task.store().create({});
Task.store().query?.("");
Cached.store().query("");
export const any = (model: any) => model.store().query("");
export default store;
`;
    expect(transform(source)).toBe(source);
    expect(warnings().map(w => /test\.ts:(\d+)/.exec(w)![1])).toEqual(["8", "9", "10", "11", "12", "13", "14"]);
  });

  test("leaves a query on the stored type", () => {
    const source = `import { CoreModel } from "@webda/core";
export class Task extends CoreModel {}
export const all = (name: string) => [
  Task.store().query(\`__types CONTAINS "Task" AND name = '\${name}'\`),
  Task.store().iterate("__type = 'Task'")
];
`;
    expect(transform(source)).toBe(source);
    expect(warnings()).toEqual([expect.stringMatching(/:4 .*stored type/), expect.stringMatching(/:5 .*stored type/)]);
  });

  test("leaves a query that a subclass restricts, when the receiver can be the subclass", () => {
    const source = `import { CoreModel } from "@webda/core";
export class Base extends CoreModel {
  static all() {
    return this.store().query("");
  }
}
export class Secret extends Base {
  static getPermissionQuery() {
    return { partial: false, query: "public = TRUE" };
  }
}
export const all = (model: typeof Base) => model.store().iterate("");
const Alias: typeof Base = Secret;
export const aliased = Alias.store().query("");
`;
    expect(transform(source)).toBe(source);
    expect(warnings()).toEqual([
      expect.stringMatching(/:4 .*Secret, a subclass of Base, declares its own static getPermissionQuery/),
      expect.stringMatching(/:12 .*Secret, a subclass of Base, declares its own static getPermissionQuery/),
      expect.stringMatching(/:14 .*Secret, a subclass of Base, declares its own static getPermissionQuery/)
    ]);
  });

  test("replaces the query of a class named directly, whatever its subclasses declare", () => {
    expect(
      transform(`import { CoreModel } from "@webda/core";
export class Base extends CoreModel {}
export class Secret extends Base {
  static getPermissionQuery() {
    return { partial: false, query: "public = TRUE" };
  }
}
export const all = Base.store().query("");
`)
    ).toContain(`all = Base.query("");`);
    expect(warnings()).toEqual([]);
  });

  test("leaves a query that a subclass overrides", () => {
    const source = `import { CoreModel } from "@webda/core";
export class Base extends CoreModel {
  static all() {
    return [this.store().query(""), this.store().iterate("")];
  }
}
export class Cached extends Base {
  static query(query: string) {
    return super.query(query);
  }
}
`;
    expect(transform(source)).toBe(source.replace("this.store().iterate", "this.iterate"));
    expect(warnings()).toEqual([
      expect.stringMatching(/:4 .*Cached, a subclass of Base, declares its own static query/)
    ]);
  });

  test("leaves a query it cannot read", () => {
    const source = `import { CoreModel } from "@webda/core";
export class Task extends CoreModel {}
const byType = '__types CONTAINS "Task"';
let changing = "status = 'open'";
export const all = (query: string, where: string) => [
  Task.store().query(byType),
  Task.store().query(\`\${byType} AND status = 'open'\`),
  Task.store().query("status = 'open' AND " + byType),
  Task.store().query(changing),
  Task.store().query(query),
  Task.store().query(\`\${where} LIMIT 10\`),
  Task.store().query("status = 'open' AND " + where),
  Task.store().query(\`title = "it's" AND \${where}\`)
];
`;
    expect(transform(source)).toBe(source);
    expect(warnings()).toEqual([
      ...[6, 7, 8].map(line => expect.stringMatching(new RegExp(`:${line} .*stored type`))),
      ...[9, 10, 11, 12, 13].map(line => expect.stringMatching(new RegExp(`:${line} .*not known`)))
    ]);
  });

  test("reports the permission first", () => {
    transform(`import { CoreModel } from "@webda/core";
export class Secret extends CoreModel {
  static getPermissionQuery() {
    return { partial: false, query: "public = TRUE" };
  }
  static search(query: string) {
    return this.store().query(query);
  }
}
`);
    expect(warnings()).toEqual([expect.stringMatching(/:7 .*Secret declares getPermissionQuery/)]);
  });

  test("replaces a query whose unknown parts are values", () => {
    const source = `import { CoreModel } from "@webda/core";
export class Task extends CoreModel {}
const open = "status = 'open'";
export const all = (name: string, list: string, limit: number) => [
  Task.store().query(open),
  Task.store().query(\`\${open} AND name = '\${name}' AND id IN [\${list}] LIMIT \${limit}\`),
  Task.store().query("name = " + JSON.stringify(name) + " AND status = 'open'")
];
`;
    expect(transform(source)).toBe(source.replaceAll(".store()", ""));
    expect(warnings()).toEqual([]);
  });

  test("ignores the store() of other classes", () => {
    const source = `import { CoreModel } from "@webda/core";
class Shop {
  static store() {
    return { query: (q: string) => q };
  }
}
class Own extends CoreModel {
  static store() {
    return { query: (q: string) => q };
  }
}
export const all = [Shop.store().query("a"), Own.store().query("a")];
`;
    expect(transform(source)).toBe(source);
    expect(warnings()).toEqual([]);
  });

  test("leaves and reports the uses it cannot read", () => {
    const source = `import { CoreModel } from "@webda/core";
export class Task extends CoreModel {}
export const early = () => Task.store().query(QUERY);
const QUERY = "status = 'open'";
export const count = Task.store().count();
export const query = Task.store().query;
export const commented = Task.store() /* all */.query("");
export const named = (Task as any as { store(name: string): any }).store("tasks").query("");
`;
    expect(transform(source)).toBe(source);
    expect(warnings()).toEqual([
      expect.stringMatching(/:3 .*a part of the query is not known/),
      expect.stringMatching(/:5 .*count\(\) has no equivalent with the same behavior/),
      expect.stringMatching(/:6 .*query is not called/),
      expect.stringMatching(/:7 .*a comment would be lost/)
    ]);
  });
});
