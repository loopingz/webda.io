import { ClassDeclaration, Project } from "ts-morph";
import { expect, suite, test } from "vitest";
import { applyEdits, createSubclassLookup, getHierarchy, isWebda } from "./helpers.js";

suite("morpher helpers", () => {
  /**
   * Load files in memory
   * @param files - path to content
   * @returns the project and a class getter
   */
  function load(files: Record<string, string>): { project: Project; get: (name: string) => ClassDeclaration } {
    const project = new Project({ useInMemoryFileSystem: true });
    const sources = Object.keys(files).map(path => project.createSourceFile(path, files[path]));
    return { project, get: name => sources.flatMap(f => f.getClasses()).find(cls => cls.getName() === name)! };
  }

  test("isWebda recognizes the files and the ambient modules of Webda", () => {
    const { project, get } = load({
      "node_modules/@webda/core/index.d.ts": "export class Service {}",
      "types.d.ts": `declare module "@webda/models" { export class Model {} }\ndeclare module "other" { export class Foreign {} }`,
      "app.ts": "export class App {}"
    });
    const ambient = project.getSourceFileOrThrow("types.d.ts").getModules();
    expect(isWebda(get("Service"))).toBe(true);
    expect(isWebda(ambient[0].getClassOrThrow("Model"))).toBe(true);
    expect(isWebda(ambient[1].getClassOrThrow("Foreign"))).toBe(false);
    expect(isWebda(get("App"))).toBe(false);
  });

  test("getHierarchy goes from the class to its parents, and stops on a cycle", () => {
    const { get } = load({
      "a.ts": "export class A {}\nexport class B extends A {}\nexport class C extends B {}\nexport class D extends D {}"
    });
    expect(getHierarchy(get("C")).map(cls => cls.getName())).toEqual(["C", "B", "A"]);
    expect(getHierarchy(get("D")).map(cls => cls.getName())).toEqual(["D"]);
  });

  test("createSubclassLookup finds the matching subclasses, even after an update of the files", () => {
    const source = `import { A } from "./a";\nexport class B extends A {}\nexport class C extends B {\n  static key() {}\n}`;
    const { project, get } = load({ "a.ts": "export class A {}\nexport class Alone {}", "b.ts": source });
    const find = createSubclassLookup(cls => cls.getStaticMethod("key") !== undefined);
    expect(find(get("A"))).toBe("C");
    project.getSourceFileOrThrow("b.ts").replaceWithText(`// Updated\n${source}`);
    expect(find(get("B"))).toBe("C");
    expect(find(get("C"))).toBeUndefined();
    expect(find(get("Alone"))).toBeUndefined();
  });

  test("applyEdits replaces the ranges, whatever their order", () => {
    const sourceFile = new Project({ useInMemoryFileSystem: true }).createSourceFile("a.ts", "a + b + c;");
    applyEdits(sourceFile, [
      { start: 0, end: 1, text: "first" },
      { start: 8, end: 9, text: "last" },
      { start: 9, end: 9, text: "()" }
    ]);
    expect(sourceFile.getFullText()).toBe("first + b + last();");
    applyEdits(sourceFile, []);
    expect(sourceFile.getFullText()).toBe("first + b + last();");
  });

  test("createSubclassLookup names the first matching subclass, even without a name", () => {
    const { get } = load({
      "a.ts": "export class A {}\nexport class B {}",
      "b.ts":
        `import { A, B } from "./a";\nexport class First extends A {}\nexport class Second extends A {}\n` +
        `export default class extends B {}`
    });
    const find = createSubclassLookup(cls => cls.getExtends() !== undefined);
    expect(find(get("A"))).toBe("First");
    expect(find(get("B"))).toBe("an anonymous class");
  });
});
